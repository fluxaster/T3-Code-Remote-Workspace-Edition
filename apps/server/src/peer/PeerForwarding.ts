import {
  collaborationAttachmentFields,
  type EnvironmentId,
  getProviderAttachmentLimitError,
  isDelegatedAppThread,
  OrchestratorMcpThreadSendResult,
  ProviderInteractionMode,
  ThreadId,
  OrchestratorMcpFailure,
  type OrchestratorMcpEnvironmentLinksResult,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadWaitInput,
  RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
} from "../attachmentStore.ts";
import { assertNotLinked } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  readCaller,
  unavailable,
  validateThreadWaitTimeoutMs,
} from "../mcp/threadAccess.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { classifyRefusal, linkFailure, peerFailure } from "./PeerErrorMapper.ts";
import {
  checkPeerModes,
  nestedDelegationDenied,
  peerLimits,
  PeerThreadRead,
  PeerThreadWait,
} from "./PeerProtocol.ts";
import { scopedRequestId } from "./RemoteDelegationState.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

type Scope = McpInvocationContext.McpInvocationScope;

/**
 * Runs T3 MCP tools in a linked environment for an agent here. The tool's own
 * declaration checks the agent here first; the linked environment then holds
 * the call to the link's access, narrowed to the agent's modes, which every
 * forwarded call carries.
 */
export class PeerForwarding extends Context.Service<
  PeerForwarding,
  {
    /**
     * Runs `tool` in the linked environment `environmentId` with `params`. A
     * `t3_thread_wait` goes in pieces short enough to survive any route.
     */
    readonly call: <T extends Tool.Any>(
      scope: Scope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
    /** `t3_thread_read` there. */
    readonly readThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
    ) => Effect.Effect<PeerThreadRead, OrchestratorMcpFailure>;
    /** `t3_thread_interrupt` there. */
    readonly interruptThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadInterruptInput,
    ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
    /** `t3_thread_wait` there, bounded like a local wait. */
    readonly waitForThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadWaitInput,
      questionCursor?: string,
    ) => Effect.Effect<PeerThreadWait, OrchestratorMcpFailure>;
    /** The environments this one links to, as an agent sees them. */
    readonly links: (
      scope: Scope,
    ) => Effect.Effect<OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerForwarding") {}

/** What an agent hears when it names another machine while a managed policy turns links off. */
export const linkedEnvironmentsOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  reasonCode: "PERMISSION_ESCALATION_BLOCKED",
  stage: "link",
  commitState: "not_submitted",
  retryable: false,
  message:
    "Linked environments is turned off on this machine by its organization's policy, so no tool can act on another machine. Leave out environmentId to work here.",
});

const isRuntimeMode = Schema.is(RuntimeMode);

const isInteractionMode = Schema.is(ProviderInteractionMode);
const isSend = Schema.is(OrchestratorMcpThreadSendResult);
const isThreadId = Schema.is(ThreadId);
const decodeAttachments = Schema.decodeUnknownEffect(Schema.Struct(collaborationAttachmentFields));

