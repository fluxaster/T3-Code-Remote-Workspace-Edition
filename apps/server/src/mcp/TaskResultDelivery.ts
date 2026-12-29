import {
  canonicalJsonDigest,
  NodeId,
  NonNegativeInt,
  OrchestratorMcpDelegateTaskResult,
  OrchestrationV2RunStatus,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  EnvironmentId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  isTerminalTask,
  stopAllowsAcknowledgement,
  taskResultId,
} from "../orchestration-v2/TaskOwnershipPolicy.ts";
import { failure } from "./CollaborationErrorMapper.ts";
import { jsonBytes, longestFitting, textPageEnd, textPageStart } from "./ResponseBudget.ts";

// The JSON codec encodes an explicit undefined as null. Older readers accept omitted keys.
function wireResult<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const INLINE_BYTES = 8_000;

export const TaskStatusInput = Schema.Struct({
  taskId: Schema.optional(NodeId),
  view: Schema.optional(Schema.Literals(["result", "summary", "list"])),
  filter: Schema.optional(Schema.Literals(["open", "unacknowledged", "all"])),
  cursor: Schema.optional(
    Schema.Union([
      NonNegativeInt,
      Schema.String.check(Schema.isPattern(/^(?:after|body):(0|[1-9]\d*)$/)),
    ]),
  ),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  resultId: Schema.optional(TrimmedNonEmptyString),
  maxChars: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20000 }))),
  acknowledge: Schema.optional(Schema.Boolean),
});
export type TaskStatusInput = typeof TaskStatusInput.Type;

export const TaskResult = Schema.Struct({
  ...OrchestratorMcpDelegateTaskResult.fields,
  preview: Schema.optional(Schema.String),
  totalLength: Schema.optional(NonNegativeInt),
  totalBytes: Schema.optional(NonNegativeInt),
  resultField: Schema.optional(Schema.Literals(["summary", "latestTerminalSummary", "json"])),
  connectionState: Schema.optional(Schema.Literals(["online", "unreachable", "recovering"])),
  lastKnownStatus: Schema.optional(OrchestrationV2RunStatus),
  lastSyncedAt: Schema.optional(Schema.String),
  activeRunIds: Schema.optional(Schema.Array(RunId)),
  requestedProviderInstanceId: Schema.optional(ProviderInstanceId),
  requestedModel: Schema.optional(Schema.NullOr(Schema.String)),
  resultState: Schema.optional(Schema.Literals(["partial", "unconfirmed", "confirmed", "pending"])),
});
export type TaskResult = typeof TaskResult.Type;

export const TaskList = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      taskId: NodeId,
      origin: Schema.Literals(["provider_native", "app_owned"]),
      title: Schema.NullOr(Schema.String),
      status: Schema.String,
      childThreadId: Schema.NullOr(ThreadId),
      environmentId: Schema.optional(EnvironmentId),
      deliveryState: TaskResult.fields.deliveryState,
      ownership: TaskResult.fields.ownership,
      remoteStopState: TaskResult.fields.remoteStopState,
      pendingRequestCount: NonNegativeInt,
    }),
  ),
  total: NonNegativeInt,
  nextCursor: Schema.NullOr(NonNegativeInt),
});
export type TaskList = typeof TaskList.Type;

export function taskList(
  tasks: readonly OrchestrationV2Subagent[],
  input: TaskStatusInput,
): TaskList {
  const selected = tasks.filter((task) => {
    if (input.filter === "all") return true;
    const state = task.completionDelivery?.state ?? task.deliveryState;
    const unacknowledged = state === "pending" || state === "claimed";
    return input.filter === "unacknowledged"
      ? unacknowledged
      : unacknowledged || !isTerminalTask(task.status);
  });
  const cursor = typeof input.cursor === "number" ? input.cursor : 0;
  const entries = selected.slice(cursor, cursor + (input.limit ?? 20)).map((task) =>
    wireResult({
      taskId: task.id,
      origin: task.origin,
      title: task.title?.slice(0, 180) ?? null,
      status: task.status,
      childThreadId: task.remoteChild?.threadId ?? task.childThreadId,
      environmentId: task.remoteChild?.environmentId,
      deliveryState: task.completionDelivery?.state ?? task.deliveryState,
      ownership: task.ownership,
      remoteStopState: task.remoteStopState,
      pendingRequestCount: task.pendingRequests?.length ?? 0,
    }),
  );
  const count = longestFitting(
    0,
    entries.length,
    (size) => jsonBytes(entries.slice(0, size)) <= INLINE_BYTES - 100,
  );
  const next = cursor + Math.max(1, count);
  return {
    tasks: entries.slice(0, Math.max(1, count)),
    total: selected.length,
    nextCursor: next < selected.length ? next : null,
  };
}

