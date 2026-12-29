import { describe, expect, it } from "@effect/vitest";
import {
  type ChatAttachment,
  CollaborationArtifacts,
  CollaborationFailure,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderDriverKind,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  endOrphanedNativeSubagent,
  makeSubagentConversationArtifacts,
  subagentResultForRun,
} from "./subagentProjection.ts";

const decodeSubagentEffect = Schema.decodeUnknownEffect(OrchestrationV2Subagent);
const isCollaborationArtifacts = Schema.is(CollaborationArtifacts);
const isCollaborationFailure = Schema.is(CollaborationFailure);

const now = DateTime.makeUnsafe("2026-12-30T01:00:00Z");
const threadId = ThreadId.make("child");
const taskId = NodeId.make("task");
const environmentId = EnvironmentId.make("peer");
const providerInstanceId = ProviderInstanceId.make("sample");
const run: OrchestrationV2Run = {
  id: RunId.make("run-1"),
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "sample" },
  providerThreadId: null,
  userMessageId: MessageId.make("question"),
  rootNodeId: NodeId.make("root"),
  activeAttemptId: RunAttemptId.make("attempt"),
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
  delegatedTaskId: taskId,
};
const image = {
  type: "image",
  id: "chart",
  name: "chart.png",
  mimeType: "image/png",
  sizeBytes: 80,
} as const;
const clip = {
  type: "file",
  id: "clip",
  name: "clip.mp4",
  mimeType: "video/mp4",
  sizeBytes: 2304,
} as const;
const projection = { environmentId, messages: [], turnItems: [], providerTurns: [] };

function reply(ordinal: number, text: string, attachments: ReadonlyArray<ChatAttachment> = []) {
  const { message, turnItem } = makeSubagentConversationArtifacts({
    messageId: MessageId.make(`message-${ordinal}`),
    turnItemId: TurnItemId.make(`item-${ordinal}`),
    threadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role: "assistant",
    text,
    ordinal,
    now,
    attachments,
  });
  if (turnItem.type !== "assistant_message") throw new Error("Expected assistant item");
  return {
    message: { ...message, runId: run.id },
    item: { ...turnItem, runId: run.id },
  };
}

const tool = (output: unknown): Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> => ({
  id: TurnItemId.make("tool"),
  threadId,
  runId: run.id,
  nodeId: run.rootNodeId,
  nativeItemRef: null,
  providerThreadId: null,
  providerTurnId: null,
  parentItemId: null,
  ordinal: 3,
  type: "dynamic_tool",
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  toolName: "render",
  input: { attachments: [image] },
  output,
});

