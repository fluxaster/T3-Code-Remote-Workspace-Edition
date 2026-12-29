// oxlint-disable-next-line effecttsgo/node-builtin-import -- Drop the HTTP socket before writing the MCP result.
import * as NodeHttp from "node:http";
import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthMcpClientAccess,
  CommandId,
  type CollaborationArtifactReference,
  type PendingRequestSummary,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  OrchestrationV2ThreadStreamItem,
  PEER_LINK_THREAD_STREAM_ROUTE,
  type OrchestratorMcpThreadReadInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ProviderThreadId,
  ProviderTurnId,
  type Project,
  type RepositoryIdentity,
  RunAttemptId,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as PeerThreadRelay from "./PeerThreadRelay.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import type { PeerThreadRead } from "./PeerProtocol.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", { runScopedThreadWait: true });
/** The box on a version whose thread waits name the thread's latest answer, whoever sent it. */
const olderBox = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode" | "workspaceStrategy"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeTail: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of the wake for the later run's delegated work. */
  readonly nestedReply: Ref.Ref<string | null>;
  /** The run the box names as that wake's answer, and the reply's run. */
  readonly nestedRunId: Ref.Ref<RunId>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  readonly queuedStarted: Deferred.Deferred<"started" | "promoted">;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeTail: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    nestedReply: yield* Ref.make<string | null>(null),
    nestedRunId: yield* Ref.make(boxWakeRunId),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    queuedStarted: yield* Deferred.make<"started" | "promoted">(),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
  } satisfies BoxThread;
});

