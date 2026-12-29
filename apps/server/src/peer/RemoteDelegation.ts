import {
  canonicalJsonDigest,
  isDelegatedAppThread,
  CommandId,
  type EnvironmentId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type CollaborationFailure,
  PendingRequestSummary,
  type RemoteStopState,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderDriverKind,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import {
  providerOptionDescriptors,
  taskPrompt,
  withoutAgentModePicks,
} from "../mcp/delegatedTaskModes.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { followUpOwnerRun } from "../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { blocksParentRemoval, taskResultId } from "../orchestration-v2/TaskOwnershipPolicy.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import {
  REMOTE_QUESTION_MESSAGE_PREFIX,
  remoteQuestionNotice,
  remoteQuestionPrefix,
} from "./remoteQuestion.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { checkPeerModes, nestedDelegationDenied, peerLimits } from "./PeerProtocol.ts";
import {
  classifyRefusal,
  failureDetails,
  linkFailure,
  peerFailure,
  stopFailureState,
} from "./PeerErrorMapper.ts";
import * as RemoteDelegationState from "./RemoteDelegationState.ts";
import * as RemoteLaunch from "./RemoteLaunch.ts";
import * as RemoteTaskProjection from "./RemoteTaskProjection.ts";
import * as PeerThreadRelay from "./PeerThreadRelay.ts";
import { lastReply, resumeResult, staleResult, type Answer } from "./RemoteResult.ts";
import {
  modelPatch,
  pendingPatch,
  readPending,
  taskRequests,
  taskState,
  threadObservation,
  type RemoteTaskState,
  type ObservedResult,
} from "./RemoteObservation.ts";
import { followScope as scopeFor, isTerminal, stopRemote } from "./RemoteStop.ts";

/** How long one follow of a remote task waits on its thread there before checking again. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
const PENDING_WAIT_MS = 15 * 1_000;
/** A linked environment that stops answering is retried, backing off to this. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);
/** A follower that hits this many defects in a row fails its task instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
/** How a follower retries; tests step it by hand. */
export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;
const approvalNotice = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ taskId: NodeId, ...PendingRequestSummary.fields })),
);

/** `orchestrator_capabilities` there. Its toolkit imports this module, so it is described here. */
const RemoteCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

/**
 * `delegate_task` to a linked environment. The task's child is an ordinary
 * thread there, launched through the link; the parent here records the task
 * like a local one, without a child thread, and a follower completes it when
 * the thread there ends, so the parent wakes as it would for a local child.
 */
export class RemoteDelegation extends Context.Service<
  RemoteDelegation,
  {
    readonly delegate: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput & {
        readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
          readonly environmentId: EnvironmentId;
        };
      },
    ) => Effect.Effect<{ readonly taskId: NodeId }, OrchestratorMcpFailure>;
    /**
     * A `t3_thread_send` there that started or queued a run on the thread of
     * one of this thread's tasks that has its result: like a follow-up to a
     * finished child here, that run is a new task, whose id the send returns.
     * Any other send is returned as it came.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<OrchestratorMcpThreadSendInput, "message" | "clientRequestId">,
      sent: OrchestratorMcpThreadSendResult,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
    /**
     * Stops the task's thread there, then completes it here as cancelled. A
     * settled task keeps its result. A missing stop acknowledgement can be
     * retried without interrupting a new owner of the thread.
     */
    readonly cancel: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      input: {
        readonly reason?: string | undefined;
        readonly clientRequestId?: string | undefined;
      },
    ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
    /**
     * The status of the task's run there, or null when it cannot be read: an
     * unreachable machine reads as no news rather than failing the read here.
     */
    readonly runStatus: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<OrchestratorMcpThreadRun["status"] | null>;
    /** Snapshot for callers that can consume collaboration fields in addition to the legacy run status. */
    readonly taskState?: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<RemoteTaskState, OrchestratorMcpFailure>;
    readonly resumeResult?: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<OrchestrationV2Subagent, OrchestratorMcpFailure>;
    readonly waitForTask?: (
      scope: ThreadScope,
      taskId: NodeId,
      timeoutMs: number,
    ) => Effect.Effect<RemoteTaskState, OrchestratorMcpFailure>;
    readonly pendingLaunches?: Effect.Effect<
      readonly RemoteDelegationState.Intent[],
      OrchestratorMcpFailure
    >;
    /**
     * Follows every open remote task until it ends, including after a
     * restart, and a finished one again when a Stop here owes it a stop there.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/RemoteDelegation") {}

/**
 * Refusals that following again cannot change: the link was revoked, expired
 * or forgotten, or the thread or run there is gone. Anything else (the other
 * machine asleep, a dropped route) is worth retrying.
 */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

