import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { resolveThreadRecoveryPlan } from "@t3tools/shared/threadRecovery";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import { makeRun, runEvent } from "../../testkit/PersistenceFixtures.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { EventSinkV2 } from "./EventSink.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { layerWithRegistry } from "../../testkit/ProviderReplayHarness.ts";
import { layerSingle } from "./ProviderAdapterRegistry.ts";
import { recoverFailedRun } from "./ThreadRecoveryService.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:recovery");
const modelSelection = { instanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread:recovery");
const sent = "Only execute this instruction once.";

it.live.each([
  { action: "retry", delivered: false, reconnectStatus: "deferred" },
  { action: "continue", delivered: true, reconnectStatus: "connected" },
  { action: "continue", delivered: true, reconnectStatus: "deferred" },
  { action: "continue", delivered: true, reconnectStatus: "superseded" },
] as const)(
  "recovers with $action after $reconnectStatus without duplicating the request",
  ({ action, delivered, reconnectStatus }) =>
    Effect.gen(function* () {
      const captured = yield* Ref.make<readonly CapturedTurn[]>([]);
      const base = makeCapturingCodexAdapter(captured, { modelSelection, response: "Done" });
      let first = true;
      let reloads = 0;
      let resumes = 0;
      let duringReload = Effect.void;
      const { confirmsConnectionOnResume: _, ...deferredThreads } =
        CodexProviderCapabilities.threads;
      const capabilities =
        reconnectStatus === "deferred"
          ? { ...CodexProviderCapabilities, threads: deferredThreads }
          : CodexProviderCapabilities;
      const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
        ...base,
        getCapabilities: () => Effect.succeed(capabilities),
        openSession: (input) =>
          base.openSession(input).pipe(
            Effect.map((runtime) => ({
              ...runtime,
              providerSession: { ...runtime.providerSession, capabilities },
              ensureThread: (target) => {
                if (!delivered && first) {
                  return Effect.fail(
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: base.driver,
                      detail: "Provider failed to start",
                    }),
                  );
                }
                return runtime.ensureThread(target);
              },
              resumeThread: (target) => {
                reloads++;
                return runtime.resumeThread(target).pipe(Effect.tap(() => duringReload));
              },
              resumeTurn: (target) => {
                resumes++;
                return runtime.startTurn(ProviderAdapter.resumeTurnInput(target));
              },
              events: runtime.events.pipe(
                Stream.map((event) => {
                  if (event.type !== "turn.terminal" || !first || !delivered) return event;
                  first = false;
                  return {
                    ...event,
                    status: "failed" as const,
                    failureItemOrdinal: 102,
                    failure: {
                      class: "unknown" as const,
                      message: "The provider event stream closed unexpectedly",
                      code: null,
                      retryable: null,
                    },
                  };
                }),
              ),
            })),
          ),
      };
      const layer = layerWithRegistry({ name: "thread-recovery" }, layerSingle(adapter));
      yield* Effect.gen(function* () {
        const service = yield* ThreadManagementService;
        yield* service.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          projectId,
          threadId,
          title: "Recovery",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const send = {
          type: "message.dispatch",
          commandId: CommandId.make("first"),
          threadId,
          messageId: MessageId.make("message:first"),
          text: sent,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        } as const;
        yield* service.dispatch(send);
        const wait = () =>
          service
            .waitForThread({ threadId, projectId, timeoutMs: 10_000 })
            .pipe(Effect.map((result) => result.run));
        expect((yield* wait())?.status).toBe("failed");
        first = false;
        const failed = yield* service.getThreadProjection(threadId);
        const plan = resolveThreadRecoveryPlan(failed);
        expect(plan).toMatchObject({
          primary: action,
          kind: delivered ? "connection" : "startup",
          blockedReason: null,
        });
        const provider = plan.provider!;
        const reconnect = {
          threadId,
          commandId: CommandId.make("reconnect"),
          expectedRunId: plan.sourceRunId,
          providerThreadId: provider.id,
          expectedProviderSessionId: provider.providerSessionId,
        };
        expect(
          yield* service.reconnectThreadSession({
            ...reconnect,
            expectedRunId: RunId.make("stale"),
          }),
        ).toEqual({ status: "superseded" });
        if (delivered) {
          const sessions = yield* ProviderSessionManagerV2;
          const sink = yield* EventSinkV2;
          const now = yield* DateTime.now;
          const siblingId = ThreadId.make("shared-session-sibling");
          yield* service.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-sibling"),
            projectId,
            threadId: siblingId,
            title: "Sibling",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const providerSessionId = provider.providerSessionId!;
          const shared = yield* sessions.open({
            threadId: siblingId,
            providerSessionId,
            modelSelection,
            runtimePolicy: {
              cwd: process.cwd(),
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          const running = makeRun(siblingId, RunId.make("sibling-run"), now, {
            status: "running",
            providerInstanceId: instanceId,
            modelSelection,
          });
          yield* sink.write({ events: [runEvent("sibling-active", "run.created", running)] });
          expect(yield* sessions.otherWorkingThreads({ threadId, providerSessionId })).toContain(
            siblingId,
          );
          if (reconnectStatus === "superseded") {
            const newer = makeRun(threadId, RunId.make("newer"), now, {
              status: "running",
              ordinal: 2,
              providerInstanceId: instanceId,
              modelSelection,
            });
            duringReload = sink
              .write({ events: [runEvent("newer-active", "run.created", newer)] })
              .pipe(Effect.asVoid, Effect.orDie);
          }
          const double = yield* Effect.all(
            [service.reconnectThreadSession(reconnect), service.reconnectThreadSession(reconnect)],
            { concurrency: 2 },
          );
          expect(double).toEqual([{ status: reconnectStatus }, { status: reconnectStatus }]);
          expect(reloads).toBe(1);
          expect(Option.getOrThrow(yield* sessions.get(providerSessionId))).toBe(shared);
          expect(yield* sessions.otherWorkingThreads({ threadId, providerSessionId })).toContain(
            siblingId,
          );
          if (reconnectStatus === "superseded") {
            const fresh = yield* service.getThreadProjection(threadId);
            expect(fresh.runs.at(-1)).toMatchObject({ id: "newer", status: "running" });
            expect(fresh.messages).toEqual(failed.messages);
            return;
          }
        } else {
          expect(yield* service.reconnectThreadSession(reconnect)).toEqual({ status: "deferred" });
        }
        const unchanged = yield* service.getThreadProjection(threadId);
        expect(unchanged.runs).toHaveLength(1);
        expect(unchanged.messages).toEqual(failed.messages);
        const recovery = {
          ...send,
          text: "",
          modelSelection,
          requireIdle: true,
          commandId: CommandId.make("recover"),
          messageId: MessageId.make("message:recover"),
          manualContinuationOfRunId: plan.sourceRunId!,
          expectedProviderThreadId: provider.id,
          turnRecovery: {
            action,
            failureItemId: plan.failure!.id,
            providerSessionId: provider.providerSessionId,
          },
        } satisfies OrchestrationV2Command;
        expect(
          (yield* Effect.result(
            service.dispatch({
              ...recovery,
              commandId: CommandId.make("wrong-action"),
              turnRecovery: { ...recovery.turnRecovery, action: delivered ? "retry" : "continue" },
            }),
          ))._tag,
        ).toBe("Failure");
        if (delivered && reconnectStatus === "deferred") {
          const scoped = {
            action,
            commandId: recovery.commandId,
            messageId: recovery.messageId,
            runId: recovery.manualContinuationOfRunId,
            thread: failed.thread,
          };
          expect(yield* recoverFailedRun(service, { ...scoped, action: "retry" })).toEqual({
            status: "superseded",
          });
          const result = yield* recoverFailedRun(service, scoped);
          expect(result.status).toBe("started");
          expect(yield* recoverFailedRun(service, scoped)).toEqual(result);
        } else {
          const attempts = yield* Effect.forEach(
            Array.from({ length: 10 }),
            () => service.dispatch(recovery),
            {
              concurrency: 10,
            },
          );
          expect(attempts.every((entry) => entry.delivery === "started")).toBe(true);
        }
        expect((yield* wait())?.status).toBe("completed");
        expect((yield* service.getThreadProjection(threadId)).runs).toHaveLength(2);
        expect(yield* service.reconnectThreadSession(reconnect)).toEqual({ status: "superseded" });
        const prompts = (yield* Ref.get(captured)).map((turn) => turn.text);
        expect(prompts.filter((text) => text.includes(sent))).toHaveLength(1);
        expect(resumes).toBe(delivered ? 1 : 0);
        if (delivered) expect(prompts.at(-1)).toBe("");
      }).pipe(Effect.provide(layer));
    }),
);