/** The box's projects: more than a page, with this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

interface BoxOptions {
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly workspaceRoot?: string;
  readonly listLaunch?: boolean;
}

const serveBox = (thread: BoxThread, options?: BoxOptions) =>
  servePeer(box, boxToolkitLayer(thread, options)).pipe(
    Effect.tap((peer) =>
      options?.defaultThreadEnvMode === undefined
        ? Effect.void
        : peer.settings.updateSettings({ defaultThreadEnvMode: options.defaultThreadEnvMode }),
    ),
  );

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const boxWakeRunId = RunId.make("run:box-wake");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (thread: BoxThread, options?: BoxOptions) => {
  const workspaceRoot = options?.workspaceRoot;
  const projects =
    workspaceRoot === undefined
      ? boxProjects
      : boxProjects.map((project) =>
          project.id === boxProject ? { ...project, workspaceRoot } : project,
        );
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      const activeRunId = (yield* Ref.get(thread.runless))
        ? null
        : !ThreadManagement.isTerminalRunStatus(yield* Ref.get(thread.status))
          ? boxRunId
          : (yield* Ref.get(thread.sent)).length > 0 &&
              !(yield* Deferred.isDone(thread.laterFinished))
            ? boxLaterRunId
            : null;
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access", activeRunId }),
        projectId: boxProject,
        ...(linkOrigin === null ? {} : { linkOrigin }),
      };
    });
  const runOf = (
    status: OrchestrationV2Run["status"],
    id: RunId = runId,
    ordinal = 1,
    userMessageId: MessageId = MessageId.make(`msg:${id}`),
  ): OrchestrationV2Run => ({
    id,
    threadId: ThreadId.make("thread:box"),
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId,
    rootNodeId: null,
    activeAttemptId: RunAttemptId.make("attempt:box"),
    status,
    requestedAt: DateTime.makeUnsafe(0),
    startedAt: DateTime.makeUnsafe(0),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  });
  const providerTurnOf = (model: string): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make("turn:box"),
    providerThreadId: ProviderThreadId.make("provider-thread:box"),
    nodeId: NodeId.make("node:box"),
    runAttemptId: RunAttemptId.make("attempt:box"),
    nativeTurnRef: null,
    ordinal: 1,
    status: "completed",
    startedAt: DateTime.makeUnsafe(0),
    completedAt: DateTime.makeUnsafe(0),
    model,
  });
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      if (shell === null) return null;
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const model = yield* Ref.get(thread.executedModel);
      const sent = yield* Ref.get(thread.sent);
      const laterEnded = yield* Deferred.isDone(thread.laterFinished);
      return {
        ...idleThreadProjection(shell),
        runs: runless
          ? []
          : [
              runOf(status),
              ...(sent.length === 0
                ? []
                : [runOf(laterEnded ? "completed" : "running", boxLaterRunId, 2)]),
            ],
        providerTurns: model === null ? [] : [providerTurnOf(model)],
      };
    });
  const requireThreadRecords = (threadId: ThreadId) =>
    projectionOf(threadId).pipe(
      Effect.filterOrFail(
        (projection): projection is NonNullable<typeof projection> => projection !== null,
        () => new Orchestrator.OrchestratorProjectionError({ threadId }),
      ),
    );
  const requireProjectThreadRecords = (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
  }) =>
    projectionOf(input.threadId).pipe(
      Effect.filterOrFail(
        (projection): projection is NonNullable<typeof projection> => projection !== null,
        () =>
          new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: input.projectId,
            threadId: input.threadId,
          }),
      ),
    );
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  let queuedStartSeen = false;
  const mocked = {
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => requireProjectThreadRecords(input),
    getThreadRecords: (threadId) => requireThreadRecords(threadId),
    getRunCount: (threadId) =>
      requireThreadRecords(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) {
          if ((yield* Deferred.await(thread.queuedStarted)) === "promoted") {
            yield* Deferred.await(thread.laterFinished);
            return {
              threadId: input.threadId,
              run: runOf("completed", boxLaterRunId),
              timedOut: false,
            };
          }
          if (queuedStartSeen) return yield* Effect.never;
          queuedStartSeen = true;
          return {
            threadId: input.threadId,
            run: runOf("running", boxQueuedRunId),
            timedOut: true,
          };
        }
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // As the box does, the run's own task holds the wait; a message queued behind does not.
          if (
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nested))
          ) {
            yield* Deferred.succeed(thread.nestedWaiting, undefined);
            yield* Deferred.await(thread.nestedSettled);
          }
          const woke =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nestedReply)) !== null;
          return {
            threadId: input.threadId,
            run: runOf(Option.isSome(laterDone) ? "completed" : "running", boxLaterRunId),
            timedOut: Option.isNone(laterDone),
            ...(woke
              ? {
                  resultRun: runOf("completed", yield* Ref.get(thread.nestedRunId)),
                }
              : {}),
          };
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: runOf(yield* Ref.get(thread.status), runId),
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled) ? { resultRun: runOf("completed", boxLaterRunId) } : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        return {
          threadId: input.threadId,
          run: runOf(
            later ? "completed" : yield* Ref.get(thread.status),
            later ? boxLaterRunId : runId,
          ),
          timedOut: Option.isNone(done),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        if (options.afterPosition === 299 && options.itemId === undefined) {
          yield* Ref.getAndSet(thread.beforeTail, Effect.void).pipe(Effect.flatten);
        }
        if (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill))) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const wakeReply = yield* Ref.get(thread.nestedReply);
        const wakeRunId = yield* Ref.get(thread.nestedRunId);
        const error = yield* Ref.get(thread.error);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(wakeReply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:wake-reply"),
                    runId: wakeRunId,
                    text: wakeReply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId === undefined
            ? replies.filter(
                (entry) => options.view === "activity" || entry.type === "assistant_message",
              )
            : replies.filter((entry) => entry.id === options.itemId);
        const matching = visible
          .filter((entry) => entry.position > (options.afterPosition ?? -1))
          .slice(0, yield* Ref.get(thread.pageSize));
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => {
            const baseItem = {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
            };
            const item: OrchestrationV2TurnItem =
              type === "error"
                ? {
                    ...baseItem,
                    type: "error",
                    failure: {
                      class: "provider_error",
                      message: text,
                      code: null,
                      retryable: null,
                    },
                  }
                : {
                    ...baseItem,
                    type: "assistant_message",
                    messageId: MessageId.make(`message:${id}`),
                    text,
                    streaming: false,
                  };
            return {
              position,
              visibility: "local" as const,
              sourceThreadId: threadId,
              sourceItemId: id,
              item,
            };
          }),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier: false,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.commandId, "interrupt").pipe(
        Effect.as({
          type: "interrupt_requested" as const,
          run: runOf("running"),
          dispatch: { sequence: 0, storedEvents: [] },
        }),
      ),
    dispatch: (command) =>
      command.type === "thread.stop"
        ? recordStop(command.commandId, "thread.stop").pipe(
            Effect.as({ sequence: 0, storedEvents: [] }),
          )
        : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
    sendToThread: (input) =>
      Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as({
          dispatch: { sequence: 0, storedEvents: [] },
          message: {
            id: input.messageId,
            threadId: input.threadId,
            runId: input.mode === "queue" ? boxQueuedRunId : boxLaterRunId,
            nodeId: null,
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
            role: "user" as const,
            text: input.text,
            attachments: [],
            turnId: null,
            streaming: false,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
          },
          run:
            input.mode === "queue"
              ? runOf("queued", boxQueuedRunId, 2, input.messageId)
              : runOf("running", boxLaterRunId, 2, input.messageId),
          turnItem: null,
          delivery: input.mode === "queue" ? ("queued" as const) : ("started" as const),
        }),
      ),
  } satisfies Partial<Threads>;
  const layerBoxCore = (() => {
    const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
    const layerStores = Layer.mergeAll(
      layerDatabase,
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
    );
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: "remote-delegation-box" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        continuationRequests: Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          { offer: () => Effect.void, take: Effect.never },
        ),
      },
    );
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-remote-delegation-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return ThreadManagement.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
      Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
      Layer.provideMerge(layerStores),
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  })();
  const layerBoxThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (base) =>
      ThreadManagement.ThreadManagementService.of({
        ...base,
        getThreadShell: (threadId) =>
          there(mocked.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
        getProjectThreadRecords: (input, kinds, options) =>
          there(requireProjectThreadRecords(input), (real) =>
            real.getProjectThreadRecords(input, kinds, options),
          ),
        getThreadRecords: (threadId, kinds, options) =>
          there(requireThreadRecords(threadId), (real) =>
            real.getThreadRecords(threadId, kinds, options),
          ),
        getRunCount: (threadId) =>
          there(mocked.getRunCount(threadId), (real) => real.getRunCount(threadId)),
        waitForThread: (input) =>
          there(mocked.waitForThread(input), (real) => real.waitForThread(input)),
        getTimelinePage: (threadId, options) =>
          there(mocked.getTimelinePage(threadId, options), (real) =>
            real.getTimelinePage(threadId, options),
          ),
        getMessagesById: (threadId, ids) =>
          there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
        interruptThread: (input) =>
          there(mocked.interruptThread(input), (real) => real.interruptThread(input)),
        dispatch: (command) =>
          there(mocked.dispatch(command), (real) =>
            recordStop(command.commandId, "thread.stop").pipe(
              Effect.when(Effect.succeed(command.type === "thread.stop")),
              Effect.andThen(real.dispatch(command)),
            ),
          ),
        stopDelegatedTasks: (input) =>
          there(mocked.stopDelegatedTasks(input), (real) =>
            recordStop(input.commandId, "delegated-tasks").pipe(
              Effect.andThen(real.stopDelegatedTasks(input)),
            ),
          ),
        sendToThread: (input) =>
          there(mocked.sendToThread(input), (real) => real.sendToThread(input)),
      }),
    ),
  );
  const layerBoxLaunches = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(
      Effect.all([ThreadLaunch.ThreadLaunchService, ThreadManagement.ThreadManagementService]),
      ([real, threads]) =>
        ThreadLaunch.ThreadLaunchService.of({
          ...real,
          launch: (input) =>
            Ref.get(thread.runless).pipe(
              Effect.flatMap((runless) =>
                Ref.set(thread.launched, input.threadId!).pipe(
                  Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
                  Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
                  Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
                  Effect.andThen(
                    Ref.set(thread.launchedWith, {
                      modelSelection: input.modelSelection,
                      runtimeMode: input.runtimeMode,
                      interactionMode: input.interactionMode,
                      workspaceStrategy: input.workspaceStrategy,
                    }),
                  ),
                  Effect.andThen(
                    options?.listLaunch
                      ? threads
                          .dispatch({
                            type: "thread.create",
                            threadId: input.threadId!,
                            commandId: input.commandId,
                            projectId: input.projectId,
                            title: input.title,
                            createdBy: "agent",
                            creationSource: "mcp",
                            runtimeMode: input.runtimeMode,
                            interactionMode: input.interactionMode,
                            modelSelection: input.modelSelection ?? modelSelection,
                            linkOrigin: input.linkOrigin,
                            delegatedFrom: input.delegatedFrom,
                            branch: null,
                            worktreePath: null,
                          })
                          .pipe(Effect.orDie)
                      : Effect.void,
                  ),
                  Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
                  Effect.as({
                    threadId: input.threadId!,
                    projection: {
                      ...idleThreadProjection({
                        ...liveThreadShell(input.threadId!, {
                          runtimeMode: input.runtimeMode,
                          interactionMode: input.interactionMode,
                        }),
                        projectId: input.projectId,
                        title: input.title,
                        modelSelection: input.modelSelection ?? modelSelection,
                      }),
                      runs:
                        input.initialMessage?.messageId && !runless
                          ? [runOf("running", runId, 1, input.initialMessage.messageId)]
                          : [],
                    },
                    resumed: false,
                  }),
                ),
              ),
            ),
        }),
    ),
  );
  const boxClaudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId: boxClaude.instanceId,
    driver: boxClaude.driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed"),
  };
  const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(box.environmentId),
    getDescriptor: Effect.succeed(box),
  });
  const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provide(layerBoxPeerLinks),
    Layer.provide(layerBoxEnv),
    Layer.provide(FetchHttpClient.layer),
  );
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(
      Layer.effect(
        ManagedProjectFolders.ManagedProjectFolders,
        Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
          ManagedProjectFolders.ManagedProjectFolders.of({ ...real, namedProjectsRoot: "/p" }),
        ),
      ),
    ),
    Layer.provide(ProviderRegistryMock.layer([boxClaude])),
    Layer.provide(ProviderAdapterRegistry.layerFromAdapters([boxClaudeAdapter])),
    Layer.provide(
      Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: (id) =>
              Effect.succeed(Option.fromNullishOr(projects.find((project) => project.id === id))),
            // More than a page, so finding the project with this repository pages.
            listPage: ({ cursor, limit }) =>
              Effect.succeed({
                projects: projects.slice(cursor, cursor + limit),
                nextCursor: cursor + limit < projects.length ? cursor + limit : null,
              }),
          }),
        ),
      ),
    ),
    Layer.provide(layerBoxSupport),
    Layer.provide(layerBoxCore),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
type ChangePeer = (
  forwarding: PeerForwarding.PeerForwarding["Service"],
) => Partial<PeerForwarding.PeerForwarding["Service"]>;

const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
  changePeer?: ChangePeer,
  threadRelay?: PeerThreadRelay.PeerThreadRelay["Service"],
) =>
  Effect.gen(function* () {
    const layerDatabase = Layer.succeedContext(database);
    const linking =
      kept ?? (yield* layerLinkingEnvironment(laptop, undefined, layerDatabase).pipe(Layer.build));
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
              take: Effect.never,
            },
          ),
        },
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const laptopProject: Project = {
      id: ProjectId.make("project:laptop"),
      title: "app",
      workspaceRoot: "/home/me/app",
      // A cold enrichment cache: the project itself reports no identity yet.
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      deletedAt: null,
    };
    const laptopRepoIdentity: RepositoryIdentity = {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    };
    const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(
            threadRelay === undefined
              ? Layer.empty
              : Layer.succeed(PeerThreadRelay.PeerThreadRelay, threadRelay),
          ),
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                return {
                  ...threads,
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                };
              }),
            ),
          ),
          Layer.provideMerge(
            changePeer === undefined
              ? PeerForwarding.layer
              : Layer.effect(
                  PeerForwarding.PeerForwarding,
                  Effect.map(PeerForwarding.PeerForwarding, (service) =>
                    PeerForwarding.PeerForwarding.of({ ...service, ...changePeer(service) }),
                  ),
                ).pipe(Layer.provide(PeerForwarding.layer)),
          ),
          Layer.provide(
            Layer.effect(
              ProjectService.ProjectService,
              Effect.map(ProjectService.ProjectService, (real) =>
                ProjectService.ProjectService.of({
                  ...real,
                  getById: () => Effect.succeedSome(laptopProject),
                }),
              ),
            ),
          ),
          Layer.provide(
            Layer.effect(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              Effect.map(RepositoryIdentityResolver.RepositoryIdentityResolver, (real) =>
                RepositoryIdentityResolver.RepositoryIdentityResolver.of({
                  ...real,
                  resolve: (cwd) =>
                    Effect.succeed(cwd === "/home/me/app" ? laptopRepoIdentity : null),
                }),
              ),
            ),
          ),
        ),
      ),
      Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-laptop-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (
        name: string,
        args: Record<string, unknown>,
        scope: McpInvocationContext.McpInvocationScope = parentScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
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
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const captureThreadReads = (
  nativeFetch: typeof globalThis.fetch,
  dropRead?: (input: OrchestratorMcpThreadReadInput) => boolean,
) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
        if (dropRead?.(rpc.params.arguments)) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

const setupDelegation = (options?: {
  readonly access?: AuthMcpClientAccess;
  readonly parentModelSelection?: ModelSelection;
  readonly startRemote?: boolean;
  readonly changePeer?: ChangePeer;
  readonly box?: BoxOptions;
}) =>
  Effect.gen(function* () {
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread, options?.box);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const a = yield* makeLaptop(database, offers, undefined, Effect.void, options?.changePeer);
    if (options?.startRemote) yield* a.remote.start();
    yield* linkTo(a.links, b, options?.access ?? "full-access");
    yield* seedParent(a, options?.parentModelSelection);
    return { thread, b, offers, database, a };
  });

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const read = yield* a.call("task_status", { taskId: delegated.taskId });
      expect((yield* projectedTask(a, delegated.taskId)).completionDelivery?.state).not.toBe(
        "acknowledged",
      );
      const status = yield* a
        .call("task_status", {
          taskId: delegated.taskId,
          resultId: (read.structuredContent as { resultId: string }).resultId,
          acknowledge: true,
        })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
        latestTerminalStatus: "completed",
        latestTerminalSummary: null,
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("preserves remote observation guards with no active parent run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);

      yield* Ref.set(thread.reply, "Remote result remains available.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );

      const parent = yield* a.projections.getThreadRecords(parentThreadId, ["runs", "subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
      const parentRun = parent.runs.find((run) => run.id === parentRunId);
      if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
      const now = yield* DateTime.now;
      const completedParentRun: OrchestrationV2Run = {
        ...parentRun,
        status: "completed",
        completedAt: now,
      };
      yield* a.sink.write({
        commandId: CommandId.make("command:change-remote-result-observer"),
        events: [
          {
            id: EventId.make("event:change-remote-result-observer"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: completedParentRun.id,
            providerInstanceId: completedParentRun.providerInstanceId,
            occurredAt: now,
            payload: completedParentRun,
          },
        ],
      });

      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.isError).toBe(true);
      expect(status.content).toEqual([
        {
          type: "text",
          text: JSON.stringify({
            _tag: "OrchestratorMcpFailure",
            code: "parent_not_active",
            message: "The calling provider no longer owns an active thread run.",
          }),
        },
      ]);
      const unacknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
      expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      // The parent runs with full access; the link allows less.
      const { thread, a } = yield* setupDelegation({
        access: "auto-accept-edits",
        parentModelSelection,
      });

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
      });

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        const { thread, a } = yield* setupDelegation({
          access,
          parentModelSelection: { ...modelSelection, options: [effort, mode] },
        });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there never runs its model on the parent's instance", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection.instanceId).toBe(
        boxClaude.instanceId,
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, b, a } = yield* setupDelegation();

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
        remoteStopState: "confirmed",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // The confirmed stop belongs to the old task. Its id cannot stop later work.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancelled",
        remoteStopState: "confirmed",
      });
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(1);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "the same key from another provider session replays identical requests and rejects conflicts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a } = yield* setupDelegation();

        const first = yield* delegateToBox(a);
        const replayed = yield* a.call(
          "delegate_task",
          {
            task: "Run the full suite on the box.",
            target: {
              environmentId: box.environmentId,
              providerInstanceId: instanceId,
              model: "gpt-5.4",
            },
            mode: "async",
            clientRequestId: "suite-on-box",
          },
          { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
        );
        expect(replayed.isError, JSON.stringify(replayed.content)).toBe(false);
        const same = replayed.structuredContent as {
          taskId: NodeId;
          remoteChild: { threadId: ThreadId };
        };
        expect(same.taskId).toBe(first.taskId);
        expect(same.remoteChild.threadId).toBe(first.remoteChild.threadId);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );

        const conflicting = yield* a.call(
          "delegate_task",
          {
            task: "Run a different suite on the box.",
            target: { environmentId: box.environmentId },
            clientRequestId: "suite-on-box",
          },
          { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
        );
        expect(conflicting.isError).toBe(true);
        expect(JSON.stringify(conflicting.content)).toContain("IDEMPOTENCY_CONFLICT");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a failed remote run’s earlier reply alongside its error", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "Working before the provider failed.");
      const error = "Provider failed: authentication expired on the destination.";
      yield* Ref.set(thread.error, error);
      yield* Ref.set(thread.status, "failed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "failed",
        result: "Working before the provider failed.",
        partial: true,
        failure: { message: error, partialResultAvailable: true },
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "failed",
        summary: "Working before the provider failed.",
        latestTerminalStatus: "failed",
        latestTerminalSummary: null,
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const { thread, a } = yield* setupDelegation();
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            const failed = yield* taskResult(a, delegated.taskId);
            expect(failed).toMatchObject({
              status: "failed",
              result: ownType === "error" ? "discarded history ".repeat(120) : result,
              partial: true,
            });
            if (ownType === "error") expect(failed?.failure?.message).toBe(result);
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          // A page moves on by however many items the response budget left it.
          const remaining = (read: OrchestratorMcpThreadReadInput) =>
            timeline.length - (read.afterPosition ?? 0);
          expect(pages[0]).toMatchObject({
            view: "activity",
            limit: 100,
            maxCharsPerItem: 20_000,
          });
          expect(pages.slice(1).some((read) => remaining(read) > 100)).toBe(true);
          for (const read of pages.slice(1))
            expect(read.maxCharsPerItem).toBe(remaining(read) > 100 ? 1 : 20_000);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
          expect(new Set(forwards).size).toBe(forwards.length);
          const refills = reads.filter((read) => read.itemId === "selected");
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "sparse",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "cancelled",
  "interrupted",
] as const)("reads a successful task with an aligned tail probe (%s)", (scenario) =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const middle = scenario === "later-run" || scenario === "shrinking";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: scenario === "sparse" && index % 2 === 0 ? "error" : "assistant_message",
          }));
        const timeline: Array<TimelineEntry> = [
          ...history(middle ? 150 : 300, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          ...(middle ? history(200, boxLaterRunId, "later") : []),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, 100);
        if (scenario === "growing") {
          yield* Ref.set(
            thread.beforeTail,
            Ref.set(thread.timeline, [...timeline, ...history(101, boxLaterRunId, "growth")]),
          );
        }
        if (scenario === "shrinking") {
          yield* Ref.set(thread.beforeTail, Ref.set(thread.timeline, timeline.slice(0, 151)));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeTail,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status =
          scenario === "cancelled" || scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:tail-probe"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        // The thread's final page starts at its canonical 100-item boundary.
        const tailPosition = Math.floor(timeline.length / 100) * 100 - 1;
        // Starts after the prompt, a cursor every peer accepts.
        expect(pages.at(0)?.afterPosition).toBe(0);
        expect(
          pages.every(
            (read) =>
              read.view === "messages" && read.limit === 100 && read.maxCharsPerItem === 20_000,
          ),
        ).toBe(true);
        if (scenario === "cancelled" || scenario === "interrupted") {
          // A run that did not complete keeps the established scan, without the probe.
          expect(pages.map((read) => read.afterPosition)).not.toContain(tailPosition);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards.length).toBeGreaterThan(0);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
        } else {
          expect(pages.at(1)?.afterPosition).toBe(tailPosition);
          const rest = pages.slice(2);
          if (scenario === "later-run" || scenario === "shrinking" || scenario === "growing") {
            // An inconclusive tail falls back to scanning from where the first page ended.
            expect(rest.length).toBeGreaterThan(0);
            const resumed = rest.map((read) => read.afterPosition ?? -1);
            expect(resumed[0]).toBeLessThan(tailPosition);
            expect(resumed).toEqual([...resumed].sort((left, right) => left - right));
          } else {
            // A terminal page holding the run's last reply ends the read there.
            expect(rest).toHaveLength(0);
          }
        }
        const refills = reads.filter((read) => read.itemId !== undefined);
        expect(refills).toHaveLength(scenario === "long" ? 4 : 0);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        status: "cancel_requested",
        remoteStopState: "unreachable",
        failure: { reasonCode: "TARGET_UNREACHABLE" },
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { database, a } = yield* setupDelegation();

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // Ownership belongs to the new follow-up. The settled task cannot interrupt it a second time.
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({
        status: "interrupted",
        remoteStopState: "confirmed",
      });
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* projectedTask(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
        remoteChild: { stoppedThere: true },
      });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.map((task) => task.remoteChild?.stopCount)).toEqual([undefined, undefined]);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A finished task there, then one follow-up that starts its run and, unless told not to, one queued behind it. */
