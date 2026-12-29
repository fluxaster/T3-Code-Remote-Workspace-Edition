import {
  mergeCollaborationArtifacts,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpFailure,
  RemoteResultSource,
  type RunId,
} from "@t3tools/contracts";
import { withExecutedModelNote } from "@t3tools/provider-core/server/subagentProjection";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import {
  decodePeerRefusal,
  failureDetails,
  peerFailure,
  providerFailure,
} from "./PeerErrorMapper.ts";
import type * as PeerForwarding from "./PeerForwarding.ts";
import type { ObservedResult } from "./RemoteObservation.ts";
import type { PeerThreadRead, PeerThreadWait, PeerTimelineItem } from "./PeerProtocol.ts";
import type { TaskPatch } from "./RemoteTaskProjection.ts";

type Remote = OrchestrationV2RemoteTaskChild;
type Reader = PeerForwarding.PeerForwarding["Service"]["readThread"];
export type Answer = {
  readonly text: string | undefined;
  readonly patch: TaskPatch;
  readonly incomplete: boolean;
  readonly run?: OrchestratorMcpThreadRun | undefined;
};

type Body = Pick<
  PeerTimelineItem,
  | "sourceThreadId"
  | "itemId"
  | "messageId"
  | "runId"
  | "type"
  | "updatedAt"
  | "text"
  | "textOffset"
  | "textLength"
  | "totalTextLength"
  | "textTruncated"
  | "nextTextOffset"
>;
const lengthOf = (item: Body) => item.totalTextLength ?? item.textLength;
// Before result versioning, unfinished tasks stored their recovery source as JSON in resultId.
const decodeLegacySource = Schema.decodeUnknownEffect(Schema.fromJsonString(RemoteResultSource));
const identity = (item: Body, expectedLength: number | undefined) => ({
  threadId: item.sourceThreadId,
  itemId: item.itemId,
  messageId: item.messageId,
  runId: item.runId,
  expectedLength,
  updatedAt: item.updatedAt,
  type: item.type,
});

const readBody = Effect.fn("RemoteResult.readBody")(function* (
  read: Reader,
  scope: McpThreadInvocationScope,
  remote: Remote,
  item: Body,
  observed?: ObservedResult["reply"],
) {
  const same =
    observed !== undefined &&
    item.itemId === observed.itemId &&
    item.messageId === observed.messageId &&
    item.updatedAt === observed.updatedAt;
  let expected = same ? observed.expectedLength : lengthOf(item);
  const parts = [item.text ?? ""];
  let offset = parts[0]!.length;
  let truncated = item.textTruncated;
  let next = item.nextTextOffset;
  const incomplete = () => ({
    text: parts.join(""),
    cursor: offset,
    source: identity(item, expected),
  });
  if (
    (item.textOffset !== undefined && item.textOffset !== 0) ||
    (lengthOf(item) !== undefined && lengthOf(item) !== expected)
  ) {
    return { text: "", cursor: 0, source: identity(item, expected) };
  }
  while (truncated) {
    if (next !== offset || (expected !== undefined && offset >= expected)) return incomplete();
    const page = yield* read(scope, remote.environmentId, {
      threadId: remote.threadId,
      itemId: item.itemId,
      textOffset: offset,
      maxCharsPerItem: 20_000,
      runLimit: 1,
    }).pipe(Effect.result);
    if (page._tag === "Failure") {
      if (page.failure.retryable) return incomplete();
      return yield* page.failure;
    }
    const [part] = page.success.items;
    if (
      page.success.thread.threadId !== remote.threadId ||
      page.success.items.length !== 1 ||
      part === undefined ||
      part.itemId !== item.itemId ||
      part.sourceThreadId !== item.sourceThreadId ||
      part.messageId !== item.messageId ||
      part.runId !== item.runId ||
      part.type !== item.type ||
      part.updatedAt !== item.updatedAt ||
      (part.textOffset !== undefined && part.textOffset !== offset) ||
      !part.text
    )
      return incomplete();
    expected ??= lengthOf(part);
    const end = offset + part.text.length;
    if (
      (lengthOf(part) !== undefined && lengthOf(part) !== expected) ||
      (expected !== undefined && end > expected) ||
      (part.textTruncated && part.nextTextOffset !== end)
    )
      return incomplete();
    parts.push(part.text);
    offset = end;
    truncated = part.textTruncated;
    next = part.nextTextOffset;
  }
  if (next != null || (expected !== undefined && offset !== expected)) return incomplete();
  return { text: parts.join(""), cursor: null, source: identity(item, expected) };
});

const asFailure = (failure: PeerTimelineItem["failure"]) =>
  failure === undefined ? undefined : "class" in failure ? providerFailure(failure) : failure;