const validateAttachments = Effect.fn("PeerForwarding.validateAttachments")(function* (
  params: unknown,
  toolName: string,
) {
  const { attachments, artifactRefs } = yield* decodeAttachments(params).pipe(
    Effect.mapError(() =>
      peerFailure(
        "Invalid attachment or artifact reference.",
        "MEDIA_UNSUPPORTED",
        "attachments",
        "not_submitted",
        false,
        "invalid_request",
      ),
    ),
  );
  if (attachments === undefined && artifactRefs === undefined) return {};
  const problem = getProviderAttachmentLimitError(attachments ?? []);
  if (problem !== undefined) {
    return yield* peerFailure(
      problem,
      "MEDIA_TOO_LARGE",
      "attachments",
      "not_submitted",
      false,
      "invalid_request",
    );
  }
  for (const attachment of attachments ?? []) {
    const origin = parseThreadSegmentFromAttachmentId(attachment.id);
    const reference = artifactRefs?.find((ref) => ref.artifactId === attachment.id);
    // A pending upload alone is a local handle. A peer needs its structured source.
    if (
      reference === undefined &&
      (origin === PENDING_ATTACHMENT_THREAD_SEGMENT ||
        (toolName === "t3_thread_launch" && origin === null))
    ) {
      return yield* peerFailure(
        "A linked launch needs a reference for a local attachment.",
        "ARTIFACT_NOT_FOUND",
        "attachments",
        "not_submitted",
        false,
        "invalid_request",
      );
    }
    if (
      reference !== undefined &&
      (reference.mimeType !== attachment.mimeType ||
        (reference.sizeBytes !== undefined && reference.sizeBytes !== attachment.sizeBytes))
    ) {
      return yield* peerFailure(
        "Attachment metadata does not match its artifact reference.",
        "ARTIFACT_CHANGED",
        "attachments",
        "not_submitted",
        false,
        "invalid_request",
      );
    }
  }
  return {
    ...(attachments === undefined ? {} : { attachments }),
    ...(artifactRefs === undefined ? {} : { artifactRefs }),
  };
});

/** The linked environment a call names, or nothing when it names this one. */
export const remoteTarget = (scope: Scope, environmentId: EnvironmentId | undefined) =>
  environmentId === scope.environmentId ? undefined : environmentId;

// Older peers reject beforePosition during parameter validation.
const BEFORE_POSITION_REFUSAL =
  /^Invalid parameters for tool 't3_thread_read': Unknown arguments? (?:"[^"]+", )*"beforePosition"(?:, "[^"]+")*\. Accepted arguments: /;
const refusesBeforePosition = (failure: { readonly code: string; readonly message: string }) =>
  failure.code === "invalid_request" && BEFORE_POSITION_REFUSAL.test(failure.message);

/** A newest-page read, retried as the peer always served it when the peer refuses the cursor. */
const readNewestOrRetry = Effect.fn("PeerForwarding.readNewestOrRetry")(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  newest: unknown,
  params: unknown,
) {
  return yield* read(newest).pipe(Effect.catchIf(refusesBeforePosition, () => read(params)));
});