const followUpsBehindEachOther = Effect.fnUntraced(function* (
  queueBehind = true,
  realRuns = false,
) {
  const { thread, b, a } = yield* setupDelegation({ startRemote: true });
  const delegated = yield* delegateToBox(a);
  yield* Ref.set(thread.reply, "All green.");
  yield* Ref.set(thread.status, "completed");
  yield* Deferred.succeed(thread.finished, undefined);
  yield* taskResult(a, delegated.taskId);
  const remoteThreadId = delegated.remoteChild.threadId;
  if (realRuns) {
    yield* a.orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:create:box-follow-ups"),
      createdBy: "user",
      creationSource: "web",
      threadId: remoteThreadId,
      projectId: boxProject,
      title: "Suite on the box",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* Ref.set(thread.real, a.threads);
  }
  const send = (message: string, mode?: "queue") =>
    a
      .call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteThreadId,
        message,
        ...(mode === undefined ? {} : { mode }),
      })
      .pipe(
        Effect.map((sent) => {
          expect(sent.isError, JSON.stringify(sent.structuredContent)).toBe(false);
          return (sent.structuredContent as { taskId: NodeId }).taskId;
        }),
      );
  const started = yield* send("Now run the slow suite too.");
  const queued = queueBehind ? yield* send("Then the e2e suite.", "queue") : undefined;
  return { thread, a, b, started, queued, remoteThreadId, send };
});

