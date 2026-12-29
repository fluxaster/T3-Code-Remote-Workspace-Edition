import { describe, expect, it } from "@effect/vitest";
import { CodexSettings, ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as CodexClient from "effect-codex-app-server/client";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import { makeRemoteCodexStdio, openCodexSession } from "./codexRemoteTransport.ts";
import type {
  RemoteApprovalHandler,
  RemoteApprovalReq,
  RemoteCodexProxyHandleLike,
} from "./remoteWorkspaceRuntime.ts";

const decodeCodexSettings = Schema.decodeEffect(CodexSettings);

function makeProxy() {
  let notify!: Parameters<RemoteCodexProxyHandleLike["onNotification"]>[0];
  let request!: Parameters<RemoteCodexProxyHandleLike["onServerRequest"]>[0];
  let terminate!: Parameters<RemoteCodexProxyHandleLike["onTerminated"]>[0];
  let handler!: RemoteApprovalHandler;
  const replies = vi.fn();
  const errors = vi.fn();
  const open = () =>
    makeRemoteCodexStdio(
      {
        threadId: "app",
        workspaceId: "workspace",
        leaseId: "lease",
        leaseGeneration: 1,
        primaryDir: "/workspace",
        request: async () => ({}),
        notify() {},
        respondServerRequest: replies,
        respondServerRequestError: errors,
        onNotification(listener) {
          notify = listener;
          return () => {};
        },
        onServerRequest(listener) {
          request = listener;
          return () => {};
        },
        onTerminated(listener) {
          terminate = listener;
          return () => {};
        },
        close: async () => {},
      },
      {
        registerApprovalHandler(listener) {
          handler = listener;
          return () => {};
        },
      },
    );
  const approve = (overrides: Partial<RemoteApprovalReq> = {}) =>
    handler({
      threadId: "app",
      leaseId: "lease",
      workspaceDir: "/workspace",
      tool: "workspace_exec",
      args: { argv: ["echo", "hello"] },
      signal: new AbortController().signal,
      ...overrides,
    });
  return {
    open,
    notify: (...args: Parameters<typeof notify>) => notify(...args),
    request: (...args: Parameters<typeof request>) => request(...args),
    terminate: (...args: Parameters<typeof terminate>) => terminate(...args),
    replies,
    errors,
    approve,
  };
}

const openTransport = Effect.fn("Test.openCodexTransport")(function* () {
  const proxy = makeProxy();
  const { stdio } = yield* proxy.open();
  const incoming = yield* Queue.unbounded<{
    id: string;
    method: string;
    params: Record<string, unknown>;
  }>();
  yield* stdio.stdin.pipe(
    Stream.runForEach((chunk) =>
      Queue.offer(incoming, JSON.parse(new TextDecoder().decode(chunk))),
    ),
    Effect.forkScoped,
  );
  return {
    ...proxy,
    read: Queue.take(incoming),
    write: (id: string, response: Record<string, unknown>) =>
      Stream.make(`${JSON.stringify({ jsonrpc: "2.0", id, ...response })}\n`).pipe(
        Stream.run(stdio.stdout()),
      ),
  };
});

describe("remote Codex approval routing", () => {
  it.effect("delivers remote decision limits through the native Codex decoder", () =>
    Effect.gen(function* () {
      const proxy = makeProxy();
      const { client, nativeTurns } = yield* openCodexSession(
        {
          open: () =>
            proxy
              .open()
              .pipe(
                Effect.flatMap(({ stdio, terminationError }) =>
                  CodexClient.make(stdio, {}, terminationError),
                ),
              ),
        },
        {
          instanceId: ProviderInstanceId.make("codex"),
          threadId: ThreadId.make("app"),
          providerSessionId: ProviderSessionId.make("test"),
          settings: yield* decodeCodexSettings({}),
          runtimePolicy: {
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/workspace",
          },
          environment: {},
        },
      );
      if (!nativeTurns) throw new Error("Missing remote turn registration");
      nativeTurns.register("root", "native");
      const observed: unknown[] = [];
      yield* client.handleServerRequest("item/commandExecution/requestApproval", (payload) => {
        observed.push(payload);
        return Effect.succeed({ decision: "accept" as const });
      });
      yield* client.handleServerRequest("item/fileChange/requestApproval", (payload) => {
        observed.push(payload);
        return Effect.succeed({ decision: "decline" as const });
      });
      expect(yield* Effect.promise(() => proxy.approve({ canAcceptForSession: false }))).toBe(
        "accept",
      );
      expect(
        yield* Effect.promise(() =>
          proxy.approve({
            tool: "workspace_write_file",
            allowedDecisions: ["decline", "acceptForSession", "accept"],
          }),
        ),
      ).toBe("decline");
      expect(observed).toMatchObject([
        { allowedDecisions: ["accept", "decline"] },
        { allowedDecisions: ["decline", "acceptForSession", "accept"] },
      ]);
      const received = yield* Deferred.make<unknown>();
      const withdrawn = yield* Deferred.make<void>();
      yield* client.handleServerRequest("item/commandExecution/requestApproval", (payload) =>
        Deferred.succeed(received, payload).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(withdrawn, undefined)),
        ),
      );
      proxy.request({
        serverRequestId: "sr_mapped",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "root",
          turnId: "native",
          itemId: "item",
          approvalId: "approval",
          requestId: 42,
          startedAtMs: 1,
          allowedDecisions: ["accept", "decline"],
        },
      });
      expect(yield* Deferred.await(received)).toMatchObject({
        allowedDecisions: ["accept", "decline"],
      });
      proxy.notify("serverRequest/resolved", { threadId: "root", requestId: 42 });
      yield* Deferred.await(withdrawn);
      expect(proxy.replies).not.toHaveBeenCalled();
      expect(proxy.errors).not.toHaveBeenCalled();
      nativeTurns.settle("root", "native");
      yield* Effect.promise(() =>
        expect(proxy.approve()).rejects.toMatchObject({ code: "APPROVAL_ROUTE_UNAVAILABLE" }),
      );
    }),
  );

  it.effect("binds a delayed child to its own registration and carries the offered choices", () =>
    Effect.gen(function* () {
      const transport = yield* openTransport();
      transport.notify("turn/started", { threadId: "root", turn: { id: "root-turn" } });
      yield* transport.read;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const result = transport.approve({
          subagentThreadId: "child",
          allowedDecisions: ["decline", "accept", "cancel"],
          canAcceptForSession: false,
        });
        vi.advanceTimersByTime(1_200);
        transport.notify("turn/started", { threadId: "child", turn: { id: "child-turn" } });
        yield* transport.read;
        const ask = yield* transport.read;
        expect(ask).toMatchObject({
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "child",
            turnId: "child-turn",
            allowedDecisions: ["decline", "accept", "cancel"],
          },
        });
        yield* transport.write(ask.id, { result: { decision: "accept" } });
        expect(yield* Effect.promise(() => result)).toBe("accept");
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }),
  );

  it.effect("expires or cancels unbound routes and releases bound requests on exit", () =>
    Effect.gen(function* () {
      const transport = yield* openTransport();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const expired = expect(
          transport.approve({ subagentThreadId: "late" }),
        ).rejects.toMatchObject({
          code: "APPROVAL_ROUTE_UNAVAILABLE",
        });
        vi.advanceTimersByTime(30_000);
        yield* Effect.promise(() => expired);
        transport.notify("turn/started", { threadId: "root", turnId: "active" });
        yield* transport.read;
        const cancelled = [
          transport.approve(),
          transport.approve({ subagentThreadId: "child" }),
        ].map((result) => expect(result).rejects.toMatchObject({ code: "OPERATION_CANCELLED" }));
        const ask = yield* transport.read;
        expect(ask.params.allowedDecisions).toEqual(["accept", "decline"]);
        transport.terminate({ code: 1, reason: "closed" });
        for (const outcome of cancelled) yield* Effect.promise(() => outcome);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }),
  );

  it.effect("withdraws a local approval on abort and never forwards a late click", () =>
    Effect.gen(function* () {
      const transport = yield* openTransport();
      transport.notify("turn/started", { threadId: "root", turnId: "turn" });
      yield* transport.read;
      const { ask, cancelled } = yield* Effect.scoped(
        Effect.gen(function* () {
          const signal = yield* Effect.abortSignal;
          const cancelled = expect(
            transport.approve({ tool: "workspace_write_file", signal }),
          ).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
          return { ask: yield* transport.read, cancelled };
        }),
      );
      yield* Effect.promise(() => cancelled);
      expect(yield* transport.read).toMatchObject({
        method: "serverRequest/resolved",
        params: { requestId: ask.id, threadId: "root" },
      });
      yield* transport.write(ask.id, { result: { decision: "accept" } });
      expect(transport.replies).not.toHaveBeenCalled();
    }),
  );

  it.effect("releases Host requests on resolution and answers only live IDs once", () =>
    Effect.gen(function* () {
      const transport = yield* openTransport();
      for (const id of ["cancelled", "live"]) {
        transport.request({
          serverRequestId: id,
          method: "item/tool/requestUserInput",
          params: { threadId: "root" },
        });
        yield* transport.read;
      }
      transport.notify("serverRequest/resolved", { threadId: "root", requestId: "cancelled" });
      expect(yield* transport.read).toMatchObject({ params: { requestId: "cancelled" } });
      yield* transport.write("cancelled", { result: { decision: "accept" } });
      yield* transport.write("cancelled", { error: { code: -32000, message: "late" } });
      yield* transport.write("live", { result: { answers: {} } });
      yield* transport.write("live", { result: { answers: {} } });
      expect(transport.replies.mock.calls).toEqual([["live", { answers: {} }]]);
      expect(transport.errors).not.toHaveBeenCalled();
    }),
  );

  it.effect("keeps a real decline distinct from callback errors and unsupported choices", () =>
    Effect.gen(function* () {
      const transport = yield* openTransport();
      transport.notify("turn/started", { threadId: "root", turnId: "turn" });
      yield* transport.read;
      for (const response of [
        { error: { code: -32603, message: "handler failed" } },
        { result: { decision: "acceptForSession" } },
      ]) {
        const failed = expect(
          transport.approve({ canAcceptForSession: false }),
        ).rejects.toMatchObject({
          code: "APPROVAL_CALLBACK_FAILED",
        });
        yield* transport.write((yield* transport.read).id, response);
        yield* Effect.promise(() => failed);
      }
      const result = transport.approve({ tool: "workspace_write_file", canAcceptForSession: true });
      const ask = yield* transport.read;
      expect(ask.params.allowedDecisions).toEqual(["accept", "acceptForSession", "decline"]);
      yield* transport.write(ask.id, { result: { decision: "decline" } });
      expect(yield* Effect.promise(() => result)).toBe("decline");
    }),
  );
});
