import { expect, it } from "@effect/vitest";
import { EnvironmentId, NodeId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { present, type TaskResult } from "./TaskResultDelivery.ts";

const providerInstanceId = ProviderInstanceId.make("fixture");
const environmentId = EnvironmentId.make("local");
const taskId = NodeId.make("task");
const result: TaskResult = {
  taskId,
  childThreadId: ThreadId.make("child"),
  childNodeId: taskId,
  childRunId: null,
  status: "completed",
  providerInstanceId,
  model: "fixture",
  summary: "ok",
  latestTerminalSummary: null,
  hasPendingChildRuns: false,
  latestTerminalResultContextTransferId: null,
  latestTerminalStatus: "completed",
  pendingApproval: null,
  hasPendingQuestion: false,
  latestTerminalRunId: null,
  resultContextTransferId: null,
  workState: "result_available",
  waitTimedOut: false,
};
it.effect(
  "requires separate versioned confirmation and pages escaped JSON by serialized bytes",
  () =>
    Effect.gen(function* () {
      const firstRead = yield* present(result, {});
      expect(firstRead.acknowledge).toBe(false);
      const confirmation = { resultId: firstRead.response.resultId, acknowledge: true };
      expect((yield* present(result, confirmation)).acknowledge).toBe(true);
      expect((yield* present(result, { acknowledge: true })).acknowledge).toBe(false);
      expect(
        (yield* present({ ...result, resultState: "unconfirmed" }, confirmation)).acknowledge,
      ).toBe(false);
      for (const remoteStopState of [
        "requested",
        "rejected",
        "unreachable",
        "unconfirmed",
      ] as const)
        expect((yield* present({ ...result, remoteStopState }, confirmation)).acknowledge).toBe(
          false,
        );
      expect((yield* present(result, { view: "summary" })).acknowledge).toBe(false);
      expect((yield* present(result, { acknowledge: false })).acknowledge).toBe(false);
      const legacy = { ...result, resultId: JSON.stringify({ threadId: "child", runId: null }) };
      const read = yield* present(legacy, {});
      expect(read.response.resultId).not.toBe(legacy.resultId);
      for (const change of [
        { summary: "updated" },
        {
          artifacts: [
            {
              artifactId: "report",
              sourceThreadId: result.childThreadId!,
              environmentId,
              kind: "audio" as const,
              name: "report.wav",
              mimeType: "audio/wav",
              availability: "available" as const,
            },
          ],
        },
      ]) {
        const stale = yield* present(
          { ...legacy, ...change },
          {
            acknowledge: true,
            resultId: read.response.resultId,
          },
        ).pipe(Effect.flip);
        expect(stale.reasonCode).toBe("STALE_TASK_VERSION");
      }
      const text = JSON.stringify({ answer: '你好🙂\\"\n'.repeat(4000) });
      const response = { ...result, summary: text };
      const first = yield* present(response, {});
      expect(first.acknowledge).toBe(false);
      const { resultId, totalLength, totalBytes } = first.response;
      expect(totalLength).toBe(text.length);
      expect(totalBytes).toBe(Buffer.byteLength(text));
      expect(resultId).toBeDefined();
      const tail = yield* present(response, {
        resultId,
        cursor: text.length - 3,
        acknowledge: true,
      });
      expect(tail.acknowledge).toBe(false);
      expect(
        (yield* present(
          { ...response, summary: text + "!" },
          { resultId, cursor: text.length - 3 },
        ).pipe(Effect.flip)).reasonCode,
      ).toBe("STALE_TASK_VERSION");
      let collected = first.response.summary!;
      while (collected.length < text.length) {
        const page = yield* present(response, { resultId, cursor: collected.length });
        expect(page.response.summary?.isWellFormed()).toBe(true);
        expect(page.response.summary?.length).toBeGreaterThan(0);
        expect(Buffer.byteLength(JSON.stringify(page.response))).toBeLessThanOrEqual(8000);
        collected += page.response.summary;
        expect(page.acknowledge).toBe(false);
        expect(page.response.nextCursor).toBe(
          collected.length === text.length ? null : collected.length,
        );
      }
      expect(collected).toEqual(text);
    }),
);

it.effect(
  "continues a preview safely across escaped structured fields, without acknowledging the read",
  () =>
    Effect.gen(function* () {
      const metadata = Array.from({ length: 80 }, (_, index) => ({
        artifactId: `artifact:${index}`,
        sourceThreadId: result.childThreadId!,
        environmentId: environmentId,
        kind: "audio" as const,
        name: "音频.wav",
        mimeType: "audio/wav",
        sizeBytes: index + 100,
        availability: "available" as const,
      }));
      const large = { ...result, artifacts: metadata };
      const { response: summary, acknowledge } = yield* present(large, {
        view: "summary",
      });
      expect(acknowledge).toBe(false);
      expect(summary.resultField).toBe("json");
      expect(summary.nextCursor).toBe(summary.summary!.length);
      let assembled = summary.summary!;
      while (assembled.length < summary.totalLength!) {
        const read = yield* present(large, {
          cursor: assembled.length,
          resultId: summary.resultId,
        });
        expect(Buffer.byteLength(JSON.stringify(read.response))).toBeLessThanOrEqual(8000);
        assembled += read.response.summary;
        expect(read.acknowledge).toBe(false);
      }
      expect(JSON.parse(assembled)).toEqual({
        artifacts: metadata,
        summary: "ok",
        latestTerminalSummary: null,
      });
      expect(
        (yield* present(large, { resultId: summary.resultId, acknowledge: true })).acknowledge,
      ).toBe(true);
    }),
);