it.effect("a linked question wakes its parent once and an answer withdraws the queued wake", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
      const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
      const now = yield* DateTime.now;
      const request = {
        id: RuntimeRequestId.make("request:node-version"),
        nodeId: run.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session:box"),
        },
        createdAt: now,
        resolvedAt: null,
      } as const;
      const event = {
        id: EventId.make("event:question"),
        type: "runtime-request.updated",
        threadId: remoteThreadId,
        runId: run.id,
        occurredAt: now,
        payload: request,
      } as const;
      yield* a.sink.write({ events: [event] });
      const wakes = a.orchestrator.streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: 0,
        eventType: "message.updated",
      });
      const wake = yield* wakes.pipe(
        Stream.filterMap(({ event }) =>
          event.type === "message.updated" && event.payload.text.includes(request.id)
            ? Result.succeed(event.payload)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(wake.text).toContain(box.environmentId);
      expect(wake.text).toContain(remoteThreadId);
      expect(wake.notification?.sourceRunId).toBe(parentRunId);
      expect(wake.notification?.source).toMatchObject({
        kind: "delegated_task",
        taskIds: [started],
      });
      yield* a.sink.write({
        events: [
          {
            ...event,
            id: EventId.make("event:answered"),
            payload: { ...request, status: "resolved", resolvedAt: now },
          },
        ],
      });
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === wake.id &&
              event.payload.status === "cancelled",
          ),
          Stream.runHead,
        );
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(parent.messages.filter((message) => message.text.includes(request.id))).toHaveLength(
        1,
      );
      expect(parent.subagents.find((task) => task.id === started)?.result).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling a queued remote task leaves the rest of the queue unheld after a failed read",
  () =>
    Effect.gen(function* () {
      let statusUnavailable = false;
      const { fetch } = captureThreadReads(
        yield* FetchHttpClient.Fetch,
        (input) => statusUnavailable && input.limit === 1 && input.runLimit === 50,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
          const localMessageId = MessageId.make("message:box-local");
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:send:box-local"),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            messageId: localMessageId,
            text: "Summarize the suite results afterward.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const targetRunId = parent.subagents.find((task) => task.id === queued)?.remoteChild
            ?.runId;
          expect(before.runs.find((run) => run.id === targetRunId)?.status).toBe("queued");
          const localRun = before.runs.find((run) => run.userMessageId === localMessageId);
          expect(localRun?.status).toBe("queued");
          expect(localRun?.queueHeld ?? false).toBe(false);
          statusUnavailable = true;
          const cancel = yield* a.call("task_cancel", { taskId: queued });
          expect(cancel.structuredContent).toMatchObject({
            taskId: queued,
            status: "cancel_requested",
            remoteStopState: "unconfirmed",
            failure: { reasonCode: "DELIVERY_UNCONFIRMED" },
          });

          const after = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          expect(after.runs.find((run) => run.id === localRun?.id)?.queueHeld ?? false).toBe(false);
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancels a queued remote follow-up beyond the recent runs page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const targetId = parent.subagents.find((task) => task.id === queued)?.remoteChild?.runId;
      for (let i = 0; i < 50; i++) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:newer:${i}`),
          messageId: MessageId.make(`message:newer:${i}`),
          createdBy: "user",
          creationSource: "web",
          threadId: remoteThreadId,
          text: "Newer work",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      const target = before.runs.find((run) => run.id === targetId)!;
      const active = before.runs.find((run) => run.status === "starting")!;
      expect(target.status).toBe("queued");
      expect(before.runs.filter((run) => run.ordinal > target.ordinal)).toHaveLength(50);

      yield* a.call("task_cancel", { taskId: queued });

      const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      expect({
        target: runs.find((run) => run.id === targetId)?.status,
        active: runs.find((run) => run.id === active.id)?.status,
        newerHeld: runs.filter((run) => run.ordinal > target.ordinal && run.queueHeld).length,
      }).toEqual({ target: "cancelled", active: "starting", newerHeld: 0 });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling an active remote follow-up beyond the recent runs page stops its thread",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const activeId = parent.subagents.find((task) => task.id === started)?.remoteChild?.runId;
        for (let i = 0; i < 50; i++) {
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:newer:${i}`),
            messageId: MessageId.make(`message:newer:${i}`),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            text: "Newer work",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }
        const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        const active = before.runs.find((run) => run.id === activeId)!;
        expect(active.status).toBe("starting");
        expect(before.runs.filter((run) => run.ordinal > active.ordinal)).toHaveLength(50);

        yield* a.call("task_cancel", { taskId: started });

        const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        expect({
          active: runs.find((run) => run.id === activeId)?.status,
          newerHeld: runs.filter((run) => run.ordinal > active.ordinal && run.queueHeld).length,
        }).toEqual({ active: "interrupted", newerHeld: 50 });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there is pending here until its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued } = yield* followUpsBehindEachOther();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === queued)?.status).toBe("pending");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there runs here once its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, queued } = yield* followUpsBehindEachOther();
      yield* Deferred.succeed(thread.queuedStarted, "started");
      const started = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === queued &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
        );
      expect(Option.isSome(started)).toBe(true);
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(projection.nodes.find((node) => node.id === queued)?.status).toBe("running");
      expect(
        projection.turnItems.find((item) => item.type === "subagent" && item.subagentId === queued)
          ?.status,
      ).toBe("running");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("remote follow-ups promoted into one turn read and deliver its answer once", () =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, started, queued } = yield* followUpsBehindEachOther();
        reads.length = 0;
        yield* Ref.set(thread.pageSize, 100);
        // A different turn gave the same answer. It still gets its own delivery.
        yield* Ref.set(thread.laterReply, "All green.");
        yield* Deferred.succeed(thread.queuedStarted, "promoted");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const tasks = yield* Effect.all([taskResult(a, started), taskResult(a, queued!)]);
        for (const task of tasks) {
          expect(task).toMatchObject({ status: "completed", result: "All green." });
        }
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const deliveries = parent.runs.flatMap(
          (run) => run.delegatedCompletion?.delivery?.taskIds ?? [],
        );
        expect(deliveries.filter((id) => id === started || id === queued)).toHaveLength(1);
        expect(reads).toHaveLength(1);
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up ends here when its own run ends there, with another queued behind it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started } = yield* followUpsBehindEachOther();
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up whose run there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started, send } = yield* followUpsBehindEachOther(false);
      // The follow-up's run there ends after delegating a review of its own.
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "Started the review.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, started).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The next send queues while the thread there is answering the review's result.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedReply, "The review found nothing.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The review found nothing.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up keeps its own answer when an older box names another's restarted run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b, started, send } = yield* followUpsBehindEachOther(false);
      yield* Ref.set(b.descriptor, olderBox);
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      yield* Deferred.await(thread.nestedWaiting);

      // The send queued behind it runs and restarts there, and the box names that as the answer.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedRunId, continuationOf(boxQueuedRunId));
      yield* Ref.set(thread.nestedReply, "The e2e suite passes.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          const cancel = yield* before.call("task_cancel", { taskId: task.taskId });
          expect(cancel.isError, JSON.stringify(cancel.content)).toBe(false);
          expect(cancel.structuredContent).toMatchObject({ remoteStopState: "unreachable" });
          expect(yield* projectedTask(before, task.taskId)).toMatchObject({
            status: "cancelled",
            remoteStopState: "unreachable",
            remoteChild: { stoppedThere: false },
          });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toContainEqual({
        parentThreadId,
        taskId: delegated.taskId,
      });
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("delegations stay in the peer project root unless worktree isolation is asked for", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const repo = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-remote-delegation-repo-",
      });
      const runGit = (args: ReadonlyArray<string>) =>
        spawner
          .exitCode(ChildProcess.make("git", [...args], { cwd: repo }))
          .pipe(Effect.tap((code) => Effect.sync(() => expect(code).toBe(0))));
      yield* runGit(["init", "-b", "main"]);
      yield* runGit([
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      ]);
      // The peer defaults new threads to worktrees, which a task without worktree isolation must not inherit.
      const { thread, a } = yield* setupDelegation({
        box: { defaultThreadEnvMode: "worktree", workspaceRoot: repo },
      });
      const target = {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      };

      const shared = yield* a.call("delegate_task", {
        task: "Inspect the repo in place.",
        target,
        isolation: "shared",
        clientRequestId: "shared",
      });
      expect(shared.isError, JSON.stringify(shared.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({ type: "root" });

      const omitted = yield* a.call("delegate_task", {
        task: "Inspect the repo with default isolation.",
        target,
        clientRequestId: "omitted",
      });
      expect(omitted.isError, JSON.stringify(omitted.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({ type: "root" });

      const worktree = yield* a.call("delegate_task", {
        task: "Edit in a separate worktree.",
        target,
        isolation: "worktree",
        clientRequestId: "worktree",
      });
      expect(worktree.isError, JSON.stringify(worktree.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toMatchObject({
        type: "worktree",
        startFromOrigin: true,
      });
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

const projectedTask = (a: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  a.threads
    .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
    .pipe(Effect.map(({ subagents }) => subagents[0]!));

const changeRead =
  (
    change: (read: PeerThreadRead, input: OrchestratorMcpThreadReadInput) => PeerThreadRead,
  ): ChangePeer =>
  (forwarding) => ({
    readThread: (scope, environmentId, input) =>
      forwarding
        .readThread(scope, environmentId, input)
        .pipe(Effect.map((read) => change(read, input))),
  });

it.effect(
  "writes the launch intent before the peer sees the task and records a compensating stop after parent Stop",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        const intents = a.remote.pendingLaunches!;
        const seen = yield* Deferred.make<string>();
        yield* Ref.set(
          thread.afterLaunch,
          Effect.gen(function* () {
            const [intent] = yield* intents;
            expect(intent).toMatchObject({
              parentThreadId,
              targetEnvironmentId: box.environmentId,
              state: "launching",
            });
            expect(intent?.requestDigest).toBeTruthy();
            yield* Deferred.succeed(seen, intent!.operationId);
            for (const type of ["thread.delete", "thread.archive"] as const) {
              const failure = yield* a.orchestrator
                .dispatch({
                  type,
                  commandId: CommandId.make(`before-registration:${type}`),
                  threadId: parentThreadId,
                })
                .pipe(Effect.flip);
              expect(failure).toMatchObject({
                reasonCode: "TARGET_BUSY",
                commitState: "not_submitted",
              });
            }
            yield* a.orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("command:stop-before-registration"),
              threadId: parentThreadId,
            });
          }).pipe(Effect.orDie),
        );
        const rejected = yield* a.call("delegate_task", {
          task: "Launch once",
          clientRequestId: "orphan",
          target: { environmentId: box.environmentId },
        });
        expect(rejected.isError).toBe(true);
        const id = yield* Deferred.await(seen);
        const intent = yield* a.links.delegations!.find(id);
        expect(intent).toMatchObject({
          state: "cancel_requested",
          remoteStopState: "confirmed",
          remoteChild: { threadId: yield* Ref.get(thread.launched) },
        });
        expect(yield* intents).toHaveLength(0);
        expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["thread.archive", "thread.delete"] as const)(
  "refuses to reserve a late launch after %s wins the lock",
  (type) =>
    Effect.scoped(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const { a, thread } = yield* setupDelegation({
          changePeer: (peer) => ({
            call: (scope, tool, environment, input) =>
              peer
                .call(scope, tool, environment, input)
                .pipe(
                  Effect.tap(() =>
                    tool.name === "t3_project_list"
                      ? Deferred.succeed(ready, undefined).pipe(
                          Effect.andThen(Deferred.await(resume)),
                        )
                      : Effect.void,
                  ),
                ),
          }),
        });
        const launch = yield* a.remote
          .delegate(parentScope, {
            task: "Late launch",
            target: { environmentId: box.environmentId },
          })
          .pipe(Effect.flip, Effect.forkScoped());
        yield* Deferred.await(ready);
        yield* a.orchestrator.dispatch({
          type,
          threadId: parentThreadId,
          commandId: CommandId.make(type),
        });
        yield* Deferred.succeed(resume, undefined);
        expect((yield* Fiber.join(launch)).commitState).toBe("not_submitted");
        expect(yield* a.remote.pendingLaunches!).toEqual([]);
        expect(yield* Ref.get(thread.launched)).toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("only a proven preflight refusal frees a launch key for a corrected request", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();
      const input = {
        task: "Run after validation",
        clientRequestId: "corrected",
        target: { environmentId: box.environmentId },
      };
      const failure = yield* Effect.flip(
        a.remote.delegate(parentScope, {
          ...input,
          attachments: [
            {
              type: "image",
              id: "upload-1",
              name: "example.png",
              mimeType: "image/png",
              sizeBytes: 1,
            },
          ],
        }),
      );
      expect(failure).toMatchObject({
        reasonCode: "ARTIFACT_NOT_FOUND",
        commitState: "not_submitted",
      });
      expect(yield* a.remote.pendingLaunches!).toHaveLength(0);
      expect(yield* Ref.get(thread.launched)).toBeNull();
      const task = yield* a.remote.delegate(parentScope, input);
      expect((yield* projectedTask(a, task.taskId)).remoteChild?.threadId).toBe(
        yield* Ref.get(thread.launched),
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["gateway", "structured", "internal"] as const)(
  "recovers a lost launch receipt by the original request key without sending a second launch (%s)",
  (failure) =>
    Effect.gen(function* () {
      const fetch = yield* FetchHttpClient.Fetch;
      let launches = 0;
      let key: string | undefined;
      const lookups: string[] = [];
      let offline = true;
      const intercept: typeof globalThis.fetch = async (input, init) => {
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
        const call = body.startsWith("{")
          ? (JSON.parse(body) as {
              id: number;
              params?: { name?: string; arguments?: { clientRequestId: string } };
            })
          : undefined;
        if (call?.params?.name === "t3_thread_launch") {
          launches++;
          key = call.params.arguments?.clientRequestId;
          const accepted = await fetch(input, init);
          await accepted.arrayBuffer();
          if (failure === "gateway") return new Response(null, { status: 524 });
          if (failure === "internal")
            return Response.json({
              jsonrpc: "2.0",
              id: call.id,
              error: { code: -32603, message: "Internal error saving the reply" },
            });
          return Response.json({
            jsonrpc: "2.0",
            id: call.id,
            result: {
              isError: true,
              content: [],
              structuredContent: {
                code: "orchestration_error",
                reasonCode: "DELIVERY_UNCONFIRMED",
                message: "No acknowledgement",
              },
            },
          });
        }
        if (call?.params?.name === "t3_thread_list") {
          lookups.push(call.params.arguments!.clientRequestId);
          if (offline) return new Response(null, { status: 503 });
        }
        return fetch(input, init);
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread, { listLaunch: true });
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const a = yield* makeLaptop(database, offers, linking);
              yield* linkTo(a.links, b, "full-access");
              yield* seedParent(a);
              const response = yield* a.call("delegate_task", {
                task: "Recover by key",
                clientRequestId: "lost-ack",
                target: { environmentId: box.environmentId },
              });
              expect(response.isError).toBe(true);
              expect(yield* a.remote.pendingLaunches!).toMatchObject([
                {
                  state: "launch_unconfirmed",
                  operationId: key,
                  parentThreadId,
                },
              ]);
              expect(yield* a.projections.getOpenRemoteDelegatedTasks).toHaveLength(0);
            }),
          );
          offline = false;
          const after = yield* makeLaptop(database, offers, linking);
          yield* Ref.set(thread.status, "completed");
          yield* Ref.set(thread.reply, "Recovered original");
          yield* Deferred.succeed(thread.finished, undefined);
          yield* after.remote.start();
          const result = yield* after.orchestrator
            .streamStoredEventsFrom({
              threadId: parentThreadId,
              afterSequence: 0,
              eventType: "subagent.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) => event.type === "subagent.updated" && event.payload.result !== null,
              ),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );
          expect(result.event.payload).toMatchObject({
            status: "completed",
            result: "Recovered original",
            remoteChild: { threadId: yield* Ref.get(thread.launched) },
          });
          expect(launches).toBe(1);
          expect(lookups.length).toBeGreaterThan(0);
          expect(new Set(lookups)).toEqual(new Set([key]));
          expect(yield* after.remote.pendingLaunches!).toHaveLength(0);
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, intercept));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "an interrupted caller leaves a durable launch that the live service reconciles by key",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const accepted = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const { a, thread } = yield* setupDelegation({
          box: { listLaunch: true },
          changePeer: (peer) => ({
            call: (scope, tool, environment, args) =>
              peer.call(scope, tool, environment, args).pipe(
                Effect.tap(() => {
                  if (tool.name === "t3_thread_launch")
                    return Deferred.succeed(accepted, undefined).pipe(Effect.andThen(Effect.never));
                  if (tool.name === "t3_thread_list") return Deferred.await(resume);
                  return Effect.void;
                }),
              ),
          }),
        });
        const launch = yield* a.remote
          .delegate(parentScope, {
            task: "Cancel in flight",
            clientRequestId: "interrupted-launch",
            target: { environmentId: box.environmentId },
          })
          .pipe(Effect.forkScoped());
        yield* Deferred.await(accepted);
        yield* Fiber.interrupt(launch);
        const [intent] = yield* a.remote.pendingLaunches!;
        expect(intent).toMatchObject({
          state: "launch_unconfirmed",
          failure: { reasonCode: "DELIVERY_UNCONFIRMED" },
        });
        yield* a.orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("command:stop-after-disconnect"),
          threadId: parentThreadId,
        });
        yield* Deferred.succeed(resume, undefined);
        yield* Deferred.await(thread.interruptedOnce);
        const store = a.links.delegations!;
        expect(
          yield* store.withOperation(intent!.operationId, store.find(intent!.operationId)),
        ).toMatchObject({
          state: "cancel_requested",
          remoteStopState: "confirmed",
          remoteChild: { threadId: yield* Ref.get(thread.launched) },
        });
        expect(yield* Ref.get(thread.interrupted)).toBe(1);
        expect(yield* a.remote.pendingLaunches!).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("records a refused stop without confirming it or retrying behind the user's back", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:lower"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      const response = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(response.structuredContent).toMatchObject({
        remoteStopState: "rejected",
        failure: { reasonCode: "PERMISSION_ESCALATION_BLOCKED", retryable: false },
      });
      const task = yield* projectedTask(a, delegated.taskId);
      expect(task.remoteChild?.stoppedThere).not.toBe(true);
      expect(task.remoteStopState).toBe("rejected");
      const read = yield* a.call("task_status", { taskId: task.id });
      const ack = yield* a.call("task_status", {
        taskId: task.id,
        acknowledge: true,
        resultId: (read.structuredContent as { resultId: string }).resultId,
      });
      expect(ack.structuredContent).toMatchObject({
        resultState: "unconfirmed",
        remoteStopState: "rejected",
      });
      yield* a.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make("command:late-ack"),
        parentThreadId,
        taskId: task.id,
        expectedResultId: (read.structuredContent as { resultId: string }).resultId,
        observedByRunId: parentRunId,
      });
      expect((yield* projectedTask(a, task.id)).completionDelivery).toEqual(
        task.completionDelivery,
      );
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toContainEqual({
        parentThreadId,
        taskId: task.id,
      });
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
      expect(yield* a.remote.taskState!(parentScope, task)).toMatchObject({
        resultState: "unconfirmed",
        activeRunIds: [boxRunId],
        remoteStopState: "rejected",
      });
      yield* a.orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:restore"),
        threadId: parentThreadId,
        runtimeMode: "full-access",
      });
      const retry = yield* a.call("task_cancel", {
        taskId: task.id,
        clientRequestId: "explicit-retry",
      });
      expect(retry.structuredContent).toMatchObject({
        status: "cancelled",
        remoteStopState: "confirmed",
      });
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toHaveLength(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an interrupt request still running on the peer remains unconfirmed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupDelegation({
        changePeer: () => ({
          interruptThread: (_scope, _environment, input) =>
            Effect.succeed({
              threadId: input.threadId,
              runId: boxRunId,
              status: "interrupt_requested",
            }),
        }),
      });
      const delegated = yield* delegateToBox(a);
      const response = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(response.structuredContent).toMatchObject({
        remoteStopState: "unconfirmed",
        failure: { reasonCode: "STOP_UNCONFIRMED" },
      });
      const task = yield* projectedTask(a, delegated.taskId);
      expect(task.remoteChild?.stoppedThere).not.toBe(true);
      expect(yield* a.remote.taskState!(parentScope, task)).toMatchObject({
        connectionState: "online",
        remoteStopState: "unconfirmed",
        resultState: "unconfirmed",
        activeRunIds: [boxRunId],
      });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a delayed stop only confirms after its own run exits and leaves the next run alone",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const retries = yield* steppedRetries;
        const attempts = yield* Ref.make(0);
        const { a, thread } = yield* setupDelegation({
          changePeer: (peer) => ({
            ...changeRead((read) =>
              read.recentRuns[0]?.status !== "interrupted"
                ? read
                : {
                    ...read,
                    thread: { ...read.thread, activeRunId: boxLaterRunId, status: "running" },
                  },
            )(peer),
            interruptThread: (_scope, _environment, input) =>
              Ref.update(attempts, (n) => n + 1).pipe(
                Effect.as({
                  threadId: input.threadId,
                  runId: boxRunId,
                  status: "interrupt_requested" as const,
                }),
              ),
          }),
        }).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
        const delegated = yield* delegateToBox(a);
        const response = yield* a.call("task_cancel", { taskId: delegated.taskId });
        expect(response.structuredContent).toMatchObject({ remoteStopState: "unconfirmed" });
        yield* Queue.take(retries.failed);
        const before = yield* Ref.get(attempts);
        expect(before).toBeGreaterThan(0);
        expect((yield* projectedTask(a, delegated.taskId)).remoteChild?.stoppedThere).toBe(false);
        yield* Ref.set(thread.status, "interrupted");
        yield* Queue.offer(retries.retry, undefined);
        const settled = yield* stoppedThere(a, delegated.taskId, null);
        expect(settled).toMatchObject({ remoteStopState: "confirmed" });
        expect(settled?.failure).toBeUndefined();
        expect(yield* Ref.get(attempts)).toBe(before);
        expect(yield* a.projections.getOpenRemoteDelegatedTasks).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["started", "queued"] as const)(
  "an accepted %s supplement keeps the original task open and reports the answering model",
  (delivery) =>
    Effect.scoped(
      Effect.gen(function* () {
        const nextWait = yield* Deferred.make<void>();
        const provider = ProviderInstanceId.make("second-provider");
        const { a, thread } = yield* setupDelegation({
          changePeer: (peer) => ({
            ...changeRead((read) => ({
              ...read,
              recentRuns: read.recentRuns.map((run) =>
                run.runId !== boxLaterRunId
                  ? run
                  : {
                      ...run,
                      providerInstanceId: provider,
                      model: "new-selection",
                      executedModel: "new-execution",
                    },
              ),
            }))(peer),
            waitForThread: (scope, environmentId, input, cursor) =>
              (input.runId === boxRunId ? Effect.void : Deferred.succeed(nextWait, undefined)).pipe(
                Effect.andThen(peer.waitForThread(scope, environmentId, input, cursor)),
              ),
          }),
        });
        const delegated = yield* delegateToBox(a);
        const sent = yield* a.call("t3_thread_send", {
          environmentId: box.environmentId,
          threadId: delegated.remoteChild.threadId,
          mode: delivery === "queued" ? "queue" : "auto",
          message: "Check the new requirement too.",
          clientRequestId: "supplement",
        });
        expect(sent.structuredContent).toMatchObject({ delivery, taskId: delegated.taskId });
        const original = yield* projectedTask(a, delegated.taskId);
        const current = yield* a.remote.taskState!(parentScope, original);
        expect(current.activeRunIds).toEqual([
          boxRunId,
          delivery === "queued" ? boxQueuedRunId : boxLaterRunId,
        ]);
        expect(current.hasPendingChildRuns).toBe(true);
        yield* Ref.set(thread.reply, "Stale answer");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* Deferred.await(nextWait);
        expect((yield* projectedTask(a, delegated.taskId)).result).toBeNull();
        yield* Ref.set(thread.laterReply, "The revised answer.");
        yield* Deferred.succeed(thread.queuedStarted, "promoted");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const task = yield* taskResult(a, delegated.taskId);
        expect(task).toMatchObject({
          status: "completed",
          providerInstanceId: provider,
          model: "new-selection",
          executedModel: "new-execution",
          remoteResultRunId: boxLaterRunId,
        });
        expect(task?.result).toContain("The revised answer.");
        expect(task?.result).not.toContain("Stale answer");
        const settled = yield* a.remote.taskState!(parentScope, task!);
        expect(settled).toMatchObject({
          requestedProviderInstanceId: instanceId,
          requestedModel: modelSelection.model,
          activeRunIds: [],
          hasPendingChildRuns: false,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "two busy supplements settle in order and report the active provider before the first wait returns",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const queued = yield* Deferred.make<void>();
        const switched = ProviderInstanceId.make("switched-provider");
        const { a, thread } = yield* setupDelegation({
          changePeer: (peer) => ({
            ...changeRead((read) => ({
              ...read,
              recentRuns: read.recentRuns.map((run) =>
                run.runId === boxLaterRunId
                  ? { ...run, providerInstanceId: switched, model: "second" }
                  : run,
              ),
            }))(peer),
            waitForThread: (scope, environmentId, input, cursor) =>
              (input.runId === boxQueuedRunId
                ? Deferred.succeed(queued, undefined)
                : Effect.void
              ).pipe(Effect.andThen(peer.waitForThread(scope, environmentId, input, cursor))),
          }),
        });
        const task = yield* delegateToBox(a);
        for (const mode of ["auto", "queue"]) {
          const sent = yield* a.call("t3_thread_send", {
            mode,
            environmentId: box.environmentId,
            threadId: task.remoteChild.threadId,
            message: `Add ${mode}`,
            clientRequestId: `add-${mode}`,
          });
          expect(sent.structuredContent).toMatchObject({ taskId: task.taskId });
        }
        yield* Ref.set(thread.status, "completed");
        const status = yield* a.remote.taskState!(
          parentScope,
          yield* projectedTask(a, task.taskId),
        );
        expect(status).toMatchObject({
          model: "second",
          providerInstanceId: switched,
          status: "running",
          activeRunIds: [boxRunId, boxLaterRunId, boxQueuedRunId],
          hasPendingChildRuns: true,
        });
        yield* Ref.set(thread.reply, "Old reply");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* Ref.set(thread.laterReply, "Intermediate reply");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        yield* Deferred.await(queued);
        const stillOpen = yield* projectedTask(a, task.taskId);
        expect(stillOpen.result).toBeNull();
        expect((yield* a.links.delegations!.observe(stillOpen)).activeRunIds).toEqual([
          boxQueuedRunId,
        ]);
        yield* Ref.set(thread.laterReply, "Combined answer");
        yield* Deferred.succeed(thread.queuedStarted, "promoted");
        expect(yield* taskResult(a, task.taskId)).toMatchObject({
          status: "completed",
          result: "Combined answer",
          model: "second",
          providerInstanceId: switched,
        });
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("updates pending questions and five approval kinds and wakes the waiting parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const blocked = yield* Deferred.make<void>();
      let pending: readonly PendingRequestSummary[] = [];
      let delivered = false;
      const { a } = yield* setupDelegation({
        changePeer: (peer) => ({
          ...changeRead((read) => ({ ...read, pendingRequests: pending }))(peer),
          waitForThread: (_scope, _environment, input) =>
            Effect.gen(function* () {
              if (delivered) return yield* Effect.never;
              yield* Deferred.await(blocked);
              delivered = true;
              return {
                threadId: input.threadId,
                runId: boxRunId,
                status: "waiting" as const,
                timedOut: false,
                pendingRequests: pending,
              };
            }),
        }),
      });
      const task = yield* delegateToBox(a);
      const waiting = yield* a.remote.waitForTask!(parentScope, task.taskId, 45_000).pipe(
        Effect.tap(() => Deferred.succeed(ready, undefined)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const kinds = [
        "command",
        "file-read",
        "file-change",
        "mcp-elicitation",
        "permission",
      ] as const;
      pending = [
        ...kinds.map((requestKind) => ({
          requestId: RuntimeRequestId.make(`approval:${requestKind}`),
          kind: "approval" as const,
          requestKind,
          runId: boxRunId,
        })),
        { requestId: RuntimeRequestId.make("question"), runId: boxRunId, kind: "user_input" },
        {
          requestId: RuntimeRequestId.make("sibling"),
          runId: boxLaterRunId,
          kind: "approval",
          requestKind: "command",
        },
      ];
      yield* Deferred.succeed(blocked, undefined);
      yield* Deferred.await(ready);
      const answer = yield* Fiber.join(waiting);
      expect(answer.pendingRequests).toHaveLength(6);
      expect(answer.pendingRequests.map((item) => item.requestKind).filter(Boolean)).toEqual(kinds);
      expect(answer).toMatchObject({
        pendingApproval: { requestId: "approval:command", kind: "command", runId: boxRunId },
        hasPendingQuestion: true,
        connectionState: "online",
      });
      pending = [];
      const cleared = yield* a.remote.taskState!(parentScope, yield* projectedTask(a, task.taskId));
      expect(cleared).toMatchObject({
        pendingApproval: null,
        hasPendingQuestion: false,
        pendingRequests: [],
      });
      expect((yield* projectedTask(a, task.taskId)).pendingRequests).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reports loss of the link separately from the last successful run observation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, thread } = yield* setupDelegation();
      const delegation = yield* delegateToBox(a);
      const task = yield* projectedTask(a, delegation.taskId);
      const before = yield* a.remote.taskState!(parentScope, task);
      expect(before).toMatchObject({ connectionState: "online", lastKnownStatus: "running" });
      yield* Ref.set(b.descriptor, descriptorOf("elsewhere", "Elsewhere"));
      expect(yield* a.remote.runStatus(parentScope, task)).toBeNull();
      expect(yield* a.remote.taskState!(parentScope, task)).toMatchObject({
        status: null,
        connectionState: "unreachable",
        lastKnownStatus: "running",
        lastSyncedAt: before.lastSyncedAt,
        failure: { reasonCode: "TARGET_UNREACHABLE" },
      });
      yield* Ref.set(b.descriptor, box);
      yield* Ref.set(thread.status, "waiting");
      expect(yield* a.remote.taskState!(parentScope, task)).toMatchObject({
        connectionState: "online",
        lastKnownStatus: "waiting",
        status: "waiting",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "resumes a 45,000 character reply through task_status and rejects mismatched continuation pages",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const text = "a".repeat(20_000) + "b".repeat(20_000) + "c".repeat(5_000);
        let fault = "empty";
        const offsets: number[] = [];
        const { a, thread } = yield* setupDelegation({
          changePeer: changeRead((read, input) => {
            if (input.itemId) offsets.push(input.textOffset!);
            return {
              ...read,
              items:
                input.itemId && fault === "empty"
                  ? []
                  : read.items.map((item) => ({
                      ...item,
                      textLength: text.length,
                      ...(fault === "message" ? { messageId: MessageId.make("other") } : {}),
                      ...(fault === "run" ? { runId: boxLaterRunId } : {}),
                      ...(fault === "version" ? { updatedAt: "2026-01-01T00:00:00.000Z" } : {}),
                    })),
            };
          }),
        });
        const { taskId } = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, text);
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const failed = yield* taskResult(a, taskId);
        let resultId = failed!.resultId;
        const read = (cursor: number) => a.call("task_status", { taskId, resultId, cursor });
        let collected = "";
        while (collected.length < text.length) {
          if (collected.length === 20_000) {
            for (fault of ["message", "run", "version"]) {
              expect((yield* read(20_000)).isError).toBe(true);
              expect((yield* projectedTask(a, taskId)).nextCursor).toBe(20_000);
            }
            fault = "none";
          }
          const page = yield* read(collected.length);
          expect(page.isError, JSON.stringify(page.content)).toBe(false);
          const data = page.structuredContent as {
            summary: string;
            nextCursor: number | null;
            resultId: string;
          };
          if (collected.length === 20_000) expect(data.resultId).not.toBe(resultId);
          resultId = data.resultId;
          expect(data.summary.length).toBeGreaterThan(0);
          collected += data.summary;
          expect(data.nextCursor).toBe(collected.length === text.length ? null : collected.length);
        }
        expect(offsets.slice(-2)).toEqual([20_000, 40_000]);
        expect(collected).toBe(text);
        const recovered = yield* projectedTask(a, taskId);
        expect(recovered.result).toBe(text);
        expect(recovered).toMatchObject({ status: "completed", partial: false, nextCursor: null });
        expect(recovered.failure).toBeUndefined();
        expect(recovered.resultId).toBe(resultId);
        expect(recovered.completionDelivery?.state).not.toBe("acknowledged");
        expect(
          (yield* a.call("task_status", { taskId, resultId, acknowledge: true })).structuredContent,
        ).toMatchObject({ resultState: "confirmed", deliveryState: "acknowledged" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["empty", "stalled", "wrong-message", "wrong-run", "short"] as const)(
  "preserves the cursor when a remote body page is %s",
  (fault) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, thread } = yield* setupDelegation({
          changePeer: changeRead((read, input) => {
            if (input.itemId === undefined)
              return {
                ...read,
                items: read.items.map((item) => ({ ...item, textLength: 45_000 })),
              };
            return {
              ...read,
              items:
                fault === "empty"
                  ? []
                  : read.items.map((item) => ({
                      ...item,
                      textLength: 45_000,
                      ...(fault === "stalled" ? { nextTextOffset: input.textOffset } : {}),
                      ...(fault === "wrong-message"
                        ? { messageId: MessageId.make("another") }
                        : {}),
                      ...(fault === "wrong-run" ? { runId: boxLaterRunId } : {}),
                      ...(fault === "short"
                        ? { text: "tiny", textTruncated: false, nextTextOffset: null }
                        : {}),
                    })),
            };
          }),
        });
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "a".repeat(45_000));
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const failed = yield* taskResult(a, delegated.taskId);
        expect(failed).toMatchObject({
          status: "failed",
          partial: true,
          failure: { reasonCode: "RESULT_INCOMPLETE" },
          nextCursor: fault === "short" ? 20004 : 20000,
        });
        expect(failed?.result).toBe("a".repeat(20_000) + (fault === "short" ? "tiny" : ""));
        expect(failed!.remoteResultSource).toMatchObject({
          itemId: "item:reply",
          messageId: "message:item:reply",
          runId: boxRunId,
          expectedLength: 45_000,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const loseStatusResponse = Effect.fn("test.loseStatusResponse")(function* (
  laptop: Effect.Success<ReturnType<typeof makeLaptop>>,
  args: Record<string, unknown>,
) {
  const incoming = Promise.withResolvers<NodeHttp.IncomingMessage>();
  const server = NodeHttp.createServer((request) => incoming.resolve(request));
  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing HTTP test port");
  const disconnected = Promise.withResolvers<Error>();
  const client = NodeHttp.request({
    host: "127.0.0.1",
    port: address.port,
    method: "POST",
    agent: false,
  });
  client.on("error", (error) => {
    incoming.reject(error);
    disconnected.resolve(error);
  });
  client.end(JSON.stringify(args));
  const request = yield* Effect.promise(() => incoming.promise);
  const input = yield* Effect.promise(async () => {
    let body = "";
    request.setEncoding("utf8");
    for await (const chunk of request) body += chunk;
    return JSON.parse(body) as Record<string, unknown>;
  });
  const response = yield* laptop.call("task_status", input);
  expect(response.isError).toBe(false);
  expect(response.structuredContent).toMatchObject({ summary: "Recovered", nextCursor: null });
  request.socket.destroy();
  expect(yield* Effect.promise(() => disconnected.promise)).toMatchObject({ code: "ECONNRESET" });
});

it.effect.each([1, 0])(
  "keeps the wake after losing the after:%i response and refuses pre-recovery acknowledgements",
  (position) =>
    Effect.scoped(
      Effect.gen(function* () {
        let resume = false;
        const { a, thread } = yield* setupDelegation({
          changePeer: changeRead((page, input) => {
            if (input.view !== "messages" || input.afterPosition === undefined) return page;
            if (resume) return page;
            if (input.afterPosition > 0)
              return { ...page, items: [], hasMore: false, nextPosition: null };
            return { ...page, hasMore: true, nextPosition: position };
          }),
        });
        const task = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, "Earlier paragraph");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const failed = yield* taskResult(a, task.taskId);
        expect(failed).toMatchObject({
          status: "failed",
          partial: true,
          result: "Earlier paragraph",
          nextCursor: `after:${position}`,
          failure: { reasonCode: "RESULT_INCOMPLETE", partialResultAvailable: true },
        });
        expect(failed!.remoteResultSource).toMatchObject({
          threadId: task.remoteChild.threadId,
          runId: boxRunId,
          itemId: "item:reply",
        });
        const { taskId } = task;
        const original = yield* a.call("task_status", { taskId });
        const { resultId, nextCursor } = original.structuredContent as {
          resultId: string;
          nextCursor: string;
        };
        expect(resultId).toBe(failed!.resultId);
        const wake = () =>
          a.projections
            .getThreadRecords(parentThreadId, ["runs"])
            .pipe(
              Effect.map(
                ({ runs }) =>
                  runs.find((run) => run.id === parentRunId)?.delegatedCompletion?.delivery
                    ?.taskIds,
              ),
            );
        expect(yield* wake()).toEqual([taskId]);
        resume = true;
        yield* Ref.set(thread.timeline, [
          {
            id: TurnItemId.make("item:reply"),
            runId: boxRunId,
            type: "assistant_message",
            text: "Earlier paragraph",
          },
          {
            id: TurnItemId.make("item:more"),
            runId: boxRunId,
            type: "assistant_message",
            text: "Recovered",
          },
        ]);
        yield* loseStatusResponse(a, { taskId, resultId, cursor: nextCursor });
        const recovered = yield* projectedTask(a, taskId);
        expect(recovered.remoteResultSource?.itemId).toBe("item:more");
        expect(recovered.resultId).not.toBe(resultId);
        expect(recovered.completionDelivery).toEqual(failed!.completionDelivery);
        expect(yield* wake()).toEqual([taskId]);

        const stale = yield* a.call("task_status", { taskId, resultId, acknowledge: true });
        expect(stale.isError).toBe(true);
        expect(stale.structuredContent).toMatchObject({ reasonCode: "STALE_TASK_VERSION" });
        // The old command could also have passed MCP validation before recovery took the lock.
        const late = yield* a.orchestrator
          .dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("command:ack-before-recovery"),
            parentThreadId,
            taskId,
            observedByRunId: parentRunId,
            expectedResultId: resultId,
          })
          .pipe(Effect.flip);
        expect(late).toMatchObject({ reasonCode: "STALE_TASK_VERSION" });
        expect((yield* projectedTask(a, taskId)).completionDelivery).toEqual(
          failed!.completionDelivery,
        );
        expect(yield* wake()).toEqual([taskId]);

        const fresh = yield* a.call("task_status", { taskId });
        expect(fresh.structuredContent).toMatchObject({
          summary: "Recovered",
          resultId: recovered.resultId,
          nextCursor: null,
        });
        const confirmed = yield* a.call("task_status", {
          taskId,
          resultId: recovered.resultId,
          acknowledge: true,
        });
        expect(confirmed.structuredContent).toMatchObject({ deliveryState: "acknowledged" });
        expect((yield* projectedTask(a, taskId)).completionDelivery?.state).toBe("acknowledged");
        expect(yield* wake()).toBeUndefined();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["quota", "media-only"] as const)(
  "keeps the artifact manifest and structured result for a %s run",
  (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const artifact = (threadId: ThreadId): CollaborationArtifactReference => ({
          artifactId: "asset:123",
          environmentId: box.environmentId,
          sourceThreadId: threadId,
          sourceRunId: boxRunId,
          name: "report.mp4",
          mimeType: "video/mp4",
          kind: "video",
          availability: "available",
          deliveryMode: "reference",
        });
        const details = {
          class: "usage_limit" as const,
          code: "insufficient_quota",
          retryable: false,
          message: "Out of credits",
          resetAt: "2026-12-31T00:00:00.000Z",
          retryAfterMs: 60000,
        };
        const { a, thread } = yield* setupDelegation({
          changePeer: changeRead((read) => ({
            ...read,
            artifacts: [artifact(read.thread.threadId)],
            items: read.items.map((item) =>
              item.type !== "error"
                ? { ...item, artifacts: [artifact(read.thread.threadId)] }
                : { ...item, failure: details },
            ),
          })),
        });
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, scenario === "quota" ? "Progress before quota" : null);
        if (scenario === "quota") yield* Ref.set(thread.error, details.message);
        yield* Ref.set(thread.status, scenario === "quota" ? "failed" : "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const result = yield* taskResult(a, delegated.taskId);
        expect(result?.artifacts).toEqual([artifact(delegated.remoteChild.threadId)]);
        const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const item = projection.turnItems.find(
          (row) => row.type === "subagent" && row.subagentId === delegated.taskId,
        );
        expect(item).toMatchObject({ artifacts: result?.artifacts, status: result?.status });
        if (scenario === "quota") {
          expect(item).toMatchObject({ partial: true, failure: { reasonCode: "QUOTA_EXHAUSTED" } });
          expect(result).toMatchObject({
            status: "failed",
            result: "Progress before quota",
            partial: true,
            failure: {
              reasonCode: "QUOTA_EXHAUSTED",
              resetAt: details.resetAt,
              retryAfterMs: 60000,
              partialResultAvailable: true,
            },
          });
        } else expect(result).toMatchObject({ status: "completed", result: "report.mp4" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const encodeStreamEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);

it.effect.each(["complete", "short"] as const)(
  "a live linked approval wakes a peer wait before a %s answer",
  (body) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const events = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const streamReady = yield* Deferred.make<void>();
        const route = HttpRouter.add(
          "GET",
          PEER_LINK_THREAD_STREAM_ROUTE,
          Effect.gen(function* () {
            yield* Deferred.succeed(streamReady, undefined);
            return eventStreamResponse(Stream.fromQueue(events), encodeStreamEvent);
          }),
        );
        const server = yield* servePeer(
          descriptorOf(box.environmentId, box.label, {
            runScopedThreadWait: true,
            linkThreadStream: true,
          }),
          boxToolkitLayer(thread),
          route,
        );
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
        const client = yield* PeerThreadRelay.layer.pipe(
          Layer.provide(Layer.succeedContext(linking)),
          Layer.provide(FetchHttpClient.layer),
          Layer.build,
        );
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const a = yield* makeLaptop(
          database,
          offers,
          linking,
          Effect.void,
          undefined,
          Context.get(client, PeerThreadRelay.PeerThreadRelay),
        );
        yield* linkTo(a.links, server, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Deferred.await(streamReady);
        const waiting = yield* a.remote.waitForTask!(parentScope, delegated.taskId, 45_000).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        const requestId = RuntimeRequestId.make("request:change-files");
        const now = yield* DateTime.now;
        const approval = (status: "pending" | "resolved") =>
          Queue.offer(events, {
            kind: "event",
            sequence: status === "pending" ? 1 : 4,
            event: {
              id: EventId.make(`event:approval:${status}`),
              threadId: delegated.remoteChild.threadId,
              type: "runtime-request.updated",
              runId: boxRunId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId: NodeId.make("node:files"),
                kind: "file-change",
                status,
                responseCapability: {
                  type: "live",
                  providerSessionId: ProviderSessionId.make("session:box"),
                },
                createdAt: now,
                resolvedAt: status === "resolved" ? now : null,
                nativeRequestRef: null,
                providerTurnId: null,
              },
            },
          });
        yield* approval("pending");
        expect(yield* Fiber.join(waiting)).toMatchObject({
          pendingApproval: { requestId, kind: "file-change", runId: boxRunId },
          hasPendingQuestion: false,
          pendingRequests: [{ requestId, kind: "approval", requestKind: "file-change" }],
        });
        const active = yield* projectedTask(a, delegated.taskId);
        expect((yield* a.remote.taskState!(parentScope, active)).pendingApproval?.kind).toBe(
          "file-change",
        );
        const afterSequence = yield* a.threads.getThreadEventSequence(parentThreadId);
        const source = delegated.remoteChild.threadId;
        const document = {
          artifactId: "asset:from-stream",
          kind: "document",
          mimeType: "application/pdf",
          name: "proof.pdf",
          sourceThreadId: source,
          sourceRunId: boxRunId,
          environmentId: box.environmentId,
          availability: "available",
        } as const;
        yield* Queue.offer(events, {
          kind: "event",
          sequence: 2,
          event: {
            id: EventId.make("event:media"),
            type: "turn-item.updated",
            threadId: source,
            runId: boxRunId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:tool"),
              threadId: source,
              runId: boxRunId,
              type: "dynamic_tool",
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 3,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              toolName: "write_report",
              input: {},
              artifacts: [document],
            },
          },
        });
        const text = "After approval.";
        const updatedAt = DateTime.makeUnsafe(0);
        yield* Queue.offer(events, {
          kind: "event",
          sequence: 3,
          event: {
            id: EventId.make("event:body"),
            type: "turn-item.updated",
            threadId: source,
            runId: boxRunId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:reply"),
              threadId: source,
              runId: boxRunId,
              type: "assistant_message",
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 4,
              status: "completed",
              title: null,
              startedAt: updatedAt,
              completedAt: updatedAt,
              updatedAt,
              messageId: MessageId.make("message:item:reply"),
              text: body === "short" ? text + "Expected tail." : text,
              streaming: false,
            },
          },
        });
        yield* approval("resolved");
        const withdrawn = yield* a.threads
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === delegated.taskId &&
                event.payload.pendingRequests?.length === 0,
            ),
            Stream.runHead,
          );
        expect(Option.getOrThrow(withdrawn).event.payload).toMatchObject({
          result: null,
          pendingRequests: [],
        });
        yield* Ref.set(thread.reply, text);
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const settled = yield* taskResult(a, delegated.taskId);
        expect(settled).toMatchObject({ result: text, artifacts: [document] });
        if (body === "short") {
          expect(settled).toMatchObject({
            status: "failed",
            failure: { reasonCode: "RESULT_INCOMPLETE" },
            nextCursor: text.length,
            partial: true,
          });
          expect(settled!.remoteResultSource).toMatchObject({
            expectedLength: (text + "Expected tail.").length,
          });
        } else expect(settled?.status).toBe("completed");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "two concurrent launches share a receipt and conflicting reuse fails before dispatch",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, thread } = yield* setupDelegation();
        const count = yield* Ref.make(0);
        yield* Ref.set(
          thread.afterLaunch,
          Ref.update(count, (value) => value + 1),
        );
        const [first, retry] = yield* Effect.all([delegateToBox(a), delegateToBox(a)], {
          concurrency: 2,
        });
        expect(first.taskId).toBe(retry.taskId);
        const conflict = yield* a.call("delegate_task", {
          task: "A different request",
          clientRequestId: "suite-on-box",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: modelSelection.model,
          },
        });
        expect(conflict.isError).toBe(true);
        expect(conflict.content[0]).toMatchObject({
          type: "text",
          text: expect.stringContaining("IDEMPOTENCY_CONFLICT"),
        });
        expect(yield* Ref.get(count)).toBe(1);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a supplement accepted during a result refill wins the parent completion race", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, thread } = yield* setupDelegation();
      const task = yield* delegateToBox(a);
      yield* Ref.set(thread.holdRefill, true);
      yield* Ref.set(thread.reply, "a".repeat(45000));
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* Deferred.await(thread.readStarted);
      const sent = yield* a.call("t3_thread_send", {
        threadId: task.remoteChild.threadId,
        environmentId: box.environmentId,
        clientRequestId: "during-refill",
        message: "Include the new check",
      });
      expect(sent.structuredContent).toMatchObject({ taskId: task.taskId });
      yield* Ref.set(thread.laterReply, "New reply");
      yield* Deferred.succeed(thread.releaseRead, undefined);
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, task.taskId)).toMatchObject({
        remoteResultRunId: boxLaterRunId,
        status: "completed",
        result: "New reply",
      });
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a queued supplement is still part of the original task after restarting both services",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const peerDatabase = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const linking = yield* layerLinkingEnvironment(
          laptop,
          ServerSecretStore.layer,
          Layer.succeedContext(peerDatabase),
        ).pipe(Layer.build);
        const task = yield* Effect.scoped(
          Effect.gen(function* () {
            const a = yield* makeLaptop(database, offers, linking);
            yield* linkTo(a.links, b, "full-access");
            yield* seedParent(a);
            const delegated = yield* delegateToBox(a);
            const sent = yield* a.call("t3_thread_send", {
              threadId: delegated.remoteChild.threadId,
              environmentId: box.environmentId,
              mode: "queue",
              message: "Keep this requirement",
              clientRequestId: "queued-2",
            });
            expect(sent.structuredContent).toMatchObject({ taskId: delegated.taskId });
            return delegated;
          }),
        );
        yield* Ref.set(thread.status, "completed");
        yield* Ref.set(thread.reply, "First answer");
        yield* Ref.set(thread.laterReply, "Answer after restart");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* Deferred.succeed(thread.queuedStarted, "promoted");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const reconnected = yield* layerLinkingEnvironment(
          laptop,
          Layer.succeed(
            ServerSecretStore.ServerSecretStore,
            Context.get(linking, ServerSecretStore.ServerSecretStore),
          ),
          Layer.succeedContext(peerDatabase),
        ).pipe(Layer.build);
        const restored = yield* makeLaptop(database, offers, reconnected);
        yield* restored.remote.start();
        expect(yield* taskResult(restored, task.taskId)).toMatchObject({
          status: "completed",
          result: "Answer after restart",
          remoteResultRunId: boxLaterRunId,
        });
        expect(yield* Ref.get(thread.sent)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a stop owed before registration survives an offline peer and a local restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, { listLaunch: true });
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(
        laptop,
        undefined,
        Layer.succeedContext(database),
      ).pipe(Layer.build);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const operationId = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          yield* Ref.set(
            thread.afterLaunch,
            Effect.gen(function* () {
              yield* before.orchestrator.dispatch({
                type: "thread.stop",
                commandId: CommandId.make("command:launch-cancel-offline"),
                threadId: parentThreadId,
              });
              yield* Ref.set(b.descriptor, descriptorOf("asleep", "Asleep"));
            }).pipe(Effect.orDie),
          );
          const failed = yield* before.call("delegate_task", {
            task: "Cancel while offline",
            clientRequestId: "before-record",
            target: { environmentId: box.environmentId },
          });
          expect(failed.isError).toBe(true);
          expect(failed.content[0]).toMatchObject({
            type: "text",
            text: expect.stringContaining("accepted"),
          });
          const [intent] = yield* before.remote.pendingLaunches!;
          expect(intent).toMatchObject({
            state: "cancel_requested",
            remoteStopState: "unreachable",
          });
          expect(yield* Ref.get(thread.interrupted)).toBe(0);
          return intent!.operationId;
        }),
      );
      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      expect(
        yield* after.orchestrator
          .dispatch({
            type: "thread.delete",
            commandId: CommandId.make("command:before-compensation"),
            threadId: parentThreadId,
          })
          .pipe(Effect.flip),
      ).toMatchObject({ reasonCode: "TARGET_BUSY" });
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      const store = after.links.delegations!;
      expect(yield* store.withOperation(operationId, store.find(operationId))).toMatchObject({
        state: "cancel_requested",
        remoteStopState: "confirmed",
      });
      expect(yield* after.remote.pendingLaunches!).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(
        (yield* after.orchestrator.getThreadProjection(parentThreadId)).subagents,
      ).toHaveLength(0);
      yield* after.orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:after-compensation"),
        threadId: parentThreadId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
