import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  CollaborationArtifactReference,
  OrchestrationV2Command,
  OrchestrationV2SubagentJson,
  OrchestrationV2TurnItemJson,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpTaskStatusResult,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadTimelineItem,
  OrchestratorMcpThreadTransferInput,
  RemoteStopState,
} from "./index.ts";

const decodeArtifactRef = Schema.decodeUnknownSync(CollaborationArtifactReference);
const decodeSubagentJson = Schema.decodeUnknownSync(OrchestrationV2SubagentJson);
const decodeTurnItemJson = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
const decodeCommand = Schema.decodeUnknownSync(OrchestrationV2Command);

const artifact = {
  artifactId: "clip-1",
  environmentId: "peer",
  sourceThreadId: "child",
  sourceRunId: "run",
  sourceItemId: "item",
  taskId: "task",
  name: "clip.mp4",
  mimeType: "video/mp4",
  kind: "video",
  sizeBytes: 4096,
  sha256: "ab".repeat(32),
  revision: "v2",
  availability: "available",
  deliveryMode: "reference",
  partial: false,
};

const legacyResult = {
  taskId: "task",
  childThreadId: "child",
  childRunId: "run",
  childNodeId: "node",
  status: "failed",
  workState: "result_available",
  hasPendingChildRuns: false,
  latestTerminalRunId: "run",
  latestTerminalStatus: "failed",
  latestTerminalSummary: null,
  latestTerminalResultContextTransferId: null,
  providerInstanceId: "sample",
  model: null,
  summary: null,
  resultContextTransferId: null,
  hasPendingQuestion: false,
  pendingApproval: null,
  waitTimedOut: false,
};