const make = Effect.gen(function* () {
  const followRetry = yield* FollowRetrySchedule;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const resultLocks = yield* KeyedLock.make<string>();
  const state = links.delegations ?? (yield* RemoteDelegationState.make);
  const updateTask = yield* RemoteTaskProjection.make;
  const relay = Option.getOrUndefined(yield* Effect.serviceOption(PeerThreadRelay.PeerThreadRelay));
  const launcher = yield* RemoteLaunch.make(hereId, state, followRetry, (parent, task) =>
    followOne(parent, task).pipe(Effect.forkIn(followers), Effect.asVoid),
  );

  // One follower runs per open task and holds what it read across a wait of
  // up to FOLLOW_WAIT_MS, so it reads its own task, never the parent's whole
  // task list: a parent with thousands of tasks made every restart decode
  // that list once per open task at the same time and ran out of heap.
  const readTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.map(({ thread, subagents }) => ({ thread, task: subagents[0] })));

  /** The peer's project with this thread's repository, or the one the caller named. */
  const resolveRemoteProject = Effect.fn("RemoteDelegation.resolveRemoteProject")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    requested: ProjectId | undefined,
  ) {
    if (requested !== undefined) return requested;
    const here = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity is a one-minute cache that reads blank when
    // cold, so resolve it here, as the other side's t3_project_list does.
    const key =
      here === undefined
        ? undefined
        : (yield* repositoryIdentities
            .resolve(here.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null)))?.canonicalKey;
    if (key === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.projectId: this thread's project has no repository to match there.",
      });
    }
    const matches: Array<{ readonly id: ProjectId; readonly title: string }> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
          cursor,
          limit: 100,
        });
      matches.push(
        ...listed.projects.filter((project) => project.repositoryIdentity?.canonicalKey === key),
      );
      cursor = listed.nextCursor;
    }
    if (matches.length === 1) return matches[0]!.id;
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        matches.length === 0
          ? `No project there has this repository (${key}). Pass target.projectId; t3_project_list with this environmentId lists them. To bring the repository there, use t3_project_clone and then t3_project_create with this environmentId.`
          : `Several projects there have this repository: ${matches.map((project) => `${project.title} (${project.id})`).join(", ")}. Pass target.projectId.`,
    });
  });

  /** The instance there of the driver the caller named, preferring the one this thread runs on, as a task here does. */
  const resolveRemoteInstance = Effect.fn("RemoteDelegation.resolveRemoteInstance")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    requested: {
      readonly driverKind: ProviderDriverKind;
      readonly providerInstanceId: ProviderInstanceId | undefined;
      readonly inheritedInstanceId: ProviderInstanceId;
    },
  ) {
    const { providers } = yield* forwarding.call(scope, RemoteCapabilitiesTool, environmentId, {});
    if (requested.providerInstanceId !== undefined) {
      const named = providers.find(
        (provider) => provider.providerInstanceId === requested.providerInstanceId,
      );
      if (named !== undefined && named.driverKind !== requested.driverKind) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Provider instance ${named.providerInstanceId} there uses driver ${named.driverKind}, not ${requested.driverKind}.`,
        });
      }
      return requested.providerInstanceId;
    }
    const candidates = providers.filter(
      (provider) => provider.driverKind === requested.driverKind && provider.canRunChildTask,
    );
    const chosen =
      candidates.find(
        (provider) => provider.providerInstanceId === requested.inheritedInstanceId,
      ) ?? candidates[0];
    if (chosen === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `No instance of driver ${requested.driverKind} there can run a child task. orchestrator_capabilities with this environmentId lists its providers.`,
      });
    }
    return chosen.providerInstanceId;
  });

  const delegate: RemoteDelegation["Service"]["delegate"] = Effect.fn("RemoteDelegation.delegate")(
    function* (scope, input) {
      const parent = yield* threads.getThreadRecords(scope.thread.threadId, ["runs"]).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; any failed read is reported as thread not found
            new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The calling thread was not found.",
            }),
        ),
      );
      if (scope.thread.subagent === true || isDelegatedAppThread(parent.thread))
        return yield* nestedDelegationDenied;
      const parentRun = parent.runs
        .filter(ThreadManagement.isActiveRun)
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        parentRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "Delegated tasks require an active run owned by this MCP provider session.",
        });
      }
      const parentNodeId = parentRun.rootNodeId;
      if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) {
        return yield* peerFailure(
          "The calling thread is no longer active.",
          parent.thread.deletedAt !== null ? "THREAD_DELETED" : "THREAD_ARCHIVED",
          "launch",
          "not_submitted",
          false,
          "parent_not_active",
        );
      }
      const controls = yield* threads
        .getThreadRecords(parent.thread.id, ["nodes", "attempts"], {
          nodeIds: [parentNodeId],
          attemptIds: parentRun.activeAttemptId === null ? [] : [parentRun.activeAttemptId],
        })
        .pipe(
          Effect.mapError(() =>
            peerFailure(
              "Unable to verify the parent run.",
              "HISTORY_INCOMPLETE",
              "permission",
              "not_submitted",
              true,
              "parent_not_active",
            ),
          ),
        );
      const root = controls.nodes.find((node) => node.id === parentNodeId);
      if (root?.kind === "subagent") return yield* nestedDelegationDenied;
      if (root?.runId !== parentRun.id)
        return yield* peerFailure(
          "Unable to verify the parent run.",
          "TASK_OWNERSHIP_CHANGED",
          "permission",
          "not_submitted",
          false,
          "parent_not_active",
        );
      const started = controls.attempts.find(
        (attempt) => attempt.id === parentRun.activeAttemptId,
      )?.startedModes;
      const { target } = input;
      // The provider and model inherit as they do for a task here. Another
      // provider there has no model to inherit, so the caller names one.
      const link = yield* links
        .get(target.environmentId)
        .pipe(Effect.map(Option.getOrUndefined), Effect.mapError(linkFailure));
      const limits = peerLimits(
        parent.thread,
        scope.runtimeModeCeiling,
        link?.access === "read-only" ? undefined : link?.access,
        started,
        yield* DispatchModeLimit,
      );
      const ceiling = limits.runtimeMode;
      const inherited = parent.thread.modelSelection;
      const instanceId =
        target.driverKind === undefined
          ? (target.providerInstanceId ?? inherited.instanceId)
          : yield* resolveRemoteInstance(scope, target.environmentId, {
              driverKind: target.driverKind,
              providerInstanceId: target.providerInstanceId,
              inheritedInstanceId: inherited.instanceId,
            });
      const model =
        target.model ?? (instanceId === inherited.instanceId ? inherited.model : undefined);
      if (model === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass target.model from orchestrator_capabilities with this environmentId.",
        });
      }
      const inheritedOptions =
        instanceId === inherited.instanceId && model === inherited.model
          ? inherited.options
          : undefined;
      // Only full access may pick an agent's own mode there, and the other side cannot see
      // that this thread already runs in one. Below that the task starts in the agent's default.
      const options =
        target.options ??
        (inheritedOptions === undefined ||
        (ceiling === "full-access" && link?.access === "full-access")
          ? inheritedOptions
          : withoutAgentModePicks(
              inheritedOptions,
              providerOptionDescriptors(
                (yield* providerRegistry.getProviders).find(
                  (provider) => provider.instanceId === instanceId,
                ),
              ),
            ));
      const runtimeMode = input.runtimeMode === "inherit" ? undefined : input.runtimeMode;
      const interactionMode =
        input.interactionMode === "inherit" ? undefined : input.interactionMode;
      yield* checkPeerModes(
        limits,
        {
          runtimeMode: runtimeMode ?? ceiling,
          interactionMode: interactionMode ?? limits.interactionMode,
        },
        ceiling === link?.access && parent.thread.runtimeMode !== ceiling ? link.label : undefined,
      );
      const projectId = yield* resolveRemoteProject(
        scope,
        target.environmentId,
        parent.thread.projectId,
        target.projectId,
      );
      // One key for the launch there and the record here, so a retry finds both.
      // Both are scoped to the provider session, as every key a caller passes is:
      // the forwarder scopes the launch's, and the record's names it.
      const key = input.clientRequestId ?? (yield* random.uuidV4());
      const task = taskPrompt(input);
      const title = input.title ?? parent.thread.title;
      const clientRequestId = `delegate:${scope.thread.threadId}:${key}`;
      const operationId = yield* state.operationId(scope.requestNamespace, clientRequestId);
      const modelSelection = { instanceId, model, ...(options === undefined ? {} : { options }) };
      const send = forwarding
        .call(
          { ...scope, runtimeModeCeiling: ceiling },
          ProjectToolkit.tools.t3_thread_launch,
          target.environmentId,
          {
            projectId,
            title,
            modelSelection,
            ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
            ...(input.artifactRefs === undefined ? {} : { artifactRefs: input.artifactRefs }),
            ...(runtimeMode === undefined ? {} : { runtimeMode }),
            interactionMode: interactionMode ?? limits.interactionMode,
            // A remote worktree branches from the peer project's default branch, fetching only its configured remote.
            // Shared is explicit so the peer's own new-thread default (possibly worktree) does not apply.
            workspaceStrategy:
              input.isolation === "worktree"
                ? { type: "worktree" as const, startFromOrigin: true }
                : { type: "root" as const },
            message: task,
            clientRequestId,
            // The thread there shows it is this thread's subagent, with a way back.
            delegatedFrom: {
              environmentId: hereId,
              threadId: parent.thread.id,
              title: parent.thread.title,
            },
          },
        )
        .pipe(
          Effect.catchIf(
            (error) =>
              input.isolation === "worktree" &&
              error.code === "invalid_request" &&
              error.message.includes("baseRef"),
            () =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                reasonCode: "VERSION_CONFLICT",
                stage: "launch",
                commitState: "not_submitted",
                retryable: false,
                message:
                  'This linked environment does not yet support isolation "worktree" on delegate_task. Update the peer, omit isolation, or use t3_thread_launch with environmentId and an explicit workspaceStrategy.baseRef.',
              }),
          ),
        );
      return yield* launcher.launch(
        {
          operationId,
          commandId: CommandId.make(
            `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent(key)}`,
          ),
          clientRequestId,
          requestDigest: canonicalJsonDigest({ ...input, timeoutMs: undefined }),
          requestNamespace: scope.requestNamespace,
          parentThreadId: parent.thread.id,
          parentRunId: parentRun.id,
          parentNodeId,
          providerInstanceId: scope.thread.providerInstanceId,
          targetEnvironmentId: target.environmentId,
          projectId,
          task,
          title: input.title,
          childTitle: title,
          label: link?.label ?? target.environmentId,
          modelSelection,
          runtimeMode: runtimeMode ?? ceiling,
          interactionMode: interactionMode ?? limits.interactionMode,
          completionWake: input.mode === "wait" ? "settled_only" : "always",
        },
        send,
      );
    },
    Effect.mapError(classifyRefusal),
  );

  const followUp: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.followUp")(
    function* (scope, environmentId, request, sent) {
      // A steer joins a run that is already some task's, or no one's.
      if (scope.thread === undefined || sent.delivery === "steered") return sent;
      const parentThreadId = scope.thread.threadId;
      if (
        sent.taskId !== undefined &&
        sent.taskId === (yield* state.rootTask(parentThreadId, environmentId, sent.threadId))
      )
        return sent;
      const parent = yield* threads
        .getThreadRecords(parentThreadId, ["runs", "subagents"])
        .pipe(Effect.orElseSucceed(() => undefined));
      const isThere = (task: OrchestrationV2Subagent) =>
        task.remoteChild?.environmentId === environmentId &&
        task.remoteChild.threadId === sent.threadId;
      const related = parent?.subagents.filter(isThere) ?? [];
      const finished = related.find(
        (task) => task.result !== null && task.ownership?.owner !== "user",
      );
      const busy = related.find((task) => task.result === null && task.ownership?.owner !== "user");
      if (busy !== undefined && finished === undefined) {
        yield* state.withThread(
          parentThreadId,
          environmentId,
          sent.threadId,
          state.acceptRun(busy, sent),
        );
        return { ...sent, taskId: busy.id };
      }
      // A send that raced completion can reach this hook after its own task finished.
      if (
        finished !== undefined &&
        (yield* state.observe(finished)).acceptedRunIds.includes(sent.runId)
      ) {
        return { ...sent, taskId: finished.id };
      }
      // Bound as a follow-up here is: a background caller's foreground run may have ended.
      const parentRun = parent === undefined ? null : followUpOwnerRun(parent.runs);
      if (
        finished?.remoteChild === undefined ||
        finished.model === null ||
        parentRun === null ||
        parentRun.rootNodeId === null
      )
        return sent;
      // The message id there is the send's, so a retry that reached the same send records once.
      const commandId = CommandId.make(
        `command:remote-followup:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(sent.messageId)}`,
      );
      const read = yield* forwarding
        .readThread(scope, environmentId, {
          threadId: sent.threadId,
          limit: 1,
          runLimit: 50,
        })
        .pipe(Effect.result);
      const actual =
        read._tag === "Success"
          ? read.success.recentRuns.find((run) => run.runId === sent.runId)
          : undefined;
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId,
          task: request.message,
          ...(finished.title === null ? {} : { title: finished.title }),
          driver: finished.driver,
          modelSelection: {
            instanceId: actual?.providerInstanceId ?? finished.providerInstanceId,
            model: actual?.model ?? finished.model,
          },
          remoteChild: {
            environmentId,
            threadId: sent.threadId,
            label: finished.remoteChild.label,
            runId: sent.runId,
          },
          completionWake: "always",
          ...(sent.delivery === "queued" ? { queued: true } : {}),
        })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.followup-record-failed", {
              parentThreadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message:
                  request.clientRequestId === undefined
                    ? "The message was sent, but its task was not recorded; read the thread for its answer instead of sending it again."
                    : "The message was sent, but its task was not recorded; send it again with the same clientRequestId to record it.",
              }),
          ),
        );
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload.id
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
              Effect.map(
                ({ subagents }) =>
                  subagents.find((task) => isThere(task) && task.remoteChild?.runId === sent.runId)
                    ?.id,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (taskId === undefined) return sent;
      yield* followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers));
      return { ...sent, taskId };
    },
  );

  /**
   * Completes `task` here with its thread there's final state. Each attempt is its own
   * command, so a failed one never blocks the next; a report refused because the task already
   * has its result (a cancel, a Stop or an earlier report) is done. `stoppedThere` records that
   * nothing is left to stop there, even on a task that already has its result.
   */
  const complete = Effect.fn("RemoteDelegation.complete")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: string,
    stoppedThere: "ran-out" | "stopped" | undefined,
    stopCount?: number,
    answer?: {
      readonly runId: RunId;
      readonly executedModel: string | undefined;
    },
    outcome?: {
      readonly remoteStopState: RemoteStopState;
      readonly failure?: CollaborationFailure | undefined;
      readonly expectedRunId?: RunId | undefined;
      readonly expectedGeneration?: number | undefined;
    },
  ) {
    const attempt = yield* random.uuidV4();
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:remote-task-complete:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        status,
        result,
        ...(stoppedThere === undefined ? {} : { stoppedThere }),
        ...(outcome === undefined ? {} : { remoteStopState: outcome.remoteStopState }),
        ...(outcome?.failure === undefined ? {} : { failure: outcome.failure }),
        ...(outcome?.expectedRunId === undefined ? {} : { expectedRunId: outcome.expectedRunId }),
        ...(outcome?.expectedGeneration === undefined
          ? {}
          : { expectedGeneration: outcome.expectedGeneration }),
        ...(stopCount === undefined ? {} : { stopCount }),
        ...(answer === undefined ? {} : { remoteResultRunId: answer.runId }),
        ...(answer?.executedModel === undefined ? {} : { executedModel: answer.executedModel }),
      })
      .pipe(
        Effect.catch((error) =>
          readTask(parentThreadId, taskId).pipe(
            Effect.flatMap(({ task }) => {
              if (task?.result == null) return Effect.fail(error);
              if (
                stoppedThere === "ran-out" ||
                task.ownership?.owner === "user" ||
                task.remoteChild?.stopCount !== stopCount ||
                (outcome !== undefined && task.remoteStopState === outcome.remoteStopState)
              )
                return Effect.void;
              return Effect.fail(error);
            }),
          ),
        ),
      );
  });

  const followScope = (
    parent: Pick<ThreadScope["thread"], "threadId" | "providerInstanceId">,
    remote: OrchestrationV2RemoteTaskChild,
  ) => scopeFor(hereId, parent, remote);

  const noteOffline = (task: OrchestrationV2Subagent, error: OrchestratorMcpFailure) =>
    state.update(task, () => ({
      connectionState: "unreachable",
      syncFailure: failureDetails(error, "TARGET_UNREACHABLE"),
    }));

  const synchronized = Effect.fn("RemoteDelegation.synchronized")(function* (
    task: OrchestrationV2Subagent,
    status?: OrchestratorMcpThreadRun["status"],
  ) {
    const lastSyncedAt = DateTime.formatIso(yield* DateTime.now);
    return yield* state.update(task, () => ({
      connectionState: "online",
      lastSyncedAt,
      syncFailure: undefined,
      ...(status === undefined ? {} : { lastKnownStatus: status }),
    }));
  });

  /**
   * Why following a task can never succeed, if that is what `error` means.
   * The far side's message already says what was refused and what to do; a
   * link forgotten here only reads as a bad request, so it is named.
   */
  const finalReason = Effect.fn("RemoteDelegation.finalReason")(
    function* (parentThreadId: ThreadId, taskId: NodeId, error: OrchestratorMcpFailure) {
      if (isFinal(error)) return error.message;
      if (error.code !== "invalid_request") return undefined;
      const { task } = yield* readTask(parentThreadId, taskId);
      const environmentId = task?.remoteChild?.environmentId;
      if (environmentId === undefined) return error.message;
      const link = yield* links.get(environmentId);
      return Option.isSome(link) ? undefined : error.message;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** A task's thread there that ended without a reply. */
  const noReply = "(The thread in the linked environment ended without a reply.)";

  const syncQuestions = Effect.fn("RemoteDelegation.syncQuestions")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    known: Set<RuntimeRequestId>,
    requests: readonly PendingRequestSummary[],
  ) {
    const pending = requests.map((request) => request.requestId);
    const prefix = remoteQuestionPrefix(taskId);
    for (const id of known) {
      if (pending.includes(id)) continue;
      const messageId = MessageId.make(`message:${prefix}${id}`);
      const { runs } = yield* threads.getThreadRecords(parentThreadId, ["runs"], {
        runForMessageId: messageId,
      });
      const queued = runs.find((run) => run.status === "queued" && run.userMessageId === messageId);
      if (queued) {
        yield* threads.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`cancel:${prefix}${id}`),
          threadId: parentThreadId,
          runId: queued.id,
        });
      }
      known.delete(id);
    }
    if (!pending.some((id) => !known.has(id))) return;
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    const remote = task?.remoteChild;
    if (remote === undefined || task?.result !== null) return;
    for (const id of pending) {
      if (known.has(id)) continue;
      if (thread.archivedAt !== null || thread.deletedAt !== null) {
        known.add(id);
        continue;
      }
      const approval = requests.find((item) => item.requestId === id && item.kind === "approval");
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${prefix}${id}`),
        threadId: parentThreadId,
        messageId: MessageId.make(`message:${prefix}${id}`),
        text:
          approval === undefined
            ? remoteQuestionNotice(taskId, remote.environmentId, remote.threadId, id)
            : approvalNotice({ taskId, ...approval }),
        notification: {
          source: { kind: "delegated_task", taskIds: [taskId] },
          ...(task.runId === null ? {} : { sourceRunId: task.runId }),
          outcome: "updated",
          summary:
            approval === undefined
              ? "Delegated task has a question"
              : "Delegated task needs approval",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      known.add(id);
    }
  });

  const stopAndRecord = Effect.fn("RemoteDelegation.stopAndRecord")(
    function* (
      scope: ThreadScope,
      original: OrchestrationV2Subagent,
      requested?: { key: string; reason?: string | undefined },
    ) {
      const { threadId: parent, id } = original;
      let { task } = yield* readTask(parent, id);
      if (task?.remoteChild === undefined || task.ownership?.owner === "user") {
        return yield* peerFailure(
          "The delegated task changed ownership.",
          "TASK_OWNERSHIP_CHANGED",
          "stop",
          "not_submitted",
          false,
          "task_not_cancellable",
        );
      }
      if (task.result !== null && !blocksParentRemoval(task)) return task;
      const previous = yield* state.observe(task);
      if (
        requested === undefined &&
        task.remoteStopState === "rejected" &&
        (task.remoteChild.stopCount ?? 0) === (previous.stopCount ?? 0)
      )
        return task;
      if (requested && task.result !== null) {
        if (
          previous.stopKey === requested.key &&
          (task.remoteStopState === "confirmed" || task.remoteStopState === "rejected")
        )
          return task;
        yield* threads.dispatch({
          type: "delegated_task.remote.stop",
          commandId: CommandId.make(`command:peer-stop:${id}:${requested.key}`),
          parentThreadId: parent,
          taskId: id,
        });
        task = (yield* readTask(parent, id)).task;
        if (task?.remoteChild === undefined || task.ownership?.owner === "user")
          return yield* peerFailure(
            "The delegated task changed ownership.",
            "TASK_OWNERSHIP_CHANGED",
            "stop",
            "not_submitted",
            false,
          );
      }
      const remote = task.remoteChild;
      const count = remote.stopCount ?? 0;
      const retry = requested === undefined && previous.stopCount === count;
      const key =
        requested?.key ??
        (retry ? previous.stopKey : undefined) ??
        `stop-${count}:${remote.runId ?? id}`;
      const reason = requested?.reason ?? (retry ? previous.stopReason : undefined);
      yield* state.update(task, () => ({ stopKey: key, stopReason: reason, stopCount: count }));
      if (
        (task.result === null && task.remoteStopState !== "requested") ||
        task.pendingRequests?.length
      ) {
        yield* updateTask(parent, id, (current) => ({
          ...(current.result === null ? { remoteStopState: "requested" as const } : {}),
          ...(current.pendingRequests?.length ? { pendingRequests: [] } : {}),
        }));
      }
      const attempt = yield* stopRemote(forwarding, scope, remote, key, {
        reason,
        activeRunIds: previous.activeRunIds,
        retry,
        wholeThread: previous.activeRunIds.length > 1,
      }).pipe(Effect.result);
      const error = attempt._tag === "Failure" ? attempt.failure : undefined;
      const remoteStopState = error === undefined ? "confirmed" : stopFailureState(error);
      const failure =
        error === undefined
          ? undefined
          : {
              ...failureDetails(error, "STOP_UNCONFIRMED"),
              stage: "remote.stop",
              retryable: remoteStopState !== "rejected",
            };
      if (error === undefined || error.reasonCode === "STOP_UNCONFIRMED") {
        yield* synchronized(task);
      } else if (remoteStopState !== "rejected") {
        yield* noteOffline(task, error);
      }
      yield* state.update(task, () => ({ stopFailure: failure }));
      const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
      yield* complete(
        parent,
        id,
        task.result === null ? "cancelled" : terminalStatus(task.status),
        task.result ??
          (error === undefined
            ? cancelled
            : `${cancelled} It could not be stopped in ${remote.label} and may still run there: ${error.message}`),
        remoteStopState === "confirmed" ? "stopped" : undefined,
        remote.stopCount,
        undefined,
        {
          remoteStopState,
          failure,
          expectedRunId: remote.runId,
          expectedGeneration: task.ownership?.generation,
        },
      );
      const current = (yield* readTask(parent, id)).task;
      if (current?.remoteChild === undefined || (current.remoteChild.stopCount ?? 0) !== count) {
        return yield* peerFailure(
          "The stop was superseded.",
          "STALE_TASK_VERSION",
          "stop",
          "unknown",
          true,
        );
      }
      if (error !== undefined && !requested && remoteStopState !== "rejected") return yield* error;
      return current;
    },
    (effect, _scope, task, _requested) =>
      task.remoteChild === undefined
        ? effect
        : state.withThread(
            task.threadId,
            task.remoteChild.environmentId,
            task.remoteChild.threadId,
            effect,
          ),
  );

  const syncRequests = Effect.fn("RemoteDelegation.syncRequests")(function* (
    task: OrchestrationV2Subagent,
    known: Set<RuntimeRequestId>,
    pending: readonly PendingRequestSummary[],
    run?: OrchestratorMcpThreadRun,
  ) {
    const remote = task.remoteChild;
    if (remote === undefined) return;
    const observed = yield* state.observe(task);
    const requests = taskRequests(remote, observed.activeRunIds, pending);
    yield* updateTask(task.threadId, task.id, (current) => pendingPatch(current, requests, run));
    yield* syncQuestions(task.threadId, task.id, known, requests);
  });

  const watchThread = Effect.fn("RemoteDelegation.watchThread")(function* (
    task: OrchestrationV2Subagent,
    known: Set<RuntimeRequestId>,
    observed: ReturnType<typeof threadObservation>,
    ready: Deferred.Deferred<void>,
  ) {
    const remote = task.remoteChild;
    if (relay === undefined || remote === undefined) return;
    let received = false;
    yield* relay
      .subscribe({
        threadId: remote.threadId,
        environmentId: remote.environmentId,
        acceptCompactTurnItems: true,
        acceptTextDeltas: true,
        acceptCompactItemBodies: true,
      })
      .pipe(
        Stream.runForEach((item) => {
          const pending = observed.apply(item);
          if (received && pending === undefined) return Effect.void;
          received = true;
          const tracking = following.get(task.id);
          if (tracking) tracking.liveRequests = pending;
          return Deferred.succeed(ready, undefined).pipe(
            Effect.andThen(synchronized(task)),
            Effect.andThen(
              pending === undefined ? Effect.void : syncRequests(task, known, pending),
            ),
          );
        }),
        Effect.ensuring(Deferred.succeed(ready, undefined)),
        Effect.ensuring(
          Effect.sync(() => {
            const tracking = following.get(task.id);
            if (tracking) tracking.liveRequests = undefined;
          }),
        ),
        Effect.retry({
          schedule: followRetry,
          while: (error) =>
            error._tag !== "PeerLinkThreadReadError" || error.reason === "unreachable",
        }),
        Effect.catch((error) =>
          Effect.logDebug("remote-delegation.thread-stream-ended", {
            taskId: task.id,
            reason: error._tag,
          }),
        ),
      );
  });

  const follow = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions: Set<RuntimeRequestId>,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      let defects = 0;
      const noDefect = Effect.sync(() => {
        defects = 0;
      });
      let observation: ReturnType<typeof threadObservation> | undefined;
      return Effect.scoped(
        Effect.gen(function* () {
          // On restart the wait may settle before the initial snapshot carrying media arrives.
          const ready = yield* Deferred.make<void>();
          const track = Effect.gen(function* () {
            if (relay === undefined) return;
            const { task } = yield* readTask(parentThreadId, taskId);
            if (!task?.remoteChild || task.result !== null) return;
            observation = threadObservation(task.remoteChild);
            yield* watchThread(task, questions, observation, ready);
          });
          yield* track.pipe(
            Effect.ensuring(Deferred.succeed(ready, undefined)),
            Effect.catch((cause) => Effect.logWarning("remote-delegation.stream-failed", cause)),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* followOnce(parentThreadId, taskId, questions, (runId, accepted) =>
            Deferred.await(ready).pipe(Effect.map(() => observation?.result(runId, accepted))),
          ).pipe(
            Effect.tap(noDefect),
            // `false` means it is still running there: follow again straight away.
            Effect.repeat({ while: (done) => !done }),
            Effect.catchTags({
              OrchestratorMcpFailure: Effect.fn("RemoteDelegation.followFailed")(function* (error) {
                const { task } = yield* readTask(parentThreadId, taskId);
                if (
                  task === undefined ||
                  task.ownership?.owner === "user" ||
                  task.remoteStopState === "rejected"
                )
                  return;
                // stopAndRecord already persisted the reachability of the stop attempt.
                if (task.result !== null) return yield* error;
                yield* noteOffline(task, error);
                const reason = yield* finalReason(parentThreadId, taskId, error);
                if (reason === undefined) return yield* error;
                const remoteStopState = stopFailureState(error);
                yield* complete(
                  parentThreadId,
                  taskId,
                  "failed",
                  reason,
                  undefined,
                  task.remoteChild?.stopCount,
                  undefined,
                  { remoteStopState, failure: failureDetails(error, "STOP_UNCONFIRMED") },
                );
                if (remoteStopState !== "rejected") return yield* error;
              }),
            }),
            Effect.tapError(() => noDefect),
            Effect.tapDefect(() =>
              Effect.sync(() => {
                defects += 1;
              }),
            ),
            failOnDefect,
            Effect.retry({ schedule: followRetry, while: () => defects < FOLLOW_MAX_DEFECTS }),
            Effect.catch(
              Effect.fn("RemoteDelegation.followGaveUp")(
                function* () {
                  const { task } = yield* readTask(parentThreadId, taskId);
                  const remote = task?.remoteChild;
                  // A task with its result keeps it; completing it again would owe another stop there.
                  if (remote === undefined || task?.result !== null) return;
                  const result = `Following the thread ${remote.threadId} in ${remote.label} failed repeatedly, so it may still run there (task_cancel stops it).`;
                  yield* complete(parentThreadId, taskId, "failed", result, undefined);
                },
                failOnDefect,
                Effect.retry(followRetry),
              ),
            ),
            Effect.andThen(() =>
              syncQuestions(parentThreadId, taskId, questions, []).pipe(
                failOnDefect,
                Effect.retry(followRetry),
              ),
            ),
            Effect.ignoreCause({ log: true }),
          );
        }),
      );
    });

  /**
   * One wait on the task's thread there; true once the task here is done.
   * A task completed here first (cancelled, or its parent stopped) is
   * stopped there, and done once that stop is recorded here.
   */
  const followOnce = Effect.fn("RemoteDelegation.followOnce")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions: Set<RuntimeRequestId>,
    observed: (
      runId: RunId,
      accepted: readonly RunId[],
    ) => Effect.Effect<ObservedResult | undefined>,
  ) {
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    if (task?.remoteChild === undefined) return true;
    const remote = task.remoteChild;
    const scope = followScope(
      { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
      remote,
    );
    if (task.ownership?.owner === "user") return true;
    const observation = yield* state.observe(task);
    const owed =
      task.remoteStopState === "requested" || (task.result !== null && blocksParentRemoval(task));
    if (owed) {
      const updated = yield* stopAndRecord(scope, task, undefined);
      return updated.remoteStopState === "rejected" || updated.remoteChild?.stoppedThere === true;
    }
    if (task.result !== null) return true;
    const currentRun = observation.activeRunIds[0] ?? remote.runId;
    if (observation.connectionState === "unreachable") {
      yield* state.update(task, () => ({ connectionState: "recovering" }));
    }
    const endedHere = threads
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: sequence,
        eventType: "subagent.updated",
      })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.result !== null,
        ),
        Stream.runHead,
        Effect.flatMap((ended) =>
          Option.isSome(ended) ? Effect.succeed({ endedHere: true } as const) : Effect.never,
        ),
      );
    const pending = task.status === "pending";
    const waited = yield* forwarding
      .waitForThread(
        scope,
        remote.environmentId,
        {
          threadId: remote.threadId,
          ...(currentRun === undefined ? {} : { runId: currentRun }),
          // A queued run is looked at again soon to see it start.
          timeoutMs: pending ? PENDING_WAIT_MS : FOLLOW_WAIT_MS,
          // A thread there whose run ended may still be waiting on its own
          // tasks to wake it for the answer, which a task here waits for too.
          // An older peer ignores this and reports the run alone.
          untilDelegatedWorkSettled: true,
        },
        canonicalJsonDigest(
          [...questions]
            .filter(
              (id) =>
                !task.pendingRequests?.some(
                  (request) => request.requestId === id && request.kind === "approval",
                ),
            )
            .toSorted(),
        ),
      )
      .pipe(Effect.raceFirst(endedHere));
    // The next look reads the result and stops it there.
    if ("endedHere" in waited) return false;
    if (waited.threadId !== remote.threadId)
      return yield* peerFailure(
        "The linked environment answered for a different thread.",
        "DELIVERY_UNCONFIRMED",
        "wait",
        "unknown",
        true,
      );
    yield* synchronized(task, waited.status === "idle" ? undefined : waited.status);
    if (waited.pendingRequests !== undefined || waited.pendingQuestionRequestIds !== undefined) {
      const requests = waited.pendingRequests ?? [
        ...((following.get(taskId)?.liveRequests ?? task.pendingRequests)?.filter(
          (item) => item.kind === "approval",
        ) ?? []),
        ...(waited.pendingQuestionRequestIds ?? []).map((requestId) => ({
          requestId,
          kind: "user_input" as const,
          runId: waited.runId,
        })),
      ];
      yield* syncRequests(task, questions, requests);
    }
    if (
      waited.timedOut ||
      waited.pendingQuestionRequestIds !== undefined ||
      (waited.pendingRequests !== undefined && !isTerminal(waited.status))
    ) {
      if (pending && waited.status !== "queued") {
        yield* threads
          .dispatch({
            type: "delegated_task.remote.start",
            commandId: CommandId.make(`command:remote-task-start:${taskId}`),
            parentThreadId,
            taskId,
          })
          .pipe(
            // A result or a cancel recorded meanwhile ended it here first.
            Effect.catch((error) =>
              readTask(parentThreadId, taskId).pipe(
                Effect.flatMap(({ task }) =>
                  task?.status !== "pending" ? Effect.void : Effect.fail(error),
                ),
              ),
            ),
          );
      }
      return false;
    }
    const settleAnswer = (answer: Answer, runId: RunId | null, status: string) =>
      state.withThread(
        parentThreadId,
        remote.environmentId,
        remote.threadId,
        Effect.gen(function* () {
          const { task: current } = yield* readTask(parentThreadId, taskId);
          if (!current?.remoteChild || current.ownership?.owner === "user") return true;
          if (current.result !== null) return current.remoteChild.stoppedThere === true;
          if (current.remoteStopState === "requested") return false;
          const latest = yield* state.observe(current);
          if (latest.activeRunIds.length > 1) {
            const remaining = yield* state.update(current, (now) => ({
              activeRunIds: now.activeRunIds.slice(1),
            }));
            yield* updateTask(parentThreadId, taskId, (task) =>
              pendingPatch(
                task,
                taskRequests(remote, remaining.activeRunIds, task.pendingRequests ?? []),
              ),
            );
            return false;
          }
          yield* updateTask(parentThreadId, taskId, (task) =>
            task.result === null && task.ownership?.owner !== "user"
              ? {
                  ...modelPatch(task, answer.run),
                  ...answer.patch,
                  ...(task.pendingRequests?.length ? { pendingRequests: [] } : {}),
                }
              : undefined,
          );
          const terminal = answer.incomplete ? "failed" : terminalStatus(status);
          yield* complete(
            parentThreadId,
            taskId,
            terminal,
            answer.text ?? noReply,
            "ran-out",
            remote.stopCount,
            runId === null ? undefined : { runId, executedModel: answer.patch.executedModel },
            {
              remoteStopState: "not_requested",
              expectedGeneration: current.ownership?.generation,
              expectedRunId: remote.runId,
            },
          );
          return yield* settled(parentThreadId, taskId);
        }),
      );
    // A task recorded without its run waits on the thread's latest; a
    // thread there with none has nothing left to wait for.
    if (waited.runId === null) {
      if (currentRun !== undefined || waited.status !== "idle")
        return yield* peerFailure(
          "The linked environment could not confirm the requested run.",
          "DELIVERY_UNCONFIRMED",
          "wait",
          "unknown",
          true,
        );
      const reply = yield* lastReply(
        forwarding.readThread,
        scope,
        remote,
        currentRun ?? null,
        "completed",
        waited,
      );
      return yield* settleAnswer(
        reply,
        currentRun ?? null,
        reply.text === undefined ? "failed" : "completed",
      );
    }
    if (!isTerminal(waited.status)) return false;
    // An accepted supplement owns the next answer. No earlier text needs fetching.
    if ((yield* state.observe(task)).activeRunIds.length > 1) {
      return yield* settleAnswer(
        { text: undefined, patch: {}, incomplete: false },
        waited.runId,
        waited.status,
      );
    }
    // A peer without `runScopedThreadWait` names the thread's latest answer, which may be another
    // open follow-up's run or its restart, and no run id here names a restart. While another task
    // shares the thread, this task's answer is then its own run's latest restart, the one waited on.
    const sharedThread =
      waited.resultRun !== undefined &&
      waited.resultRun.runId !== waited.runId &&
      (yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
        Effect.map(({ subagents }) => {
          const recordedAt = subagents.find((task) => task.id === taskId)?.startedAt ?? null;
          return subagents.some(
            (other) =>
              other.id !== taskId &&
              other.remoteChild?.environmentId === remote.environmentId &&
              other.remoteChild.threadId === remote.threadId &&
              // One that settled before this was recorded ran before it there.
              (recordedAt === null ||
                other.completedAt === null ||
                DateTime.isGreaterThan(other.completedAt, recordedAt)),
          );
        }),
      )) &&
      // A lookup that fails is retried with the wait rather than read as an older peer.
      !(yield* links
        .resolve(remote.environmentId)
        .pipe(Effect.map((peer) => peer.capabilities.runScopedThreadWait === true)));
    const resultRun =
      waited.resultRun !== undefined && !sharedThread
        ? waited.resultRun
        : { runId: waited.runId, status: waited.status };
    // Promoting queued sends can give several tasks one answer. Serialize only that answer
    // through the first commit so late followers (including after restart) can reuse it.
    const { environmentId, threadId } = remote;
    const { runId, status } = resultRun;
    if (!isTerminal(status)) return false;
    return yield* resultLocks.withLock(
      canonicalJsonDigest([parentThreadId, environmentId, threadId, runId]),
      Effect.gen(function* () {
        const {
          subagents: [owner],
        } = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentRemoteResult: { environmentId, threadId, runId },
        });
        const reply: Answer =
          owner?.result == null
            ? yield* lastReply(
                forwarding.readThread,
                scope,
                remote,
                runId,
                status,
                waited,
                yield* observed(runId, observation.acceptedRunIds),
                observation.acceptedRunIds,
              )
            : {
                text: owner.result,
                incomplete: owner.failure?.reasonCode === "RESULT_INCOMPLETE",
                patch: {
                  artifacts: owner.artifacts,
                  failure: owner.failure,
                  partial: owner.partial,
                  remoteResultSource: owner.remoteResultSource,
                  nextCursor: owner.nextCursor,
                  executedModel: owner.executedModel,
                  model: owner.model,
                  providerInstanceId: owner.providerInstanceId,
                  modelSelection: owner.modelSelection,
                },
              };
        return yield* settleAnswer(reply, runId, status);
      }),
    );
  });

  /**
   * Whether the task is done here after the follower reported its run ran
   * out there. A cancel or Stop that landed while the reply was read keeps
   * its result, and still owes a stop there for what may follow the run;
   * the next look sends it.
   */
  const settled = (parentThreadId: ThreadId, taskId: NodeId) =>
    readTask(parentThreadId, taskId).pipe(
      Effect.map(({ task }) => task?.remoteChild?.stoppedThere === true),
    );

  const following = new Map<
    NodeId,
    {
      again: boolean;
      readonly questions: Set<RuntimeRequestId>;
      liveRequests?: readonly PendingRequestSummary[] | undefined;
    }
  >();

  /**
   * `follow`, at most once per task. Asked again while it runs, say by a
   * Stop here on a task that already has its result, it looks once more
   * before it ends, so that stop is not missed.
   */
  const followOne = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions = new Set<RuntimeRequestId>(),
  ) =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined) {
        for (const id of questions) running.questions.add(id);
        running.again = true;
        return Effect.void;
      }
      const state = { again: false, questions: new Set(questions) };
      following.set(taskId, state);
      return follow(parentThreadId, taskId, state.questions).pipe(
        // Checked and released in one step, so a request between them is never lost.
        Effect.repeat({
          while: () => {
            if (state.again) {
              state.again = false;
              return true;
            }
            following.delete(taskId);
            return false;
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (following.get(taskId) === state) following.delete(taskId);
          }),
        ),
      );
    });

  const cancel: RemoteDelegation["Service"]["cancel"] = Effect.fn("RemoteDelegation.cancel")(
    function* (scope, task, input) {
      const remote = task.remoteChild;
      if (remote === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Delegated task ${task.id} is not remote.`,
        });
      }
      const key = yield* state.operationId(
        scope.requestNamespace,
        `cancel:${task.id}:${input.clientRequestId ?? (yield* random.uuidV4())}`,
      );
      const updated = yield* stopAndRecord(followScope(scope.thread, remote), task, {
        key,
        reason: input.reason,
      }).pipe(
        Effect.catchIf(
          (error) => error._tag !== "OrchestratorMcpFailure",
          (cause) =>
            Effect.logWarning("remote-delegation.cancel-record-failed", {
              taskId: task.id,
              cause,
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  peerFailure(
                    "Unable to record the cancellation.",
                    "HISTORY_PERSISTENCE_DEGRADED",
                    "stop",
                    "unknown",
                    true,
                  ),
                ),
              ),
            ),
        ),
      );
      if (updated.remoteStopState === "unreachable" || updated.remoteStopState === "unconfirmed") {
        yield* followOne(task.threadId, task.id).pipe(Effect.forkIn(followers));
      }
      return {
        taskId: task.id,
        status: task.result === null ? "cancel_requested" : terminalStatus(task.status),
        remoteStopState: updated.remoteStopState,
        ...(updated.failure === undefined ? {} : { failure: updated.failure }),
      } satisfies OrchestratorMcpTaskCancelResult;
    },
  );

  const refresh = Effect.fn("RemoteDelegation.refresh")(function* (
    scope: ThreadScope,
    task: OrchestrationV2Subagent,
  ) {
    const remote = task.remoteChild;
    const observation = yield* state.observe(task);
    if (!remote || task.result !== null) return taskState(task, observation);
    const read = yield* forwarding
      .readThread(followScope(scope.thread, remote), remote.environmentId, {
        threadId: remote.threadId,
        limit: 1,
        runLimit: 50,
      })
      .pipe(Effect.result);
    if (read._tag === "Failure") return taskState(task, yield* noteOffline(task, read.failure));
    const page = read.success;
    const active = page.thread.activeRunId;
    const owned = new Set(observation.activeRunIds);
    // The next accepted turn can start while the follower still holds the previous wait.
    const runId =
      active !== null && owned.has(active)
        ? active
        : (page.recentRuns.find(
            (candidate) => owned.has(candidate.runId) && !isTerminal(candidate.status),
          )?.runId ??
          observation.activeRunIds[0] ??
          remote.runId ??
          active);
    const run = page.recentRuns.find((candidate) => candidate.runId === runId);
    if (page.thread.threadId !== remote.threadId)
      return taskState(
        task,
        yield* noteOffline(
          task,
          peerFailure(
            "The linked environment answered for another thread.",
            "DELIVERY_UNCONFIRMED",
            "read",
            "unknown",
            true,
          ),
        ),
      );
    const status =
      run?.status ??
      (page.thread.activeRunId === runId && page.thread.status !== "idle"
        ? page.thread.status
        : undefined);
    if (runId != null && status === undefined)
      return taskState(
        task,
        yield* noteOffline(
          task,
          peerFailure(
            "The requested run was missing from the linked thread's status.",
            "HISTORY_INCOMPLETE",
            "read",
            "unknown",
            true,
          ),
        ),
      );
    const online = yield* synchronized(task, status);
    const live = following.get(task.id)?.liveRequests;
    const pending = taskRequests(
      remote,
      online.activeRunIds,
      page.pendingRequests ?? page.thread.pendingRequests ?? live ?? readPending(page, task),
    );
    const patch = pendingPatch(task, pending, run);
    if (patch !== undefined) {
      yield* updateTask(task.threadId, task.id, (current) => pendingPatch(current, pending, run));
    }
    return taskState({ ...task, ...patch }, online);
  });

  const runStatus = Effect.fn("RemoteDelegation.runStatus")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      if (task.remoteChild === undefined) return null;
      const current = yield* refresh(scope, task);
      if (current.connectionState !== "online" || current.status === "idle") return null;
      return current.status === "pending" ? ("queued" as const) : current.status;
    },
    Effect.catch((error) =>
      Effect.logWarning("remote-delegation.read-status", error).pipe(Effect.as(null)),
    ),
  );

  const waitForTask = Effect.fn("RemoteDelegation.waitForTask")(
    function* (scope: ThreadScope, taskId: NodeId, timeoutMs: number) {
      const parent = scope.thread.threadId;
      const afterSequence = yield* threads.getThreadEventSequence(parent);
      const { task } = yield* readTask(parent, taskId);
      if (!task?.remoteChild)
        return yield* peerFailure(
          "The delegated task was not found.",
          "THREAD_NOT_FOUND",
          "wait",
          "not_submitted",
          false,
          "task_not_found",
        );
      const ready = (task: OrchestrationV2Subagent) =>
        task.result !== null || !!task.pendingRequests?.length;
      if (ready(task)) return taskState(task, yield* state.observe(task));
      const changed = threads
        .streamStoredEventsFrom({
          threadId: parent,
          afterSequence,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === taskId &&
              ready(event.payload),
          ),
          Stream.runHead,
          Effect.flatMap((head) => {
            const event = Option.getOrUndefined(head)?.event;
            if (event?.type !== "subagent.updated") return Effect.never;
            const current = event.payload;
            return state
              .observe(current)
              .pipe(Effect.map((observation) => taskState(current, observation)));
          }),
        );
      const initial = refresh(scope, task).pipe(
        Effect.filterOrElse(
          (snapshot) =>
            snapshot.pendingRequests.length > 0 || snapshot.connectionState !== "online",
          () => Effect.never,
        ),
      );
      return yield* changed.pipe(
        Effect.raceFirst(initial),
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: Effect.fn("RemoteDelegation.waitTimeout")(function* () {
            const { task: latest } = yield* readTask(parent, taskId);
            if (latest === undefined)
              return yield* peerFailure(
                "The delegated task was not found.",
                "THREAD_NOT_FOUND",
                "wait",
                "not_submitted",
                false,
                "task_not_found",
              );
            return taskState(latest, yield* state.observe(latest), !ready(latest));
          }),
        }),
      );
    },
    Effect.catchIf(
      (error) => error._tag !== "OrchestratorMcpFailure",
      () =>
        Effect.fail(
          peerFailure(
            "Unable to watch the delegated task.",
            "HISTORY_INCOMPLETE",
            "wait",
            "unknown",
            true,
          ),
        ),
    ),
  );

  const start: RemoteDelegation["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // A finished task's follower has ended, so a Stop here that owes its
        // thread there a stop starts it again. Started before the scan below;
        // a Stop that slips between the two stays owed for the next start.
        yield* Stream.runForEach(threads.streamReactorEvents("lifecycle"), (event) =>
          event.type === "subagent.updated" &&
          event.payload.remoteChild?.stoppedThere === false &&
          (event.payload.remoteStopState === undefined ||
            event.payload.remoteStopState === "requested")
            ? followOne(event.threadId, event.payload.id).pipe(Effect.forkIn(followers))
            : Effect.void,
        ).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(followers, { startImmediately: true }),
        );
        const launches = yield* state.pending;
        yield* Effect.forEach(launches, (intent) => launcher.recover(intent.operationId), {
          discard: true,
        });
        const open = yield* projections.getOpenRemoteDelegatedTasks;
        yield* Effect.forEach(
          Map.groupBy(open, (task) => task.parentThreadId),
          Effect.fn("RemoteDelegation.recoverParent")(function* ([parentThreadId, tasks]) {
            // An answer while this server was down must also withdraw the queued wake.
            const { runs } = yield* threads
              .getThreadRecords(parentThreadId, ["runs"], {
                runStatuses: ["queued"],
              })
              .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
            const prefix = REMOTE_QUESTION_MESSAGE_PREFIX;
            const queued = new Map<string, Set<RuntimeRequestId>>();
            for (const { userMessageId } of runs) {
              if (!userMessageId?.startsWith(prefix)) continue;
              const separator = userMessageId.indexOf(":", prefix.length);
              if (separator < 0) continue;
              const key = userMessageId.slice(prefix.length, separator);
              const id = userMessageId.slice(separator + 1);
              if (!id.trim()) continue;
              const ids = queued.get(key) ?? new Set<RuntimeRequestId>();
              ids.add(RuntimeRequestId.make(id));
              queued.set(key, ids);
            }
            yield* Effect.forEach(
              tasks,
              ({ taskId }) =>
                followOne(parentThreadId, taskId, queued.get(encodeURIComponent(taskId))),
              { concurrency: "unbounded", discard: true },
            );
          }),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return RemoteDelegation.of({
    delegate,
    followUp,
    cancel,
    runStatus,
    start,
    taskState: refresh,
    resumeResult: Effect.fn("RemoteDelegation.resumeResult")(
      function* (scope, task) {
        const parent = scope.thread.threadId;
        const current = () =>
          readTask(parent, task.id).pipe(
            Effect.mapError(staleResult),
            Effect.flatMap(({ task: entry }) =>
              entry?.remoteChild && entry.ownership?.owner !== "user" && entry.threadId === parent
                ? Effect.succeed(entry)
                : Effect.fail(staleResult()),
            ),
          );
        const before = yield* current();
        const expectedResultId = taskResultId(task);
        if (taskResultId(before) !== expectedResultId) return yield* staleResult();
        if (before.nextCursor !== task.nextCursor) return before;
        const recovered = yield* resumeResult(
          forwarding.readThread,
          followScope(scope.thread, before.remoteChild!),
          before,
        );
        const { lastKnownStatus } = yield* state.observe(before);
        const change =
          recovered.nextCursor == null &&
          lastKnownStatus === "completed" &&
          before.failure?.reasonCode === "RESULT_INCOMPLETE"
            ? { ...recovered, status: lastKnownStatus }
            : recovered;
        yield* updateTask(parent, task.id, (entry) =>
          taskResultId(entry) === expectedResultId &&
          entry.nextCursor === before.nextCursor &&
          entry.remoteStopState === before.remoteStopState &&
          entry.ownership?.generation === before.ownership?.generation
            ? change
            : undefined,
        );
        const updated = yield* current();
        if (updated.nextCursor === before.nextCursor) return yield* staleResult();
        return updated;
      },
      (effect, _scope, task) => resultLocks.withLock(task.id, effect),
    ),
    pendingLaunches: state.pending,
    waitForTask,
  });
});

/** A defect, logged, as a failure, so a retry covers it. */
const failOnDefect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    Effect.logWarning("A remote task's follower hit a defect", Cause.die(defect)).pipe(
      Effect.andThen(Effect.fail(new Cause.UnknownError(defect, "A follower hit a defect."))),
    ),
  );

const terminalStatus = (status: string): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";

export const layer = Layer.effect(RemoteDelegation, make);