export const staleResult = () =>
  peerFailure(
    "The linked result changed. Read the task again.",
    "STALE_TASK_VERSION",
    "result",
    "accepted",
    false,
    "invalid_request",
  );

export const resumeResult = Effect.fn("RemoteResult.resumeResult")(function* (
  read: Reader,
  scope: McpThreadInvocationScope,
  task: OrchestrationV2Subagent,
) {
  const { remoteChild: remote, resultId, nextCursor, result } = task;
  if (!remote || nextCursor == null || result === null) return yield* staleResult();
  const saved =
    task.remoteResultSource ??
    (yield* decodeLegacySource(resultId).pipe(Effect.mapError(staleResult)));
  if (
    saved.threadId !== remote.threadId ||
    saved.runId !== (task.remoteResultRunId ?? remote.runId ?? null)
  )
    return yield* staleResult();
  const incomplete = () =>
    peerFailure(
      "The peer did not return the next result page.",
      "RESULT_INCOMPLETE",
      "result",
      "accepted",
      true,
    );
  if (typeof nextCursor === "string") {
    if (!/^after:\d+$/.test(nextCursor)) return yield* staleResult();
    const answer = yield* lastReply(
      read,
      scope,
      remote,
      saved.runId,
      "completed",
      {},
      undefined,
      [],
      Number(nextCursor.slice(6)),
    );
    if (!answer.text || (answer.incomplete && answer.patch.nextCursor === nextCursor))
      return yield* incomplete();
    return {
      result: answer.text,
      nextCursor: null,
      partial: false,
      failure: undefined,
      ...answer.patch,
      artifacts: mergeCollaborationArtifacts([
        ...(task.artifacts ?? []),
        ...(answer.patch.artifacts ?? []),
      ]),
    };
  }
  if (!saved.itemId || !saved.updatedAt || (nextCursor > 0 && result.length !== nextCursor))
    return yield* staleResult();
  const body = yield* readBody(read, scope, remote, {
    sourceThreadId: saved.threadId,
    itemId: saved.itemId,
    messageId: saved.messageId ?? null,
    runId: saved.runId,
    updatedAt: saved.updatedAt,
    type: saved.type === "error" ? "error" : "assistant_message",
    text: result.slice(0, nextCursor),
    textTruncated: true,
    nextTextOffset: nextCursor,
    totalTextLength: saved.expectedLength,
  });
  if (body.cursor === nextCursor) return yield* incomplete();
  return {
    result: body.text,
    remoteResultSource: body.source,
    nextCursor: body.cursor,
    partial: body.cursor !== null || task.artifacts?.some((file) => file.partial) === true,
    failure: body.cursor === null ? undefined : task.failure,
  };
});

