import {
  canonicalJsonDigest,
  type CollaborationArtifactReference,
  type CollaborationFailure,
  type MessageId,
  type TurnItemId,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadStreamItem,
  type OrchestratorMcpThreadRun,
  type PendingRequestSummary,
  ProviderRequestKind,
  type RunId,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import { historicalArtifacts } from "@t3tools/provider-core/server/handoffBudget";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import { providerFailure } from "./PeerErrorMapper.ts";
import type { PeerThreadRead } from "./PeerProtocol.ts";
import type { Observation } from "./RemoteDelegationState.ts";
import type { TaskPatch } from "./RemoteTaskProjection.ts";
import { isTerminal } from "./RemoteStop.ts";

const isApproval = Schema.is(ProviderRequestKind);

type Remote = OrchestrationV2RemoteTaskChild;

export const taskRequests = (
  remote: Remote,
  runs: readonly RunId[],
  summaries: readonly PendingRequestSummary[],
) =>
  summaries
    .filter(
      (request) =>
        (request.status === undefined || request.status === "pending") &&
        (request.environmentId === undefined || request.environmentId === remote.environmentId) &&
        (request.threadId === undefined || request.threadId === remote.threadId) &&
        (request.runId == null || runs.length === 0 || runs.includes(request.runId)),
    )
    .map((request) => ({
      ...request,
      environmentId: remote.environmentId,
      threadId: remote.threadId,
      runId: request.runId ?? runs[0] ?? null,
      status: "pending" as const,
    }))
    .toSorted((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));

function pendingFields(requests: readonly PendingRequestSummary[]) {
  const approval = requests.find(
    (item) => item.kind === "approval" && item.requestKind !== undefined && item.runId != null,
  );
  return {
    pendingRequests: requests,
    pendingApproval:
      approval?.requestKind === undefined || approval.runId == null
        ? null
        : { requestId: approval.requestId, kind: approval.requestKind, runId: approval.runId },
    hasPendingQuestion: requests.some((request) => request.kind !== "approval"),
  };
}

export const readPending = (read: PeerThreadRead, task: OrchestrationV2Subagent) => {
  const full = read.pendingRequests ?? read.thread.pendingRequests;
  if (full !== undefined) return full;
  const questions = read.thread.pendingQuestionRequestIds ?? [];
  return [
    ...(read.thread.pendingRequestCount > questions.length
      ? (task.pendingRequests?.filter((request) => request.kind === "approval") ?? [])
      : []),
    ...questions.map((requestId) => ({
      requestId,
      kind: "user_input" as const,
      runId: read.thread.activeRunId,
    })),
  ];
};

export function modelPatch(
  task: OrchestrationV2Subagent,
  run?: OrchestratorMcpThreadRun,
): TaskPatch {
  if (!run) return {};
  const { model, providerInstanceId } = run;
  const changed = providerInstanceId !== task.providerInstanceId || model !== task.model;
  return {
    ...(changed
      ? { model, providerInstanceId, modelSelection: { model, instanceId: providerInstanceId } }
      : {}),
    ...(run.executedModel != null && run.executedModel !== task.executedModel
      ? { executedModel: run.executedModel }
      : changed && task.executedModel !== undefined
        ? { executedModel: undefined }
        : {}),
  };
}

export function pendingPatch(
  task: OrchestrationV2Subagent,
  pending: readonly PendingRequestSummary[],
  run?: OrchestratorMcpThreadRun,
): TaskPatch | undefined {
  if (task.result !== null) return;
  const change = modelPatch(task, run);
  const same = canonicalJsonDigest(pending) === canonicalJsonDigest(task.pendingRequests ?? []);
  if (same && Object.keys(change).length === 0) return;
  return same ? change : { ...change, pendingRequests: pending };
}

export function taskState(
  task: OrchestrationV2Subagent,
  observation: Observation,
  waitTimedOut = false,
) {
  const pending = task.result === null ? (task.pendingRequests ?? []) : [];
  const stopState =
    task.remoteStopState ??
    (task.remoteChild?.stoppedThere === true ? "confirmed" : "not_requested");
  const stopOutstanding = stopState !== "confirmed" && stopState !== "not_requested";
  const activeRunIds = task.result === null || stopOutstanding ? observation.activeRunIds : [];
  const {
    connectionState,
    lastKnownStatus,
    lastSyncedAt,
    requestedModel,
    requestedProviderInstanceId,
  } = observation;
  const hasPendingChildRuns =
    activeRunIds.length > 0 &&
    (observation.acceptedRunIds.length > 1 || lastKnownStatus === "queued");
  const status =
    task.result !== null
      ? task.status
      : connectionState !== "online" || lastKnownStatus === undefined
        ? null
        : isTerminal(lastKnownStatus)
          ? hasPendingChildRuns
            ? "queued"
            : "waiting"
          : lastKnownStatus;
  const resultState = task.partial
    ? ("partial" as const)
    : stopOutstanding || (task.result === null && connectionState === "unreachable")
      ? ("unconfirmed" as const)
      : task.result !== null
        ? ("confirmed" as const)
        : ("pending" as const);
  return {
    taskId: task.id,
    status,
    connectionState,
    lastKnownStatus,
    lastSyncedAt,
    resultState,
    requestedModel,
    requestedProviderInstanceId,
    activeRunIds,
    hasPendingChildRuns,
    waitTimedOut,
    ...pendingFields(pending),
    providerInstanceId: task.providerInstanceId,
    model: task.model,
    executedModel: task.executedModel,
    remoteStopState: stopState,
    partial: task.partial,
    summary: task.result,
    artifacts: task.artifacts,
    failure: task.failure ?? observation.stopFailure ?? observation.syncFailure,
    resultId: task.resultId,
    nextCursor: task.nextCursor,
  };
}
export type RemoteTaskState = ReturnType<typeof taskState>;

// The linked snapshot and subsequent events expose the approval kind, which older MCP reads omit.
export function threadObservation(remote: Remote) {
  const requests = new Map<RuntimeRequestId, PendingRequestSummary>();
  const nodes = new Map<string, RunId | null>();
  const artifacts = new Map<RunId, Map<string, readonly CollaborationArtifactReference[]>>();
  const failures = new Map<RunId, CollaborationFailure>();
  const replies = new Map<
    RunId,
    {
      itemId: TurnItemId;
      messageId: MessageId;
      updatedAt: string;
      expectedLength: number;
    }
  >();
  const collect = (item: Parameters<typeof historicalArtifacts>[0]) => {
    if (item.threadId !== remote.threadId || item.runId === null) return;
    if ("type" in item && item.type === "error") {
      failures.set(item.runId, providerFailure(item.failure));
      return;
    }
    if (
      "role" in item
        ? item.role !== "assistant"
        : item.type !== "assistant_message" && item.type !== "dynamic_tool"
    )
      return;
    // Older thread_read replies omit total length. Use the exact same redacted text as the paged API.
    if (
      "type" in item &&
      item.type === "assistant_message" &&
      !item.streaming &&
      !item.textOmitted &&
      item.text.length > 0
    ) {
      replies.set(item.runId, {
        itemId: item.id,
        messageId: item.messageId,
        updatedAt: DateTime.formatIso(item.updatedAt),
        expectedLength: withoutWebhookUrlToken(item.text).length,
      });
    }
    const refs = historicalArtifacts(item, { environmentId: remote.environmentId });
    if (refs.length > 0) {
      const known = artifacts.get(item.runId) ?? new Map();
      known.set(item.id, refs);
      artifacts.set(item.runId, known);
    }
  };
  const record = (request: OrchestrationV2RuntimeRequest, runId?: RunId) => {
    requests.delete(request.id);
    if (request.status !== "pending" || request.responseCapability.type !== "live") return;
    if (!isApproval(request.kind) && request.kind !== "user_input") return;
    requests.set(request.id, {
      requestId: request.id,
      ...(request.kind === "user_input"
        ? { kind: "user_input" }
        : { kind: "approval", requestKind: request.kind }),
      runId: runId ?? nodes.get(request.nodeId) ?? null,
      createdAt: DateTime.formatIso(request.createdAt),
    });
  };
  const apply = (item: OrchestrationV2ThreadStreamItem) => {
    if (item.kind === "snapshot") {
      const { projection } = item;
      if (projection.thread.id !== remote.threadId) return;
      requests.clear();
      nodes.clear();
      for (const node of projection.nodes) nodes.set(node.id, node.runId);
      for (const request of projection.runtimeRequests) record(request);
      for (const message of projection.messages) collect(message);
      for (const turn of projection.turnItems) collect(turn);
      for (const row of projection.visibleTurnItems) collect(row.item);
      return [...requests.values()];
    }
    if (item.kind !== "event" || item.event.threadId !== remote.threadId) return;
    const { event } = item;
    switch (event.type) {
      case "runtime-request.updated":
        record(event.payload, event.runId);
        return [...requests.values()];
      case "node.updated":
        nodes.set(event.payload.id, event.payload.runId);
        break;
      case "turn-item.updated":
      case "message.updated":
        collect(event.payload);
        break;
    }
  };
  const result = (runId: RunId, accepted: readonly RunId[]) => ({
    artifacts: [...new Set([...accepted, runId])].flatMap((id) =>
      [...(artifacts.get(id)?.values() ?? [])].flat(),
    ),
    failure: failures.get(runId),
    reply: replies.get(runId),
  });
  return { apply, result };
}
export type ObservedResult = ReturnType<ReturnType<typeof threadObservation>["result"]>;
