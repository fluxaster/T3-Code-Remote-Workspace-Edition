import { describe, expect, it } from "@effect/vitest";
import {
  CollaborationHistory,
  EnvironmentId,
  MessageId,
  NodeId,
  OrchestrationV2ContextHandoffJson,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type OrchestrationV2TurnItem,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { historicalMessage, historyCost, renderHistory, selectHistory } from "./handoffBudget.ts";

const encodeCollaborationHistory = Schema.encodeSync(CollaborationHistory);
const decodeCollaborationHistory = Schema.decodeUnknownSync(CollaborationHistory);
const decodeContextHandoffJson = Schema.decodeUnknownSync(OrchestrationV2ContextHandoffJson);
const encodeContextHandoffJson = Schema.encodeSync(OrchestrationV2ContextHandoffJson);

const now = DateTime.makeUnsafe("2026-12-29T00:00:00Z");
const origin = { environmentId: EnvironmentId.make("source"), taskId: NodeId.make("task") };
const base = {
  threadId: ThreadId.make("thread"),
  runId: RunId.make("run"),
  providerThreadId: ProviderThreadId.make("provider-thread"),
  nodeId: NodeId.make("node"),
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;
const input = {
  ...base,
  id: TurnItemId.make("input"),
  ordinal: 1,
  type: "user_message",
  createdBy: "user",
  creationSource: "web",
  messageId: MessageId.make("msg-1"),
  inputIntent: "turn_start",
  text: "/compact",
  attachments: [
    { type: "file", id: "input-1", name: "notes.pdf", mimeType: "application/pdf", sizeBytes: 123 },
  ],
} as const satisfies OrchestrationV2TurnItem;
const reply = {
  ...base,
  id: TurnItemId.make("reply"),
  ordinal: 2,
  type: "assistant_message",
  streaming: false,
  messageId: MessageId.make("msg-2"),
  text: "large body".repeat(1000),
  attachments: [
    { type: "file", id: "output-1", name: "clip.mp4", mimeType: "video/mp4", sizeBytes: 567 },
  ],
} as const satisfies OrchestrationV2TurnItem;
const tool = {
  ...base,
  id: TurnItemId.make("render"),
  ordinal: 3,
  type: "dynamic_tool",
  toolName: "render",
  input: { text: "private-input" },
  output: { content: [{ type: "image", mimeType: "image/png", data: "binary-payload" }] },
} as const satisfies OrchestrationV2TurnItem;

describe("portable media history", () => {
  it("preserves origin and attachment identity without replaying file bodies or tool arguments", () => {
    const messages = [input, reply, tool].map((item) => historicalMessage(item, origin)!);
    expect(messages[0]?.compactionCommand).toBe(false);
    expect(historicalMessage({ ...input, attachments: [] })?.compactionCommand).toBe(true);
    expect(messages[0]?.artifacts?.[0]).toMatchObject({
      artifactId: "input-1",
      kind: "document",
      environmentId: origin.environmentId,
      sourceThreadId: input.threadId,
      sourceItemId: input.id,
      sourceMessageId: input.messageId,
      sourceRunId: input.runId,
      taskId: origin.taskId,
    });
    const selection = selectHistory({ messages, coverage: "runs 1-3", budget: 1500 });
    expect(selection.omittedItemIds).toContain(reply.id);
    expect(selection.artifacts.map((file) => file.kind)).toEqual(["document", "video", "image"]);
    expect(historyCost(selection.messages, selection.context)).toBeLessThanOrEqual(1500);
    expect(JSON.stringify(selection)).not.toMatch(/private-input|binary-payload|large body/);
    expect(renderHistory(selection.messages, selection.context)).not.toContain("notes.pdf");
  });

  it("carries a complete manifest through two tight budgets and a handoff wire round trip", () => {
    const messages = [input, reply, tool].map((item) => historicalMessage(item, origin)!);
    const coverage = "runs 1-3";
    const selection = selectHistory({ messages, coverage, budget: 0 });
    expect(selection.messages).toHaveLength(0);
    expect(selection.artifacts).toHaveLength(3);
    const history = encodeCollaborationHistory(selection);
    const wire = {
      id: "handoff",
      threadId: "thread",
      targetRunId: "target",
      fromProviderThreadIds: ["provider-thread"],
      toProviderThreadId: "another-provider",
      coveredRunOrdinals: { from: 1, to: 3 },
      strategy: "full_thread_summary",
      status: "ready",
      summaryMessageId: null,
      summaryText: "",
      history,
      createdByProviderInstanceId: null,
      createdAt: DateTime.formatIso(now),
      updatedAt: DateTime.formatIso(now),
    };
    const restored = decodeContextHandoffJson(wire);
    expect(encodeContextHandoffJson(restored)).toEqual(wire);
    const second = selectHistory({ ...restored.history!, budget: 512 });
    expect(second.artifacts).toEqual(selection.artifacts);
    expect(second.omittedItems).toBe(3);
    expect(second.artifacts[1]).toMatchObject({ sourceItemId: reply.id, sourceRunId: reply.runId });
  });

  it("deduplicates previous references but keeps the same ID from another source or revision", () => {
    const current = historicalMessage(reply, origin)!;
    const reference = current.artifacts![0]!;
    const previous = [
      reference,
      { ...reference, environmentId: EnvironmentId.make("remote") },
      { ...reference, sourceThreadId: ThreadId.make("other") },
      { ...reference, sourceRunId: RunId.make("other-run") },
      { ...reference, revision: 2 },
    ];
    const selected = selectHistory({
      messages: [current],
      artifacts: previous,
      coverage: "run",
      budget: 1200,
    });
    expect(selected.artifacts).toEqual(previous);
  });

  it("accepts retained history from before artifact references", () => {
    const local = [input, reply].map(historicalMessage);
    expect(local[1]?.artifacts?.[0]?.environmentId).toBe(PRIMARY_LOCAL_ENVIRONMENT_ID);
    const legacy = {
      messages: [
        {
          role: "assistant",
          text: "reply",
          threadId: "thread",
          runId: null,
          itemId: "item",
          providerThreadId: null,
          status: "completed",
          kind: "assistant_message",
        },
      ],
      coverage: "imported",
      omittedItems: 0,
    };
    const decoded = decodeCollaborationHistory(legacy);
    expect(decoded).toEqual(legacy);
    const selected = selectHistory({ ...decoded, budget: 1500 });
    expect(selected.messages).toEqual(legacy.messages);
    expect(selected.artifacts).toEqual([]);
  });
});