describe("orchestrator MCP collaboration", () => {
  it("retains legacy calls and accepts uploads together with cross-environment references", () => {
    const media = {
      attachments: [
        { type: "image", id: "img", name: "chart.png", mimeType: "image/png", sizeBytes: 100 },
        { type: "file", id: "doc", name: "memo.pdf", mimeType: "application/pdf", sizeBytes: 200 },
      ],
      artifactRefs: [artifact],
    };
    const delegate = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
    const send = Schema.decodeUnknownSync(OrchestratorMcpThreadSendInput);
    const task = { task: "Review" };
    const message = { threadId: "other-thread", message: "Review" };
    expect(delegate(task)).toEqual(task);
    expect(send(message)).toEqual(message);
    expect(delegate({ ...task, ...media })).toEqual({ ...task, ...media });
    expect(send({ ...message, ...media })).toEqual({ ...message, ...media });
    const command = Schema.decodeUnknownSync(OrchestrationV2Command);
    const common = { createdBy: "agent", creationSource: "mcp", commandId: "cmd", ...media };
    expect(
      command({
        ...common,
        type: "message.dispatch",
        messageId: "message",
        threadId: "other-thread",
        text: message.message,
        dispatchMode: { type: "start_immediately" },
      }),
    ).toMatchObject(media);
    expect(
      command({
        ...common,
        type: "delegated_task.request",
        parentThreadId: "thread",
        parentRunId: "run",
        parentNodeId: "node",
        task: task.task,
        runtimeMode: "auto",
        interactionMode: "plan",
        modelSelection: { instanceId: "sample", model: "model" },
      }),
    ).toMatchObject(media);
    expect(() =>
      delegate({ ...task, artifactRefs: [{ ...artifact, sha256: "invalid" }] }),
    ).toThrow();
    expect(() =>
      send({ ...message, artifactRefs: [{ ...artifact, sourceThreadId: "" }] }),
    ).toThrow();
    expect(
      decodeArtifactRef({
        ...artifact,
        data: "inline-bytes",
        path: "/private/file",
        token: "opaque",
      }),
    ).toEqual(artifact);
  });

  it("round-trips a partially delivered result, approval and question on both task endpoints", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcpTaskStatusResult);
    const encode = Schema.encodeSync(OrchestratorMcpDelegateTaskResult);
    expect(encode(decode(legacyResult))).toEqual(legacyResult);
    for (const remoteStopState of RemoteStopState.literals) {
      const payload = {
        ...legacyResult,
        childThreadId: null,
        remoteChild: { threadId: "child", environmentId: "peer", label: "linked" },
        artifacts: [artifact],
        partial: true,
        failure: {
          reasonCode: "QUOTA_EXHAUSTED",
          stage: "execution",
          commitState: "accepted",
          retryable: true,
          retryAfterMs: 1000,
          resetAt: "2026-12-30T00:00:00Z",
          partialResultAvailable: true,
        },
        remoteStopState,
        pendingRequests: [
          {
            kind: "approval",
            requestId: "a",
            requestKind: "command",
            runId: "run",
            status: "pending",
          },
          { kind: "question", requestId: "b", environmentId: "peer", threadId: "child" },
        ],
        ownership: { owner: "user", generation: 2 },
        deliveryState: "unconfirmed",
        resultId: "result",
        nextCursor: "page-2",
      };
      expect(encode(decode(payload))).toEqual(payload);
    }
    expect(() =>
      decode({ ...legacyResult, ownership: { owner: "user", generation: -1 } }),
    ).toThrow();
    expect(() => decode({ ...legacyResult, remoteStopState: "finished" })).toThrow();
  });

  it("keeps the old local sender ID and a routable sender alongside attachment metadata", () => {
    const item = {
      position: 0,
      visibility: "inherited",
      sourceThreadId: "child",
      itemId: "item",
      runId: "run",
      messageId: "msg",
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: "origin",
      type: "user_message",
      status: "completed",
      title: null,
      text: null,
      textTruncated: false,
      updatedAt: "2026-12-30T00:00:00Z",
    };
    const decode = Schema.decodeUnknownSync(OrchestratorMcpThreadTimelineItem);
    expect(decode(item)).toEqual(item);
    const linked = {
      ...item,
      sender: { environmentId: "peer", threadId: "origin", title: "Source" },
      artifacts: [artifact],
    };
    expect(decode(linked)).toEqual(linked);
  });

  it("retains task state on a persisted subagent and its compacted timeline item", () => {
    const state = {
      artifacts: [artifact],
      partial: true,
      remoteStopState: "unreachable",
      ownership: { owner: "user", generation: 3 },
      deliveryState: "claimed",
      pendingRequests: [{ kind: "question", requestId: "q", summary: "Choose a format" }],
      failure: {
        reasonCode: "STOP_UNCONFIRMED",
        stage: "stop",
        commitState: "unknown",
        retryable: true,
      },
    };
    const common = {
      ...state,
      origin: "app_owned",
      threadId: "p",
      runId: "r",
      childThreadId: "child",
      prompt: "",
      result: "",
      status: "interrupted",
      driver: "sample",
      providerInstanceId: "sample",
      providerThreadId: null,
      startedAt: null,
      completedAt: null,
      updatedAt: "2026-12-30T00:00:00.000Z",
      title: null,
      resultOmitted: true,
    };
    expect(
      decodeSubagentJson({
        ...common,
        id: "task",
        parentNodeId: "root",
        createdBy: "agent",
        model: null,
        nativeTaskRef: null,
      }),
    ).toMatchObject(state);
    expect(
      decodeTurnItemJson({
        ...common,
        id: "item",
        subagentId: "task",
        type: "subagent",
        nodeId: "node",
        ordinal: 3,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
      }),
    ).toMatchObject(state);
  });

  it.each(["fork", "merge_back"])("keeps the optional %s idempotency key on retry", (action) => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcpThreadTransferInput);
    const input = { action, sourcePoint: { type: "run", runId: "r" }, targetThreadId: "t" };
    expect(decode(input)).toEqual(input);
    const keyed = { ...input, clientRequestId: "transfer-1" };
    expect(decode(keyed)).toEqual(keyed);
    expect(
      decodeCommand({
        ...keyed,
        type: `thread.${action}`,
        sourceThreadId: "source",
        commandId: "command",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    ).toMatchObject({ clientRequestId: keyed.clientRequestId });
    expect(() => decode({ ...input, clientRequestId: " " })).toThrow();
    expect(() => decode({ ...input, clientRequestId: "\ud800" })).toThrow();
  });

  it("advertises uses and field shapes without refusal or polling instructions", () => {
    for (const schema of [OrchestratorMcpDelegateTaskInput, OrchestratorMcpThreadSendInput]) {
      const json = JSON.stringify(Schema.toJsonSchemaDocument(schema));
      expect(json).toContain("artifactRefs");
      expect(json).toContain("attachments");
      expect(json).not.toMatch(/above yours|rejected|never |do not |don't |no subagents|poll it/i);
      expect(json).not.toContain("accessibleText");
    }
  });
});