export function resumesPeer(task: OrchestrationV2Subagent, input: TaskStatusInput) {
  if (!task.partial || task.nextCursor == null) return false;
  return typeof task.nextCursor === "string"
    ? input.cursor === task.nextCursor
    : input.cursor === `body:${task.nextCursor}` ||
        (input.cursor === task.result?.length && input.cursor === task.nextCursor);
}

export const present = Effect.fn("TaskResultDelivery.present")(function* (
  response: TaskResult,
  input: TaskStatusInput,
  task?: OrchestrationV2Subagent,
) {
  const summaryOnly = input.view === "summary";
  const full = response.summary ?? "";
  const latest = response.latestTerminalSummary ?? "";
  if (typeof input.cursor === "string")
    return yield* failure(
      "invalid_request",
      "The remote cursor does not match this result.",
      "STALE_TASK_VERSION",
    );
  const requested = input.cursor ?? 0;
  const max = summaryOnly ? Math.min(512, input.maxChars ?? 512) : (input.maxChars ?? 20000);
  const budget =
    response.deliveryState === "acknowledged" || response.deliveryState === "disposed"
      ? INLINE_BYTES
      : INLINE_BYTES - 32;
  const resultField =
    jsonBytes({ ...response, summary: null, latestTerminalSummary: null }) > INLINE_BYTES / 2 ||
    (jsonBytes(full) > INLINE_BYTES / 3 && jsonBytes(latest) > INLINE_BYTES / 3)
      ? ("json" as const)
      : jsonBytes(latest) > jsonBytes(full)
        ? ("latestTerminalSummary" as const)
        : ("summary" as const);
  const text =
    resultField === "json"
      ? encodeJson(
          wireResult({
            summary: response.summary,
            latestTerminalSummary: response.latestTerminalSummary,
            artifacts: response.artifacts,
            failure: response.failure,
            options: response.options,
            pendingRequests: response.pendingRequests,
            activeRunIds: response.activeRunIds,
          }),
        )
      : resultField === "summary"
        ? full
        : latest;
  const resultId =
    task?.remoteChild && task.result !== null
      ? taskResultId(task)
      : `result:${canonicalJsonDigest([
          response.taskId,
          response.childRunId,
          response.latestTerminalRunId,
          response.summary,
          response.latestTerminalSummary,
          response.artifacts,
          response.failure,
        ])}`;
  if (input.resultId !== undefined && input.resultId !== resultId) {
    return yield* failure(
      "invalid_request",
      "The task result changed. Read it again from cursor 0.",
      "STALE_TASK_VERSION",
    );
  }
  const acknowledge =
    input.acknowledge === true &&
    input.resultId === resultId &&
    !summaryOnly &&
    input.cursor === undefined &&
    response.nextCursor == null &&
    response.resultState !== "unconfirmed" &&
    stopAllowsAcknowledgement(response.remoteStopState);
  // A JSON envelope and the remote message have independent offsets.
  const resume =
    typeof response.nextCursor === "number" &&
    (resultField !== "summary" || response.nextCursor !== text.length)
      ? `body:${response.nextCursor}`
      : response.nextCursor;
  const inline = { ...response, resultId, nextCursor: resume };
  if (
    !summaryOnly &&
    requested === 0 &&
    full.length <= max &&
    latest.length <= max &&
    jsonBytes(inline) <= budget
  )
    return { response: wireResult(inline), acknowledge };
  if (requested > text.length)
    return yield* failure(
      "invalid_request",
      "Use a cursor within this result.",
      "RESULT_INCOMPLETE",
    );
  const start = textPageStart(text, requested);
  const base = {
    ...response,
    ...(resultField === "json"
      ? {
          artifacts: undefined,
          failure: undefined,
          options: undefined,
          pendingRequests: undefined,
          activeRunIds: undefined,
          latestTerminalSummary: null,
        }
      : {}),
    resultId,
    resultField,
    totalLength: text.length,
    totalBytes: Buffer.byteLength(text, "utf8"),
    preview: text.slice(0, textPageEnd(text, 0, 160)),
  };
  const page = (length: number): TaskResult => {
    const end = Math.min(text.length, textPageEnd(text, start, length));
    const part = text.slice(start, end);
    return {
      ...base,
      ...(resultField === "latestTerminalSummary"
        ? { latestTerminalSummary: part }
        : { summary: part }),
      nextCursor: end < text.length ? end : (resume ?? null),
    };
  };
  const length = longestFitting(
    0,
    Math.min(text.length - start, max),
    (n) => jsonBytes(page(n)) <= budget,
  );
  if (length < 0 || (length === 0 && start < text.length)) {
    return yield* failure(
      "orchestration_error",
      "Task metadata exceeds the result budget.",
      "RESULT_TOO_LARGE",
    );
  }
  return { response: wireResult(page(length)), acknowledge };
});