export const lastReply = Effect.fn("RemoteResult.lastReply")(function* (
  readThread: Reader,
  scope: McpThreadInvocationScope,
  remote: Remote,
  runId: RunId | null,
  status: string,
  wait: Pick<PeerThreadWait, "failure" | "artifacts">,
  observed?: ObservedResult,
  accepted: readonly RunId[] = [],
  resumeAfter?: number,
): Effect.fn.Return<Answer, OrchestratorMcpFailure> {
  const failed = status === "failed";
  let reply: PeerTimelineItem | undefined;
  let previous: PeerTimelineItem | undefined;
  const runs = new Set(accepted);
  if (runId !== null) runs.add(runId);
  let error: PeerTimelineItem | undefined;
  let run: PeerThreadRead["recentRuns"][number] | undefined;
  let afterPosition = resumeAfter ?? 0;
  let remainingItems = 0;
  let tailProbed = false;
  let stalled: number | undefined;
  let failure = asFailure(wait.failure) ?? (failed ? observed?.failure : undefined);
  const references = [...(wait.artifacts ?? []), ...(observed?.artifacts ?? [])];

  const belongs = (item: PeerTimelineItem) =>
    item.sourceThreadId === remote.threadId && (runId === null || item.runId === runId);
  const collect = (page: PeerThreadRead) => {
    run ??= page.recentRuns.find((candidate) => candidate.runId === runId);
    if (page.thread.latestRunId === runId) failure ??= asFailure(page.failure);
    for (const artifact of page.artifacts ?? []) {
      if (
        (artifact.sourceRunId !== undefined && runs.has(artifact.sourceRunId)) ||
        (artifact.sourceRunId === undefined &&
          (runId === null || page.thread.latestRunId === runId))
      )
        references.push(artifact);
    }
    for (const item of page.items) {
      if (!belongs(item)) {
        if (
          item.sourceThreadId === remote.threadId &&
          item.runId !== null &&
          runs.has(item.runId)
        ) {
          if (failed && item.type === "assistant_message" && item.text) previous = item;
          if (item.type !== "user_message") references.push(...(item.artifacts ?? []));
        }
        continue;
      }
      if (item.type === "assistant_message" && (item.text || reply === undefined)) reply = item;
      if (item.type === "error") error = item;
      if (item.type !== "user_message") references.push(...(item.artifacts ?? []));
    }
  };

  // A forward scan is compatible with peers that reject position -1. Probe the aligned
  // last page once, then resume from the first cursor if a different run occupies it.
  while (true) {
    const page = yield* readThread(scope, remote.environmentId, {
      threadId: remote.threadId,
      view: failed ? "activity" : "messages",
      limit: 100,
      runLimit: 50,
      maxCharsPerItem: failed && remainingItems > 100 ? 1 : 20_000,
      afterPosition,
    }).pipe(Effect.result);
    if (page._tag === "Failure") {
      if (afterPosition === 0 || !page.failure.retryable) return yield* page.failure;
      stalled = afterPosition;
      break;
    }
    const read = page.success;
    if (
      read.thread.threadId !== remote.threadId ||
      (read.items.length === 0 && (read.hasMore || afterPosition > 0))
    ) {
      stalled = afterPosition;
      break;
    }
    collect(read);
    if (!read.hasMore) break;
    if (read.nextPosition === null || read.nextPosition <= afterPosition) {
      stalled = afterPosition;
      break;
    }
    if (status === "completed" && !tailProbed) {
      tailProbed = true;
      const tailPosition = Math.floor((read.thread.itemCount - 1) / 100) * 100 - 1;
      if (tailPosition > read.nextPosition) {
        const tail = yield* readThread(scope, remote.environmentId, {
          threadId: remote.threadId,
          view: "messages",
          limit: 100,
          maxCharsPerItem: 20_000,
          afterPosition: tailPosition,
        });
        if (
          tail.thread.threadId === remote.threadId &&
          !tail.hasMore &&
          tail.items.some((item) => item.type === "assistant_message" && belongs(item))
        ) {
          collect(tail);
          break;
        }
      }
    }
    afterPosition = read.nextPosition;
    remainingItems = read.thread.itemCount - afterPosition - 1;
  }

  const errorBody =
    error === undefined ? undefined : yield* readBody(readThread, scope, remote, error);
  const selected = reply?.text || !failed ? reply : (previous ?? reply);
  const body =
    selected !== undefined
      ? yield* readBody(
          readThread,
          scope,
          remote,
          selected,
          selected.runId === runId ? observed?.reply : undefined,
        )
      : observed?.reply === undefined
        ? undefined
        : {
            text: "",
            cursor: 0,
            source: { threadId: remote.threadId, runId, ...observed.reply },
          };
  failure ??= asFailure(error?.failure) ?? asFailure(run?.failure);
  if (failure === undefined && failed) {
    const reason = decodePeerRefusal(undefined, errorBody?.text ?? "The linked task failed.");
    failure = {
      ...failureDetails(reason, "PROVIDER_UNAVAILABLE"),
      stage: "provider",
      commitState: "accepted",
    };
  }
  const artifacts = mergeCollaborationArtifacts(
    [...references, ...(run?.artifacts ?? [])].filter(
      (item) => runId === null || item.sourceRunId === undefined || runs.has(item.sourceRunId),
    ),
  );
  const hasOutput = Boolean(body?.text) || artifacts.length > 0;
  const cut = body?.cursor != null ? body : errorBody?.cursor != null ? errorBody : undefined;
  const incomplete = cut !== undefined || stalled !== undefined;
  if (incomplete) {
    failure = {
      reasonCode: "RESULT_INCOMPLETE",
      stage: "result",
      commitState: "accepted",
      retryable: true,
      message: "The linked result is incomplete.",
      partialResultAvailable: hasOutput,
    };
  } else if (failure !== undefined) {
    failure = { ...failure, partialResultAvailable: hasOutput };
  }
  const text =
    body?.text ||
    (artifacts.length > 0
      ? artifacts.map((artifact) => artifact.name).join("\n")
      : errorBody?.text || failure?.message);
  return {
    text:
      incomplete || text === undefined || run === undefined || selected?.runId !== runId
        ? text
        : withExecutedModelNote(text, run.model, run.executedModel),
    run,
    incomplete,
    patch: {
      ...(artifacts.length === 0 ? {} : { artifacts }),
      ...(failure === undefined ? {} : { failure }),
      ...(incomplete ||
      (hasOutput && failure !== undefined) ||
      artifacts.some((file) => file.partial)
        ? { partial: true }
        : {}),
      remoteResultSource: (cut ?? body ?? errorBody)?.source ?? {
        threadId: remote.threadId,
        runId,
      },
      ...(cut === undefined ? {} : { nextCursor: cut.cursor }),
      ...(stalled === undefined
        ? {}
        : {
            nextCursor: `after:${stalled}`,
          }),
      ...(run?.executedModel == null ? {} : { executedModel: run.executedModel }),
    },
  };
});
