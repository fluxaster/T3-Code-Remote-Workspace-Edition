import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { RemoteWorkspaceClient } from "@t3tools/remote-workspace/client";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import {
  makeApprovalBoundary,
  RemoteApprovalError,
  type ApprovalRpc,
} from "./remoteApprovalOutcome.ts";
import {
  makeRemoteWorkspaceRuntime,
  type RemoteApprovalHandler,
} from "./remoteWorkspaceRuntime.ts";

const config = { serverUrl: "ws://127.0.0.1:19876/ws", deviceId: "fixture", token: "test" };

it("preserves wire errors, approval reasons and callback arguments across bridge versions", async () => {
  const boundary = makeApprovalBoundary();
  const request = { rpcId: "rpc", opId: "op" };
  const report = () => {};
  const failure = { ok: false, errorCode: "APPROVAL_REJECTED", durationMs: 23, ...request };
  const precise = { ...failure, errorCode: "PERMISSION_DENIED", reasonCode: "APPROVAL_REJECTED" };
  const success = { ok: true, result: "value" };
  const bridge: ApprovalRpc = {
    async handleRpc({ rpcId }, reporter) {
      expect(reporter).toBe(report);
      if (rpcId === "success") return success;
      if (rpcId === "precise") return precise;
      if (rpcId === "rpc") return failure;
      if (rpcId === "other") throw new TypeError("transport");
      throw new RemoteApprovalError({ code: "APPROVAL_CANCELLED" });
    },
  };
  boundary.attach(bridge);
  const call = (rpcId: string) => bridge.handleRpc!({ ...request, rpcId }, report);
  expect(await call("rpc")).toEqual({ ...failure, reasonCode: failure.errorCode });
  expect(await call("precise")).toBe(precise);
  expect(await call("success")).toBe(success);
  expect(await call("cancel")).toMatchObject({
    ok: false,
    rpcId: "cancel",
    opId: "op",
    errorCode: "EXEC_CANCELLED",
    reasonCode: "APPROVAL_CANCELLED",
  });
  await expect(call("other")).rejects.toThrow("transport");
});

it("keeps the precise causes of overlapping RPCs when the bridge returns the same generic failure", async () => {
  const boundary = makeApprovalBoundary();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const bridge: ApprovalRpc = {
    async handleRpc({ rpcId }) {
      const earlier = rpcId === "earlier";
      boundary.failure(
        new RemoteApprovalError({ code: earlier ? "APPROVAL_UNAVAILABLE" : "OPERATION_CANCELLED" }),
      );
      if (earlier) {
        first.resolve();
        await second.promise;
      } else second.resolve();
      return { ok: false, rpcId, errorCode: "APPROVAL_CALLBACK_FAILED" };
    },
  };
  boundary.attach(bridge);
  const earlier = bridge.handleRpc!({ rpcId: "earlier", opId: "one" });
  await first.promise;
  const later = bridge.handleRpc!({ rpcId: "later", opId: "two" });
  expect(await earlier).toMatchObject({ rpcId: "earlier", reasonCode: "APPROVAL_UNAVAILABLE" });
  expect(await later).toMatchObject({ rpcId: "later", reasonCode: "OPERATION_CANCELLED" });
});

it.layer(NodeServices.layer)("remote workspace approval callbacks", (it) => {
  it.effect(
    "answers failed RPCs without committing writes or attributing the error to a user",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const primaryDir = yield* fs.makeTempDirectoryScoped();
        let client!: RemoteWorkspaceClient;
        let approve!: RemoteApprovalHandler;
        class LocalClient extends RemoteWorkspaceClient {
          constructor(options: typeof config & { onApprovalRequired: RemoteApprovalHandler }) {
            super(options);
            client = this;
            approve = options.onApprovalRequired;
          }
          override get isConnected() {
            return true;
          }
        }
        const runtime = makeRemoteWorkspaceRuntime(undefined, async () => ({
          RemoteWorkspaceClient: LocalClient as never,
        }));
        yield* Effect.addFinalizer(() => Effect.promise(runtime.close));
        const pool = yield* runtime.acquireScoped(config, String);
        const binding = {
          threadId: "thread",
          leaseId: "lease",
          leaseGeneration: 1,
          workspaceId: "workspace",
        };
        client.bridge.bindThreadWorkspace({
          ...binding,
          primaryDir,
          runtimeMode: "approval-required",
        });
        const request = {
          ...binding,
          workspaceDir: primaryDir,
          tool: "workspace_write_file" as const,
          args: { path: "output.txt", content: "some text" },
          signal: yield* Effect.abortSignal,
        };
        const write = (id: string) =>
          Effect.promise(() =>
            client.bridge.handleRpc({ ...request, type: "ws.rpc.req", rpcId: id, opId: id }),
          );
        yield* Effect.promise(() =>
          expect(approve(request)).rejects.toMatchObject({ code: "APPROVAL_HANDLER_UNAVAILABLE" }),
        );
        expect(yield* write("missing")).toMatchObject({
          rpcId: "missing",
          opId: "missing",
          ok: false,
          errorCode: "APPROVAL_HANDLER_UNAVAILABLE",
          reasonCode: "APPROVAL_HANDLER_UNAVAILABLE",
        });
        pool.registerApproval(binding.threadId, async () => {
          throw new TypeError("private details");
        });
        const failed = yield* write("failed");
        expect(failed).toMatchObject({
          ok: false,
          errorCode: "APPROVAL_CALLBACK_FAILED",
          reasonCode: "APPROVAL_CALLBACK_FAILED",
        });
        expect(failed.errorMessage).not.toMatch(/private details|declined|APPROVAL_REJECTED/);
        for (const [reasonCode, errorCode] of [
          ["APPROVAL_UNAVAILABLE", "APPROVAL_HANDLER_UNAVAILABLE"],
          ["APPROVAL_CANCELLED", "APPROVAL_CANCELLED"],
          ["APPROVAL_EXPIRED", "APPROVAL_EXPIRED"],
          ["APPROVAL_ROUTE_UNAVAILABLE", "PERMISSION_DENIED"],
          ["OPERATION_CANCELLED", "EXEC_CANCELLED"],
        ] as const) {
          pool.registerApproval(binding.threadId, async () => {
            throw new RemoteApprovalError({ code: reasonCode });
          });
          expect(yield* write(reasonCode)).toMatchObject({ ok: false, errorCode, reasonCode });
        }
        const pending = Promise.withResolvers<"accept">();
        pool.registerApproval(binding.threadId, () => pending.promise);
        const replaced = expect(approve(request)).rejects.toMatchObject({
          code: "OPERATION_CANCELLED",
        });
        pool.registerApproval(binding.threadId, async () => "decline");
        pending.resolve("accept");
        yield* Effect.promise(() => replaced);
        expect(yield* write("declined")).toMatchObject({
          ok: false,
          errorCode: "APPROVAL_REJECTED",
          reasonCode: "APPROVAL_REJECTED",
          errorMessage: expect.stringContaining("User declined"),
        });
        expect(yield* fs.readDirectory(primaryDir)).toEqual([]);
      }),
  );
});