describe("subagent result projection", () => {
  it.effect(
    "keeps the native report on both records when background settlement carries a stop reason or null",
    () =>
      Effect.gen(function* () {
        const artifacts = subagentResultForRun(
          { ...projection, turnItems: [tool([clip])] },
          run,
        ).artifacts;
        expect(artifacts.map((file) => file.artifactId)).toEqual([clip.id]);
        const driver = ProviderDriverKind.make("sample");
        const shared = {
          threadId,
          runId: run.id,
          origin: "provider_native",
          driver,
          providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          prompt: "render",
          status: "running",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          title: null,
        } as const;
        const task = yield* decodeSubagentEffect({
          ...shared,
          id: taskId,
          parentNodeId: "root",
          createdBy: "agent",
          nativeTaskRef: null,
          model: null,
          result: "Partial report",
          artifacts,
        });
        const item: OrchestrationV2TurnItem = {
          ...tool(undefined),
          ...shared,
          type: "subagent",
          subagentId: taskId,
          result: null,
        };
        for (const result of [null, "Quota exhausted"]) {
          let allocated = 0;
          const events = yield* endOrphanedNativeSubagent({
            projection: { subagents: [task], nodes: [], turnItems: [item] },
            subagentId: taskId,
            status: result === null ? "interrupted" : "failed",
            result,
            now,
            ...(result === null
              ? {}
              : {
                  failure: {
                    reasonCode: "QUOTA_EXHAUSTED" as const,
                    stage: "execution",
                    commitState: "accepted" as const,
                    retryable: true,
                    resetAt: "2026-12-31T00:00:00Z",
                  },
                }),
            emitted: [],
            allocateEventId: () => Effect.succeed(EventId.make(`event-${++allocated}`)),
          });
          expect(events.map((event) => event.type)).toEqual([
            "subagent.updated",
            "turn-item.updated",
          ]);
          for (const event of events) {
            expect(event.payload).toMatchObject({
              result: "Partial report",
              artifacts,
              partial: true,
              failure: {
                partialResultAvailable: true,
                ...(result === null
                  ? { reasonCode: "RESULT_INCOMPLETE" }
                  : { reasonCode: "QUOTA_EXHAUSTED", resetAt: "2026-12-31T00:00:00Z" }),
              },
            });
          }
        }
      }),
  );

  it.each(["message", "turn-item", "both"])("keeps a media-only reply from %s", (source) => {
    const { message, item } = reply(1, "  ", [image, clip]);
    const result = subagentResultForRun(
      {
        ...projection,
        messages: source === "turn-item" ? [] : [message],
        turnItems: source === "message" ? [] : [item],
      },
      run,
    );
    expect(result.messageId).toBe(message.id);
    expect(result.turnItemId).toBe(source === "message" ? null : item.id);
    expect(result.text).toContain(clip.name);
    expect(result.text).not.toMatch(/without an assistant result/);
    expect(result.partial).toBe(false);
    expect(result.artifacts.map((file) => file.kind)).toEqual(["image", "video"]);
    expect(result.artifacts[0]).toMatchObject({
      artifactId: image.id,
      environmentId,
      sourceThreadId: threadId,
      sourceRunId: run.id,
      sourceMessageId: message.id,
      taskId,
      availability: "available",
      sizeBytes: image.sizeBytes,
    });
    expect(isCollaborationArtifacts(result.artifacts)).toBe(true);
  });

  it("uses tool asset indices across mixed blocks and excludes input, payloads and unrelated runs", () => {
    expect(SUBAGENT_RESULT_TURN_ITEM_TYPES).toContain("dynamic_tool");
    const item = tool({
      content: [
        { type: "text", text: "status" },
        { type: "image", data: "raw-image", mimeType: "image/png" },
        { type: "audio", data: "raw-audio", mimeType: "audio/wav" },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "raw-jpeg" } },
      ],
      structuredContent: { attachments: [clip] },
    });
    const { message } = reply(1, "wrong", [image]);
    const result = subagentResultForRun(
      {
        ...projection,
        messages: [
          { ...message, role: "user" },
          { ...message, threadId: ThreadId.make("other") },
          { ...message, runId: RunId.make("other") },
        ],
        turnItems: [item, { ...tool([image]), runId: RunId.make("other") }],
      },
      run,
    );
    expect(result.messageId).toBeNull();
    expect(result.turnItemId).toBe(item.id);
    expect(result.artifacts.map((file) => file.kind)).toEqual(["image", "audio", "image", "video"]);
    expect(
      result.artifacts.filter((file) => file.kind === "image").map((file) => file.toolOutputIndex),
    ).toEqual([0, 1]);
    expect(result.artifacts[0]?.sourceItemId).toBe(item.id);
    expect(result.text).toContain(clip.name);
    expect(JSON.stringify(result)).not.toMatch(/raw-|wrong|chart.png|without an assistant result/);
    expect(isCollaborationArtifacts(result.artifacts)).toBe(true);
  });

  it("preserves tool references with their original peer and strips unrelated output fields", () => {
    const reference = {
      artifactId: "document",
      name: "memo.pdf",
      mimeType: "application/pdf",
      kind: "document",
      environmentId: "remote-source",
      sourceThreadId: "origin",
      sourceRunId: "origin-run",
      revision: 12,
      sha256: "ff".repeat(32),
      availability: "available",
    };
    const item = tool({ artifacts: [{ ...reference, path: "/private", data: "raw" }] });
    const result = subagentResultForRun({ ...projection, turnItems: [item] }, run);
    expect(result.artifacts).toEqual([reference]);
    expect(result.turnItemId).toBe(item.id);
  });

  it("retains a complete media index across preview limits and re-projection", () => {
    const output = {
      content: [
        { type: "text", text: "notes" },
        {
          type: "audio",
          source: { type: "base64", media_type: "audio/wav", data: "private-audio" },
        },
        { type: "resource_link", name: "demo", uri: "file:///private-path/demo.mp4" },
        {
          type: "resource",
          resource: { uri: "doc://private", mimeType: "application/pdf", blob: "private-pdf" },
        },
        { type: "text", text: "notes" },
        ...Array.from({ length: 10 }, (_, index) => ({
          type: "image",
          mimeType: "image/png",
          data: `private-${index}`,
        })),
      ],
    };
    const project = (value: unknown) =>
      subagentResultForRun(
        {
          ...projection,
          turnItems: [tool(value)],
        },
        run,
      ).artifacts;
    const refs = project(output);
    expect(refs.map((ref) => ref.kind)).toEqual([
      "audio",
      "video",
      "document",
      ...Array(10).fill("image"),
    ]);
    expect(refs.map((ref) => ref.sourceBlockIndex)).toEqual([
      1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
    ]);
    expect(new Set(refs.map((ref) => ref.artifactId)).size).toBe(refs.length);
    expect(JSON.stringify(refs)).not.toContain("private");
    expect(project(compactDynamicToolOutput(output))).toEqual(refs);
  });

  it.each(["failed", "interrupted", "cancelled"] as const)(
    "keeps all partial work on %s",
    (status) => {
      const first = reply(1, "First part", [image]);
      const second = reply(2, "Second part");
      const result = subagentResultForRun(
        {
          ...projection,
          messages: [second.message, first.message],
          turnItems: [second.item, tool({ attachments: [clip] }), first.item],
        },
        { ...run, status },
      );
      expect(result.text).toBe("First part\n\nSecond part");
      expect(result.messageId).toBe(second.message.id);
      expect(result.turnItemId).toBe(second.item.id);
      expect(result.partial).toBe(true);
      expect(result.artifacts.map((file) => file.artifactId)).toEqual(["chart", "clip"]);
      expect(result.failure).toMatchObject({
        reasonCode: "RESULT_INCOMPLETE",
        commitState: "accepted",
        partialResultAvailable: true,
      });
    },
  );

  it.each([
    [null, "QUOTA_EXHAUSTED"],
    ["rate_limit_exceeded", "RATE_LIMITED"],
  ] as const)(
    "keeps recovery metadata for provider code %s apart from the report",
    (code, reasonCode) => {
      const { message } = reply(1, "Draft", [image]);
      const resetAt = "2026-12-31T01:00:00Z";
      const error: OrchestrationV2TurnItem = {
        ...tool(undefined),
        type: "error",
        failure: { class: "usage_limit", message: "Limit reached", resetAt, code, retryable: true },
        retry: { attempt: 1, maxAttempts: 3, retryDelayMs: 250 },
      };
      const result = subagentResultForRun(
        {
          ...projection,
          messages: [message],
          turnItems: [error],
        },
        { ...run, status: "failed" },
      );
      expect(result.text).toBe("Draft");
      expect(result.partial).toBe(true);
      expect(result.artifacts[0]?.artifactId).toBe(image.id);
      expect(result.failure).toMatchObject({
        reasonCode,
        resetAt,
        retryAfterMs: 250,
        retryable: true,
        partialResultAvailable: true,
        message: "Limit reached",
      });
      expect(isCollaborationFailure(result.failure)).toBe(true);
    },
  );

  it("reports the provider error when there is no output and ignores recovered errors on success", () => {
    const error: OrchestrationV2TurnItem = {
      ...tool(undefined),
      type: "error",
      failure: {
        class: "provider_error",
        code: null,
        reasonCode: "CREDENTIAL_EXPIRED",
        retryable: false,
        message: "Sign in again",
      },
    };
    const records = { ...projection, turnItems: [error] };
    const failed = subagentResultForRun(records, { ...run, status: "failed" });
    expect(failed).toMatchObject({
      text: "Sign in again",
      partial: false,
      artifacts: [],
      turnItemId: error.id,
      failure: { reasonCode: "CREDENTIAL_EXPIRED", partialResultAvailable: false },
    });
    const completed = subagentResultForRun(records, run);
    expect(completed.failure).toBeUndefined();
    expect(completed.text).toBe("Child task completed without an assistant result.");
  });

  it("uses a retained quota reset only for the child run that owns it", () => {
    const resetAt = "2026-12-31T00:00:00Z";
    const current = { ...run, status: "failed" } as const;
    const records = {
      ...projection,
      turnItems: [tool([clip])],
      thread: { id: threadId, limitRecovery: { runId: run.id, resetAt, autoResume: true } },
    };
    const quota = subagentResultForRun(records, current);
    expect(quota.failure).toMatchObject({
      reasonCode: "QUOTA_EXHAUSTED",
      resetAt,
      partialResultAvailable: true,
    });
    expect(quota.text).toContain(clip.name);
    const stale = subagentResultForRun(
      {
        ...records,
        thread: {
          id: threadId,
          limitRecovery: { runId: RunId.make("other"), resetAt, autoResume: true },
        },
      },
      current,
    );
    expect(stale.failure?.reasonCode).toBe("RESULT_INCOMPLETE");
    expect(stale.failure?.resetAt).toBeUndefined();
  });

  it("recovers a previous media-only report for a silent continuation of the same task", () => {
    const previous = reply(1, "", [image]);
    const later = {
      ...run,
      ordinal: 2,
      id: RunId.make("run-2"),
      startedAt: DateTime.makeUnsafe("2026-12-30T01:02:00Z"),
    };
    const records = { ...projection, runs: [run, later], messages: [previous.message] };
    expect(subagentResultForRun(records, later).artifacts[0]?.sourceRunId).toBe(run.id);
    expect(
      subagentResultForRun(records, { ...later, delegatedTaskId: NodeId.make("other") }).artifacts,
    ).toEqual([]);
    const own = { ...tool({ attachments: [clip] }), runId: later.id };
    expect(
      subagentResultForRun({ ...records, turnItems: [own] }, later).artifacts.map(
        (file) => file.artifactId,
      ),
    ).toEqual(["clip"]);
  });
});