const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const crypto = yield* Digest.Digest;
  const threads = yield* ThreadManagement.ThreadManagementService;

  /**
   * The caller's own limits and thread, which travel with every forwarded call: the peer sees only the
   * link's credential, so a caller that may not control threads here is refused here. Work a
   * link started never uses this environment's links, since the peer would see this
   * environment's session instead of that link, and its fence could not hold.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      Effect.tap((caller) => assertNotLinked(caller, "use this environment's links")),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  const store = links.delegations;

  const limitsFor = Effect.fn("PeerForwarding.limitsFor")(function* (
    scope: Scope,
    environmentId: EnvironmentId,
    caller: PeerMcpClient.PeerCallLimits,
    args: Record<string, unknown>,
  ) {
    const link = Option.getOrUndefined(
      yield* links.get(environmentId).pipe(Effect.mapError(linkFailure)),
    );
    const access =
      link === undefined ||
      link.access === "read-only" ||
      DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)
        ? undefined
        : link.access;
    const limits = peerLimits(caller, scope.runtimeModeCeiling, access, yield* DispatchModeLimit);
    yield* checkPeerModes(
      limits,
      {
        runtimeMode: isRuntimeMode(args.runtimeMode) ? args.runtimeMode : limits.runtimeMode,
        interactionMode: isInteractionMode(args.interactionMode)
          ? args.interactionMode
          : limits.interactionMode,
      },
      limits.runtimeMode === access && caller.runtimeMode !== access ? link?.label : undefined,
    );
    return limits;
  });

  // The send and the follower's terminal commit serialize on the same child. A receipt
  // that got here first must be durable before the follower can settle the earlier run.
  const trackSend = <A>(
    parent: ThreadId,
    environment: EnvironmentId,
    child: ThreadId,
    send: Effect.Effect<A, OrchestratorMcpFailure>,
  ) =>
    store === undefined
      ? send
      : store.withThread(
          parent,
          environment,
          child,
          Effect.gen(function* () {
            const taskId = yield* store.rootTask(parent, environment, child);
            if (taskId === undefined) return yield* send;
            const {
              subagents: [task],
            } = yield* threads
              .getThreadRecords(parent, ["subagents"], { subagentIds: [taskId] })
              .pipe(Effect.mapError(unavailable));
            if (!task || task.result !== null || task.ownership?.owner === "user")
              return yield* send;
            return yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const sent = yield* restore(send);
                if (!isSend(sent) || sent.delivery === "steered") return sent;
                if (sent.threadId !== child)
                  return yield* peerFailure(
                    "The linked environment returned another thread's receipt.",
                    "DELIVERY_UNCONFIRMED",
                    "send",
                    "unknown",
                    false,
                  );
                yield* store.acceptRun(task, sent);
                return { ...sent, taskId };
              }),
            );
          }),
        );

  /** Tool and contract schemas are plain data: they encode and decode without services. */
  const forward = Effect.fn("PeerForwarding.forward")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
    questionCursor?: string,
  ) {
    const { caller, limits: callerLimits } = yield* forwardingCaller(scope);
    if (
      (scope.thread?.subagent === true || (caller !== undefined && isDelegatedAppThread(caller))) &&
      (toolName === "delegate_task" || toolName === "t3_thread_launch")
    )
      return yield* nestedDelegationDenied;
    const attachments =
      toolName === "t3_thread_launch" || toolName === "t3_thread_send"
        ? yield* validateAttachments(params, toolName)
        : {};
    // Scope before encoding so an internal prefix plus a maximum-length caller key still fits.
    const scoped =
      typeof params === "object" &&
      params !== null &&
      "clientRequestId" in params &&
      typeof params.clientRequestId === "string"
        ? {
            ...params,
            clientRequestId: yield* scopedRequestId(
              crypto,
              scope.requestNamespace,
              params.clientRequestId,
            ),
          }
        : params;
    const encoded = (yield* Schema.encodeUnknownEffect(parameters as Schema.Encoder<unknown>)(
      scoped,
    ).pipe(Effect.mapError(unavailable))) as Record<string, unknown>;
    const { environmentId: _target, ...encodedArgs } = encoded;
    const args: Record<string, unknown> = { ...encodedArgs, ...attachments };
    const limits = yield* limitsFor(scope, environmentId, callerLimits, args);
    // So a message sent there names the thread that sent it, even to a client that cannot reach here.
    const sender =
      caller === undefined
        ? undefined
        : {
            environmentId: scope.environmentId,
            threadId: caller.id,
            title: caller.title,
          };
    if (toolName === "t3_thread_launch") {
      // Remote peer has no local calling thread; strip `standalone` so older peers don't reject it.
      delete args.standalone;
      if (args.delegatedFrom !== undefined) {
        if (sender === undefined) return yield* nestedDelegationDenied;
        args.delegatedFrom = sender;
      }
    }
    const request = peers.call({
      environmentId,
      tool: toolName,
      questionCursor,
      arguments: args,
      limits,
      ...(sender === undefined ? {} : { sender }),
      success: success as Schema.Decoder<A>,
      // An internal long poll needs time for the peer to deliver its own timeout result.
      ...(questionCursor !== undefined &&
      typeof args.timeoutMs === "number" &&
      args.timeoutMs >= 1000
        ? { timeoutMs: args.timeoutMs + 5_000 }
        : {}),
    });
    return yield* toolName === "t3_thread_send" && caller !== undefined && isThreadId(args.threadId)
      ? trackSend(caller.id, environmentId, args.threadId, request)
      : request;
  }, Effect.mapError(classifyRefusal));

  const readThread: PeerForwarding["Service"]["readThread"] = (scope, environmentId, input) =>
    forward<PeerThreadRead>(
      scope,
      "t3_thread_read",
      OrchestratorMcpThreadReadInput,
      PeerThreadRead,
      environmentId,
      input,
    );

  const interruptThread: PeerForwarding["Service"]["interruptThread"] = (
    scope,
    environmentId,
    input,
  ) =>
    forward<OrchestratorMcpThreadInterruptResult>(
      scope,
      "t3_thread_interrupt",
      OrchestratorMcpThreadInterruptInput,
      OrchestratorMcpThreadInterruptResult,
      environmentId,
      input,
    );

  const waitForThread: PeerForwarding["Service"]["waitForThread"] = (
    scope,
    environmentId,
    input,
    questionCursor,
  ) =>
    forward<PeerThreadWait>(
      scope,
      "t3_thread_wait",
      OrchestratorMcpThreadWaitInput,
      PeerThreadWait,
      environmentId,
      {
        ...input,
        timeoutMs: Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        ),
      },
      questionCursor,
    );

  // While a policy turns links off, agents start nothing over them. Tasks already running there
  // keep following through readThread, waitForThread and interruptThread, so they still finish.
  const requireEnabled =
    links.disabled === undefined ? Effect.void : Effect.fail(linkedEnvironmentsOff);

  // Older peers page some cursorless reads forward; ask for the newest page, as a read here gets.
  const newestPage = (toolName: string, params: unknown) => {
    if (toolName !== "t3_thread_read") return undefined;
    const input = params as OrchestratorMcpThreadReadInput;
    return input.afterPosition === undefined && input.beforePosition === undefined
      ? { ...input, beforePosition: Number.MAX_SAFE_INTEGER }
      : undefined;
  };

  const call: PeerForwarding["Service"]["call"] = (scope, tool, environmentId, params) => {
    const forwardTool = (
      args: unknown,
    ): Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure> =>
      forward(scope, tool.name, tool.parametersSchema, tool.successSchema, environmentId, args);
    const newest = newestPage(tool.name, params);
    const forwarded: Effect.Effect<
      Tool.Success<typeof tool>,
      OrchestratorMcpFailure
    > = tool.name === "t3_thread_wait"
      ? (validateThreadWaitTimeoutMs((params as OrchestratorMcpThreadWaitInput).timeoutMs).pipe(
          Effect.flatMap((timeoutMs) =>
            waitForThread(scope, environmentId, {
              ...(params as OrchestratorMcpThreadWaitInput),
              timeoutMs,
            }),
          ),
        ) as Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure>)
      : newest === undefined
        ? forwardTool(params)
        : readNewestOrRetry(forwardTool, newest, params);
    return Effect.andThen(requireEnabled, forwarded);
  };

  /**
   * The next step for an agent whose machine is not linked: without it, an
   * empty list reads as a dead end and agents go looking elsewhere.
   */
  const NOT_LISTED =
    "Not listed: not linked yet. Call t3_environment_link with a hint from the user's words.";

  const listLinks: PeerForwarding["Service"]["links"] = Effect.fn("PeerForwarding.listLinks")(
    function* (scope) {
      yield* forwardingCaller(scope);
      yield* requireEnabled;
      const listed = yield* links.list.pipe(Effect.mapError(linkFailure));
      return {
        environmentId: scope.environmentId,
        links: listed.map((link) => ({
          environmentId: link.environmentId,
          label: link.label,
          status: link.status,
          access: link.access,
          expiresAt: DateTime.formatIso(link.expiresAt),
          lastError: link.lastError,
        })),
        notListed: NOT_LISTED,
      };
    },
  );

  return PeerForwarding.of({
    call,
    readThread,
    interruptThread,
    waitForThread,
    links: listLinks,
  });
});

export const layer = Layer.effect(PeerForwarding, make);
