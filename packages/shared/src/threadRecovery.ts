import {
  isDeliveredProviderTurn,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadRecoveryAction,
  WORKSPACE_MISSING_ERROR_CODE,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "./model.ts";
import { unsentManualContinuationSource } from "./orchestrationV2ManualContinuation.ts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  latestRootProviderFailureItem,
} from "./orchestrationV2ThreadError.ts";

type ContinuationProjection = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "attempts" | "providerThreads" | "providerTurns" | "providerSessions"
> & {
  readonly turnItems: Parameters<typeof latestRootProviderFailureItem>[1];
};

function runProviderSession(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "providerSessions">,
  run: OrchestrationV2ThreadProjection["runs"][number],
) {
  const sessionId = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  )?.providerSessionId;
  return sessionId == null
    ? projection.providerSessions.findLast(
        (session) => session.providerInstanceId === run.providerInstanceId,
      )
    : projection.providerSessions.find((session) => session.id === sessionId);
}

export function manualResumeRunId(
  projection: ContinuationProjection,
  runtime?: {
    readonly lastErrorClass?: OrchestrationV2ProviderFailure["class"] | null | undefined;
  } | null,
): RunId | null {
  const run = latestExecutedRun(projection.runs);
  const failure = latestRootProviderFailure(run, projection.turnItems);
  if (
    !run ||
    (run.status !== "interrupted" &&
      !(
        failure?.class === "usage_limit" &&
        (runtime === undefined || runtime?.lastErrorClass === "usage_limit")
      ) &&
      failure?.code !== WORKSPACE_MISSING_ERROR_CODE)
  )
    return null;
  if (
    runProviderSession(projection, run)?.capabilities.turns.supportsNativeResume === false &&
    unsentManualContinuationSource({ manualContinuationOfRunId: run.id }, projection) === undefined
  )
    return null;
  return run.id;
}

export type RecoveryFailureKind = "startup" | "connection" | "setup" | "other";

export function classifyRecoveryFailure(
  failure: OrchestrationV2ProviderFailure,
  title = "",
): RecoveryFailureKind {
  if (failure.class === "usage_limit" || failure.code === WORKSPACE_MISSING_ERROR_CODE)
    return "other";
  const evidence = [failure.code, failure.message].join(" ");
  if (
    failure.code === "provider_sign_in_required" ||
    failure.class === "permission_error" ||
    failure.class === "validation_error" ||
    /\b(?:401|403|unauthorized|unauthenticated|forbidden|invalid (?:api key|parameter|argument)|authentication (?:failed|required)|permission denied|sign[ -]?in required|not (?:logged|signed) in|please (?:log|sign) in)\b/iu.test(
      evidence,
    )
  ) {
    return "setup";
  }
  if (failure.retryable === false || /\b(?:quota|usage limit|rate limit|429)\b/iu.test(evidence))
    return "other";
  if (
    failure.class === "transport_error" ||
    /(?:event[ _-]?stream|connection (?:was )?(?:closed|lost|reset)|disconnected|econnreset|epipe|socket hang up)/iu.test(
      evidence,
    )
  )
    return "connection";
  if (
    /failed to (?:start|open)|could not (?:start|be opened)|(?:start|launch|startup) (?:failed|failure)|ProviderAdapter(?:OpenSession|TurnStart)Error/iu.test(
      `${title} ${evidence}`,
    )
  )
    return "startup";
  return "other";
}

type ErrorItem = Extract<OrchestrationV2TurnItem, { type: "error" }>;
type Evidence =
  | ErrorItem
  | (Pick<OrchestrationV2TurnItem, "runId"> & {
      readonly type: Exclude<OrchestrationV2TurnItem["type"], "error">;
    });
export type RecoveryProjection = Omit<ContinuationProjection, "turnItems"> &
  Pick<OrchestrationV2ThreadProjection, "messages" | "runtimeRequests"> & {
    readonly turnItems: ReadonlyArray<Evidence>;
    readonly thread: Pick<
      OrchestrationV2ThreadProjection["thread"],
      "id" | "archivedAt" | "deletedAt" | "activeProviderThreadId" | "modelSelection"
    >;
  };

export function recoveryBusy(projection: Pick<RecoveryProjection, "runs" | "runtimeRequests">) {
  return (
    projection.runs.some(
      (run) =>
        run.status === "queued" ||
        run.status === "preparing" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting",
    ) || projection.runtimeRequests.some((request) => request.status === "pending")
  );
}

function deliveryEvidence(projection: RecoveryProjection, run: OrchestrationV2Run) {
  const attempts = projection.attempts.filter((candidate) => candidate.runId === run.id);
  const attempt = attempts.find((candidate) => candidate.id === run.activeAttemptId);
  const ids = new Set(attempts.map((item) => item.id));
  const turns = projection.providerTurns.filter(
    (turn) =>
      (turn.runAttemptId !== null && ids.has(turn.runAttemptId)) || turn.nodeId === run.rootNodeId,
  );
  // Output or tool use is evidence of delivery even on old or incomplete projections.
  const output =
    projection.messages.some(
      (message) => message.runId === run.id && message.role === "assistant",
    ) ||
    projection.turnItems.some(
      (item) =>
        item.runId === run.id &&
        item.type !== "user_message" &&
        item.type !== "error" &&
        item.type !== "system_notice" &&
        item.type !== "notification",
    );
  const delivered = turns.some(isDeliveredProviderTurn);
  if (delivered || output) return "delivered";
  if (
    !attempt ||
    attempt.providerThreadId !== run.providerThreadId ||
    attempt.providerInstanceId !== run.providerInstanceId ||
    attempt.status !== "failed"
  )
    return "unknown";
  if (
    turns.some((turn) => turn.promptDropped && turn.runAttemptId === attempt.id) ||
    (attempt.startedAt === null && attempt.providerTurnId === null)
  )
    return "unsent";
  return "unknown";
}

export function resolveThreadRecoveryPlan(projection: RecoveryProjection) {
  const source = latestExecutedRun(projection.runs);
  const failure = latestRootProviderFailureItem(source, projection.turnItems);
  const { thread } = projection;
  const provider = projection.providerThreads.find(
    (row) => row.id === thread.activeProviderThreadId,
  );
  const session = projection.providerSessions.find((row) => row.id === provider?.providerSessionId);
  const kind = failure ? classifyRecoveryFailure(failure.failure, failure.title ?? "") : "other";
  const current =
    source &&
    provider &&
    source.providerThreadId === provider.id &&
    source.providerInstanceId === provider.providerInstanceId &&
    (!session || session.providerInstanceId === provider.providerInstanceId) &&
    modelSelectionsEqual(thread.modelSelection, source.modelSelection);
  const blockedReason =
    !current || thread.deletedAt || thread.archivedAt
      ? "changed"
      : recoveryBusy(projection)
        ? "busy"
        : null;
  const recoverable = kind === "startup" || kind === "connection";
  const reconnectAvailable = Boolean(
    current &&
    recoverable &&
    provider?.providerSessionId &&
    provider.goal?.status !== "active" &&
    !provider.pendingBackgroundTasks?.length,
  );
  let primary: ThreadRecoveryAction | null = reconnectAvailable ? "reconnect" : null;
  if (current && recoverable && source && provider) {
    const delivery = deliveryEvidence(projection, source);
    const original = unsentManualContinuationSource(
      { manualContinuationOfRunId: source.id },
      projection,
    );
    if (
      delivery === "unsent" &&
      original &&
      (source.id === original.id || deliveryEvidence(projection, original) === "unsent") &&
      projection.messages.some(
        (message) =>
          message.id === original.userMessageId && message.role === "user" && !message.notification,
      )
    ) {
      primary = "retry";
    } else if (
      (delivery === "delivered" ||
        (delivery === "unsent" && source.recoveryAction === "continue")) &&
      original === undefined &&
      provider.nativeThreadRef?.nativeId &&
      session?.capabilities.turns.supportsNativeResume === true
    ) {
      primary = "continue";
    }
  }
  return {
    primary,
    reconnectAvailable,
    kind,
    blockedReason,
    sourceRunId: source?.id ?? null,
    sourceKey: failure ? JSON.stringify([source?.id, failure.id, failure.updatedAt]) : null,
    failure,
    provider,
    session,
  };
}

export type ThreadRecoveryPlan = ReturnType<typeof resolveThreadRecoveryPlan>;

export function recoveryTarget(plan: ThreadRecoveryPlan, action: ThreadRecoveryAction) {
  const { provider, failure, sourceRunId } = plan;
  if (!provider || !failure || !sourceRunId || plan.blockedReason !== null) return null;
  if (action === "reconnect") {
    if (!plan.reconnectAvailable) return null;
    return {
      action,
      input: {
        providerThreadId: provider.id,
        expectedProviderSessionId: provider.providerSessionId,
        expectedRunId: sourceRunId,
      },
    } as const;
  }
  if (plan.primary !== action) return null;
  return {
    action,
    input: {
      requireIdle: true,
      expectedProviderThreadId: provider.id,
      manualContinuationOfRunId: sourceRunId,
      turnRecovery: {
        action,
        failureItemId: failure.id,
        providerSessionId: provider.providerSessionId,
      },
    },
  } as const;
}
