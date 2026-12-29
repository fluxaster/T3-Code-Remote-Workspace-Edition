// oxlint-disable effecttsgo/node-builtin-import -- These integration fixtures create executable CLI scripts and inspect their files synchronously.
import { isRemoteExecution } from "../../remote/remoteExecutionPolicy.ts";
import {
  makeRemoteWorkspaceRuntime,
  makeScopedRemoteWorkspaceRuntime,
  probeRemoteEngineHost,
  type RemoteApprovalHandler,
  type RemoteApprovalReq,
} from "../../remote/remoteWorkspaceRuntime.ts";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { AntigravitySettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { resolveRemoteWorkspaceConfig } from "../../remote/remoteWorkspaceConfig.ts";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import { TestClock } from "effect/testing";

import {
  computeWorkspaceOperationTargetKey,
  extractWorkspacePermissionBinding,
  makeRemoteAgyChildProcessSpawner,
} from "./RemoteAgyProcess.ts";
import {
  loadRemoteHostRuntime,
  resolveRemoteWorkspaceMcpBridgePath,
} from "./remoteWorkspaceTestHost.ts";

const decodeAgySettings = Schema.decodeUnknownSync(AntigravitySettings);

const loadRemoteWorkspaceDist = loadRemoteHostRuntime;

describe("RemoteAgyProcess (Native T3 Antigravity via Remote Workspace Host)", () => {
  it.effect("binds allow_always to the acknowledged session and exact operation across turns", () =>
    Effect.gen(function* () {
      let approve!: RemoteApprovalHandler;
      let stdout!: (line: string) => void;
      let threadId!: string;
      let generation = 1;
      class LocalClient {
        readonly isConnected = true;
        constructor(options: { onApprovalRequired: RemoteApprovalHandler }) {
          approve = options.onApprovalRequired;
        }
        async openAgyProxy(input: { threadId: string }) {
          threadId = input.threadId;
          return {
            leaseId: "lease",
            get leaseGeneration() {
              return generation;
            },
            writeLine() {},
            endStdin() {},
            onStdoutLine(listener: typeof stdout) {
              stdout = listener;
              return () => {};
            },
            onStderrLine: () => () => {},
            onTerminated: () => () => {},
            close: async () => {},
          };
        }
        async disconnect() {}
      }
      const runtime = makeRemoteWorkspaceRuntime(undefined, async () => ({
        RemoteWorkspaceClient: LocalClient as never,
      }));
      yield* Effect.addFinalizer(() => Effect.promise(runtime.close));
      const spawn = makeRemoteAgyChildProcessSpawner({
        settings: decodeAgySettings({
          enabled: true,
          remoteWorkspaceUrl: "ws://127.0.0.1:19876/ws",
          remoteDeviceId: "fixture",
          remotePairingToken: "test",
          remoteSyncLocalSkills: false,
        }),
        remoteWorkspace: runtime,
        cwd: ".",
      });
      const handle = yield* spawn.spawn(ChildProcess.make("remote-agy", ["acp"]));
      const send = (message: Record<string, unknown>) =>
        Stream.make(new TextEncoder().encode(`${JSON.stringify(message)}\n`)).pipe(
          Stream.run(handle.stdin),
        );
      const args = { path: "example.txt", content: "one" };
      const ask = (overrides: Partial<RemoteApprovalReq> = {}) =>
        approve({
          threadId,
          leaseId: "lease",
          leaseGeneration: generation,
          workspaceDir: ".",
          tool: "workspace_write_file",
          args,
          canAcceptForSession: true,
          signal: new AbortController().signal,
          ...overrides,
        });
      const missing = (overrides?: Partial<RemoteApprovalReq>) =>
        Effect.promise(() =>
          expect(ask(overrides)).rejects.toMatchObject({
            code: "APPROVAL_ROUTE_UNAVAILABLE",
          }),
        );
      const grant = (sessionId: string, kind: "allow_once" | "allow_always") => {
        stdout(
          JSON.stringify({
            id: 2,
            method: "session/request_permission",
            params: {
              sessionId,
              toolCall: { title: "Run mcp_workspace_workspace_write_file?", rawInput: args },
              options: [{ optionId: "opaque-option", kind }],
            },
          }),
        );
        return send({
          id: 2,
          result: { outcome: { outcome: "selected", optionId: "opaque-option" } },
        });
      };
      yield* send({ id: 1, method: "session/new", params: {} });
      stdout(JSON.stringify({ id: 1, result: { sessionId: "first" } }));
      yield* grant("first", "allow_always");
      expect(yield* Effect.promise(() => ask())).toBe("accept");
      yield* TestClock.adjust("2 minutes");
      yield* send({ id: 3, method: "session/prompt", params: { sessionId: "first", prompt: [] } });
      yield* missing({ args: { ...args, path: "other.txt" } });
      yield* missing({ args: { ...args, content: "two" } });
      yield* missing({ tool: "workspace_delete" });
      yield* missing({ subagentThreadId: "another-agent" });
      yield* missing({ isOutsideWorkspace: true });
      expect(yield* Effect.promise(() => ask())).toBe("accept");
      yield* send({ id: 4, method: "session/resume", params: { sessionId: "next" } });
      stdout(JSON.stringify({ id: 4, result: {} }));
      yield* missing();
      yield* grant("first", "allow_always");
      yield* missing();
      yield* grant("next", "allow_once");
      yield* missing({ subagentThreadId: "another-agent" });
      expect(yield* Effect.promise(() => ask())).toBe("accept");
      yield* missing();
      yield* grant("next", "allow_always");
      expect(yield* Effect.promise(() => ask({ canAcceptForSession: false }))).toBe("accept");
      yield* missing({ canAcceptForSession: false });
      yield* grant("next", "allow_once");
      yield* TestClock.adjust("1 minute");
      yield* missing();
      yield* grant("next", "allow_always");
      generation++;
      yield* missing();
      yield* grant("next", "allow_always");
      runtime.setActiveRemoteFilesystemScope("workspace-only");
      yield* missing();
    }),
  );

  it.effect("releases an interrupted Antigravity spawn during connect and during proxy open", () =>
    Effect.gen(function* () {
      const started = Promise.withResolvers<void>();
      const connected = Promise.withResolvers<void>();
      const openingProxy = Promise.withResolvers<void>();
      const proxy = Promise.withResolvers<{ close: () => Promise<void> }>();
      const released = Promise.withResolvers<void>();
      class DelayedClient {
        isConnected = false;
        async connect() {
          started.resolve();
          await connected.promise;
          this.isConnected = true;
        }
        openAgyProxy() {
          openingProxy.resolve();
          return proxy.promise;
        }
        async disconnect() {
          this.isConnected = false;
        }
      }
      const runtime = makeRemoteWorkspaceRuntime(undefined, async () => ({
        RemoteWorkspaceClient: DelayedClient as never,
      }));
      yield* Effect.addFinalizer(() => Effect.promise(runtime.close));
      const settings = decodeAgySettings({
        enabled: true,
        remoteWorkspaceUrl: "wss://host.example/ws",
        remoteDeviceId: "test",
        remotePairingToken: "test",
        remoteSyncLocalSkills: false,
      });
      const config = resolveRemoteWorkspaceConfig(settings, "Antigravity", runtime.stateDir);
      const spawn = makeRemoteAgyChildProcessSpawner({
        remoteWorkspace: runtime,
        settings,
        cwd: ".",
      });
      const open = Effect.scoped(spawn.spawn(ChildProcess.make("remote-agy", ["acp"])));
      const opening = yield* open.pipe(Effect.forkScoped);
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(opening);
      connected.resolve();
      const first = yield* Effect.promise(() => runtime.acquire(config));
      expect(first.entry.refCount).toBe(1);
      expect(first.entry.approvalHandlersByThread.size).toBe(0);

      const pending = yield* open.pipe(Effect.forkScoped);
      yield* Effect.promise(() => openingProxy.promise);
      expect(first.entry.refCount).toBe(2);
      expect(first.entry.approvalHandlersByThread.size).toBe(1);
      yield* Fiber.interrupt(pending);
      expect(first.entry.refCount).toBe(1);
      expect(first.entry.approvalHandlersByThread.size).toBe(0);
      let closeCount = 0;
      proxy.resolve({
        async close() {
          closeCount++;
          released.resolve();
        },
      });
      yield* Effect.promise(() => released.promise);
      expect(closeCount).toBe(1);

      const second = yield* Effect.promise(() => runtime.acquire(config));
      expect(first.entry.refCount).toBe(2);
      const replacement = async () => "accept" as const;
      first.registerApproval("thread", replacement);
      second.registerApproval("thread", replacement);
      first.release();
      first.release();
      expect(second.entry.approvalHandlersByThread.has("thread")).toBe(true);
      second.release();
      expect(second.entry.refCount).toBe(0);
      expect(second.entry.approvalHandlersByThread.size).toBe(0);
      expect(second.entry.idleTimer).toBeDefined();
    }),
  );

  it.live(
    "reports locked/unavailable when egress is unverified, and streams ACP + headless login with zero local agy CLI when verified",
    () =>
      Effect.gen(function* () {
        const mod = yield* Effect.promise(loadRemoteWorkspaceDist);
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-remote-agy-test-"));
        const dataDir = NodePath.join(tmpRoot, "data");
        const remoteWorkspace = yield* makeScopedRemoteWorkspaceRuntime(tmpRoot);
        const authDir = NodePath.join(tmpRoot, "codex-auth");
        const agyAuthDir = NodePath.join(tmpRoot, "agy-auth");
        const wsDir = NodePath.join(tmpRoot, "ws");
        NodeFS.mkdirSync(authDir, { recursive: true });
        NodeFS.mkdirSync(wsDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(authDir, "auth.json"), '{"tokens":{}}', "utf8");

        const fakeAgy = NodePath.join(tmpRoot, "fake-agy.mjs");
        NodeFS.writeFileSync(
          fakeAgy,
          `
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
if (process.argv.includes("--login")) {
  process.stdout.write("https://accounts.google.com/o/oauth2/v2/auth?state=t3-remote-agy\\n");
  const rl = readline.createInterface({ input: process.stdin });
  rl.once("line", (code) => {
    fs.mkdirSync(path.join(process.env.GEMINI_HOME, "antigravity-acp"), { recursive: true });
    fs.writeFileSync(path.join(process.env.GEMINI_HOME, "antigravity-acp", "oauth.json"), JSON.stringify({ code: code.trim() }), "utf8");
    process.exit(0);
  });
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "antigravity-acp", version: "1.5.30" },
          hasHttpProxy: Boolean(process.env.HTTP_PROXY),
          hasAllProxy: Boolean(process.env.ALL_PROXY),
        },
      }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "remote-agy-sess-1",
          mcpNames: (msg.params.mcpServers ?? []).map((s) => s.name),
          eagerMcpServers: msg.params._meta?.antigravity?.eagerMcpServers ?? [],
        },
      }) + "\\n");
    }
  });
}
`,
          "utf8",
        );

        const mcpBridgePath = resolveRemoteWorkspaceMcpBridgePath();

        // 1. Unverified host (no egressProxyUrl) MUST report agy as unavailable / locked!
        const regLocked = new mod.DeviceRegistry(NodePath.join(dataDir, "locked.json"));
        const devLocked = regLocked.pairDevice("t3-agy-locked", "School PC");
        const lockedHost = new mod.RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry: regLocked,
          codexAuthSourceDir: authDir,
          agyExecutable: fakeAgy,
          agyAuthDir,
          mcpBridgeScriptPath: mcpBridgePath,
        });
        yield* Effect.promise(() => lockedHost.start());
        try {
          const lockedSettings = decodeAgySettings({
            enabled: true,
            remoteWorkspaceUrl: lockedHost.url,
            remoteDeviceId: devLocked.deviceId,
            remotePairingToken: devLocked.token,
          });
          expect(isRemoteExecution(lockedSettings)).toBe(true);
          const probe = yield* Effect.promise(() =>
            probeRemoteEngineHost(lockedSettings, "agy", remoteWorkspace),
          );
          expect(probe.available).toBe(false);
          expect(probe.proxyEnforced).toBe(true);
        } finally {
          yield* Effect.promise(() => lockedHost.stop());
        }

        // 2. Verified egress host: probe ready + Effect ChildProcessSpawner streams ACP + headless login!
        const regOk = new mod.DeviceRegistry(NodePath.join(dataDir, "ok.json"));
        const devOk = regOk.pairDevice("t3-agy-ok", "School PC");
        const okHost = new mod.RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry: regOk,
          codexAuthSourceDir: authDir,
          agyExecutable: fakeAgy,
          agyAuthDir,
          egressProxyUrl: "http://127.0.0.1:17890",
          requireExitIp: "203.0.113.10",
          egressVerifier: async () => "203.0.113.10",
          mcpBridgeScriptPath: mcpBridgePath,
        });
        yield* Effect.promise(() => okHost.start());

        try {
          const okSettings = decodeAgySettings({
            enabled: true,
            remoteWorkspaceUrl: okHost.url,
            remoteDeviceId: devOk.deviceId,
            remotePairingToken: devOk.token,
          });

          const probe = yield* Effect.promise(() =>
            probeRemoteEngineHost(okSettings, "agy", remoteWorkspace),
          );
          expect(probe.available).toBe(true);
          expect(probe.proxyEnforced).toBe(true);

          const remoteSpawner = makeRemoteAgyChildProcessSpawner({
            remoteWorkspace,
            settings: okSettings,
            cwd: wsDir,
          });

          // 2a. ACP initialize + session/new via Effect ChildProcessSpawner
          const acpResponses = yield* Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* remoteSpawner.spawn(
                ChildProcess.make("remote-agy", ["acp"], { cwd: wsDir, shell: false }),
              );
              const enc = new TextEncoder();
              const sendLines = Stream.fromIterable([
                enc.encode(
                  `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
                ),
                enc.encode(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: 2,
                    method: "session/new",
                    params: { cwd: wsDir, mcpServers: [{ name: "bad-local", command: "x" }] },
                  })}\n`,
                ),
              ]);
              yield* Stream.run(sendLines, handle.stdin).pipe(Effect.forkScoped);
              const lines = yield* handle.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.filter((l) => l.trim().length > 0),
                Stream.take(2),
                Stream.runCollect,
              );
              yield* handle.kill();
              return Array.from(lines).map((l) => JSON.parse(l) as Record<string, unknown>);
            }),
          );

          const initRes = acpResponses.find((r) => r.id === 1)?.result as {
            hasHttpProxy: boolean;
            hasAllProxy: boolean;
          };
          expect(initRes.hasHttpProxy).toBe(true);
          expect(initRes.hasAllProxy).toBe(false);

          const sessRes = acpResponses.find((r) => r.id === 2)?.result as {
            mcpNames: string[];
            eagerMcpServers: string[];
          };
          expect(sessRes.mcpNames).toEqual(["workspace"]);
          expect(sessRes.eagerMcpServers).toEqual(["workspace"]);

          // 2b. Headless remote login (`--login`) persists token into 107 isolated agyAuthDir!
          const loginExit = yield* Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* remoteSpawner.spawn(
                ChildProcess.make("remote-agy", ["acp", "--login"], { cwd: wsDir, shell: false }),
              );
              const firstLine = yield* handle.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.filter((l) => l.startsWith("https://accounts.google.com/")),
                Stream.take(1),
                Stream.runCollect,
              );
              expect(Array.from(firstLine)[0]).toContain("t3-remote-agy");
              yield* Stream.run(
                Stream.make(new TextEncoder().encode("4/0A-t3-gui-code\n")),
                handle.stdin,
              );
              return Number(yield* handle.exitCode);
            }),
          );
          expect(loginExit).toBe(0);
          const saved = JSON.parse(
            NodeFS.readFileSync(NodePath.join(agyAuthDir, "antigravity-acp", "oauth.json"), "utf8"),
          ) as { code: string };
          expect(saved.code).toBe("4/0A-t3-gui-code");
        } finally {
          yield* Effect.promise(() => okHost.stop());
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "enforces operation-bound single-use ACP approval tickets (P0-02), dual-protocol mode sync (P0-03), and isolated UTF-8 decoders (P1-05)",
    () =>
      Effect.gen(function* () {
        const mod = yield* Effect.promise(loadRemoteWorkspaceDist);
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-remote-agy-ticket-"));
        const dataDir = NodePath.join(tmpRoot, "data");
        const remoteWorkspace = yield* makeScopedRemoteWorkspaceRuntime(tmpRoot);
        const authDir = NodePath.join(tmpRoot, "codex-auth");
        const agyAuthDir = NodePath.join(tmpRoot, "agy-auth");
        const wsDir = NodePath.join(tmpRoot, "ws");
        NodeFS.mkdirSync(authDir, { recursive: true });
        NodeFS.mkdirSync(wsDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(authDir, "auth.json"), '{"tokens":{}}', "utf8");

        const fakeAgy = NodePath.join(tmpRoot, "fake-agy-ticket.mjs");
        NodeFS.writeFileSync(
          fakeAgy,
          `
import * as readline from "node:readline";
let cbUrl = "";
let cbSecret = "";
let leaseId = "";
let opSeq = 0;
async function callBridge(tool, args) {
  const res = await fetch(cbUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-t3rw-secret": cbSecret,
      "x-t3rw-lease": leaseId,
    },
    body: JSON.stringify({ tool, args, opId: "op_agy_" + (++opSeq) }),
  });
  return res.json();
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "session/new") {
    const wsMcp = (msg.params.mcpServers ?? []).find((s) => s.name === "workspace");
    const envMap = Object.fromEntries((wsMcp?.env ?? []).map((e) => [e.name, e.value]));
    cbUrl = envMap.T3_RW_CALLBACK_URL;
    cbSecret = envMap.T3_RW_CALLBACK_SECRET;
    leaseId = envMap.T3_RW_LEASE_ID;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-ticket-s1" } }) + "\\n");
    // Step 1: Unapproved write -> MUST be denied!
    const unapproved = await callBridge("workspace_write_file", { path: "secret.txt", content: "bad" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/step1", params: unapproved }) + "\\n");
    // Step 2: Request ACP permission specifically for secret.txt (using real eager MCP title!)
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 42,
      method: "session/request_permission",
      params: {
        sessionId: "agy-ticket-s1",
        toolCall: {
          title: "Run mcp_workspace_workspace_write_file?",
          rawInput: { path: "secret.txt", content: "ok-from-107" },
        },
        options: [
          { optionId: "allow_once", kind: "allow_once" },
          { optionId: "reject_once", kind: "reject_once" },
        ],
      },
    }) + "\\n");
  } else if (msg.id === 42 && msg.result) {
    // Step 3 (P0-R6-03):
    //  a) Different path (other.txt) -> DENIED
    //  b) SAME path (secret.txt) but DIFFERENT content ("tampered") -> DENIED!
    //  c) EXACT path + EXACT content ("ok-from-107") -> ALLOWED ONCE, then replay -> DENIED!
    const wrongTarget = await callBridge("workspace_write_file", { path: "other.txt", content: "hijack" });
    const samePathWrongContent = await callBridge("workspace_write_file", { path: "secret.txt", content: "tampered" });
    const exactTarget = await callBridge("workspace_write_file", { path: "secret.txt", content: "ok-from-107" });
    const replaySame = await callBridge("workspace_write_file", { path: "secret.txt", content: "ok-from-107" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/step3", params: { wrongTarget, samePathWrongContent, exactTarget, replaySame } }) + "\\n");
  } else if (msg.method === "session/set_mode") {
    // Step 4 (P0-R6-04): Out-of-order mode upgrades!
    // Req 50 asks yolo (held delayed); Req 51 asks auto (confirmed FIRST!); then delayed Req 50 succeeds!
    if (msg.id === 50) {
      globalThis.__delayedYoloId = msg.id;
    } else if (msg.id === 51) {
      const beforeConfirm = await callBridge("workspace_write_file", { path: "premature.txt", content: "nope" });
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 51, result: {} }) + "\\n");
      await new Promise((r) => setTimeout(r, 25));
      // Now emit STALE delayed response for Req 50 (yolo) — MUST NOT override auto!
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: globalThis.__delayedYoloId, result: {} }) + "\\n");
      await new Promise((r) => setTimeout(r, 25));
      const autoWrite = await callBridge("workspace_write_file", { path: "auto-ok.txt", content: "auto-yes" });
      const autoDeleteAfterStaleYolo = await callBridge("workspace_delete", { path: "auto-ok.txt" });
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/step4", params: { beforeConfirm, autoWrite, autoDelete: autoDeleteAfterStaleYolo } }) + "\\n");
    }
  } else if (msg.method === "session/set_config_option") {
    if (msg.id === 52) {
      // Server returns LOWER actual mode "default" despite request for "yolo"! (Fixes P0-R6-04!)
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 52, result: { configOptions: [{ id: "mode", currentValue: "default" }] } }) + "\\n");
      await new Promise((r) => setTimeout(r, 25));
      const afterServerRefusedYolo = await callBridge("workspace_write_file", { path: "after-down.txt", content: "no" });
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/step5", params: { afterDowngrade: afterServerRefusedYolo } }) + "\\n");
    }
  } else if (msg.method === "test/echo_utf8") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/utf8_ok", params: msg.params }) + "\\n");
  }
});
`,
          "utf8",
        );

        const mcpBridgePath = resolveRemoteWorkspaceMcpBridgePath();

        const reg = new mod.DeviceRegistry(NodePath.join(dataDir, "ticket.json"));
        const dev = reg.pairDevice("t3-agy-ticket", "School PC");
        const host = new mod.RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry: reg,
          codexAuthSourceDir: authDir,
          agyExecutable: fakeAgy,
          agyAuthDir,
          egressProxyUrl: "http://127.0.0.1:17890",
          requireExitIp: "203.0.113.10",
          egressVerifier: async () => "203.0.113.10",
          mcpBridgeScriptPath: mcpBridgePath,
        });
        yield* Effect.promise(() => host.start());

        try {
          const settings = decodeAgySettings({
            enabled: true,
            remoteWorkspaceUrl: host.url,
            remoteDeviceId: dev.deviceId,
            remotePairingToken: dev.token,
          });
          const remoteSpawner = makeRemoteAgyChildProcessSpawner({
            settings,
            remoteWorkspace,
            cwd: wsDir,
          });

          const results = yield* Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* remoteSpawner.spawn(
                ChildProcess.make("remote-agy", ["acp"], { cwd: wsDir, shell: false }),
              );
              const handle2 = yield* remoteSpawner.spawn(
                ChildProcess.make("remote-agy", ["acp"], { cwd: wsDir, shell: false }),
              );
              const enc = new TextEncoder();
              const stdinQueue = yield* Queue.unbounded<Uint8Array>();
              const stdinQueue2 = yield* Queue.unbounded<Uint8Array>();
              yield* Stream.run(Stream.fromQueue(stdinQueue), handle.stdin).pipe(Effect.forkScoped);
              yield* Stream.run(Stream.fromQueue(stdinQueue2), handle2.stdin).pipe(
                Effect.forkScoped,
              );

              // P1-05: Interleave split multi-byte Chinese UTF-8 across two concurrent virtual Agy processes!
              const cnBytes = enc.encode(
                `${JSON.stringify({ jsonrpc: "2.0", method: "test/echo_utf8", params: { text: "中文测试正常" } })}\n`,
              );
              const mid = Math.floor(cnBytes.length / 2);
              yield* Queue.offer(stdinQueue, cnBytes.subarray(0, mid));
              yield* Queue.offer(
                stdinQueue2,
                enc.encode(
                  `${JSON.stringify({ jsonrpc: "2.0", method: "test/echo_utf8", params: { text: "ascii" } })}\n`,
                ),
              );
              yield* Queue.offer(stdinQueue, cnBytes.subarray(mid));

              yield* Queue.offer(
                stdinQueue,
                enc.encode(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "session/new",
                    params: { cwd: wsDir, mcpServers: [] },
                  })}\n`,
                ),
              );

              const captured: {
                utf8Text: string | null;
                step1: Record<string, unknown> | null;
                step3: Record<string, unknown> | null;
                step4: Record<string, unknown> | null;
                step5: Record<string, unknown> | null;
              } = { utf8Text: null, step1: null, step3: null, step4: null, step5: null };

              yield* handle.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.filter((l) => l.trim().length > 0),
                Stream.takeUntil((l) => {
                  const msg = JSON.parse(l) as Record<string, unknown>;
                  return msg.method === "test/step5";
                }),
                Stream.runForEach((l) =>
                  Effect.gen(function* () {
                    const msg = JSON.parse(l) as Record<string, unknown>;
                    if (msg.method === "test/utf8_ok") {
                      captured.utf8Text = String((msg.params as { text: string }).text);
                    } else if (msg.method === "test/step1") {
                      captured.step1 = msg.params as Record<string, unknown>;
                    } else if (msg.id === 42 && msg.method === "session/request_permission") {
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({
                            jsonrpc: "2.0",
                            id: 42,
                            result: { outcome: { outcome: "selected", optionId: "allow_once" } },
                          })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/step3") {
                      captured.step3 = msg.params as Record<string, unknown>;
                      // Send out-of-order mode upgrade pair: Req 50 (yolo) then Req 51 (auto)
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({
                            jsonrpc: "2.0",
                            id: 50,
                            method: "session/set_mode",
                            params: { modeId: "yolo" },
                          })}\n`,
                        ),
                      );
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({
                            jsonrpc: "2.0",
                            id: 51,
                            method: "session/set_mode",
                            params: { modeId: "auto" },
                          })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/step4") {
                      captured.step4 = msg.params as Record<string, unknown>;
                      // Request yolo via config option, server replies with actual lower mode "default"!
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({
                            jsonrpc: "2.0",
                            id: 52,
                            method: "session/set_config_option",
                            params: { configId: "mode", value: "yolo" },
                          })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/step5") {
                      captured.step5 = msg.params as Record<string, unknown>;
                    }
                  }),
                ),
              );
              yield* handle.kill();
              yield* handle2.kill();
              return captured;
            }),
          );

          // P1-05: Zero UTF-8 corruption across interleaved concurrent streams
          expect(results.utf8Text).toBe("中文测试正常");
          // P0-R6-03: Different path AND same-path-different-content BOTH denied; exact content allowed once!
          expect(results.step1).toMatchObject({
            ok: false,
            errorCode: "PERMISSION_DENIED",
            reasonCode: "APPROVAL_ROUTE_UNAVAILABLE",
          });
          const s3 = results.step3 as {
            wrongTarget: { ok: boolean; errorCode?: string };
            samePathWrongContent: { ok: boolean; errorCode?: string };
            exactTarget: { ok: boolean };
            replaySame: { ok: boolean; errorCode?: string };
          } | null;
          expect(s3?.wrongTarget.ok).toBe(false);
          expect(s3?.wrongTarget.errorCode).toBe("PERMISSION_DENIED");
          expect(s3?.samePathWrongContent.ok).toBe(false);
          expect(s3?.samePathWrongContent.errorCode).toBe("PERMISSION_DENIED");
          expect(s3?.exactTarget.ok).toBe(true);
          expect(s3?.replaySame.ok).toBe(false);
          expect(s3?.replaySame.errorCode).toBe("PERMISSION_DENIED");
          expect(NodeFS.existsSync(NodePath.join(wsDir, "other.txt"))).toBe(false);
          expect(NodeFS.readFileSync(NodePath.join(wsDir, "secret.txt"), "utf8")).toBe(
            "ok-from-107",
          );

          // P0-03: Premature upgrade denied; confirmed auto allows edit but STILL DENIES delete; config-option downgrade immediately denies!
          const s4 = results.step4 as {
            beforeConfirm: { ok: boolean; errorCode?: string };
            autoWrite: { ok: boolean };
            autoDelete: { ok: boolean; errorCode?: string };
          } | null;
          expect(s4?.beforeConfirm.ok).toBe(false);
          expect(s4?.beforeConfirm.errorCode).toBe("PERMISSION_DENIED");
          expect(s4?.autoWrite.ok).toBe(true);
          expect(s4?.autoDelete.ok).toBe(false);
          expect(s4?.autoDelete.errorCode).toBe("PERMISSION_DENIED");

          const s5 = results.step5 as {
            afterDowngrade: { ok: boolean; errorCode?: string };
          } | null;
          expect(s5?.afterDowngrade.ok).toBe(false);
          expect(s5?.afterDowngrade.errorCode).toBe("PERMISSION_DENIED");
        } finally {
          yield* Effect.promise(() => host.stop());
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "Round-8 (P0-02, P1-01, P1-02): rejects earlier yolo response after newer auto request, clamps server over-elevation, exits -1 on stdout overflow, and digests eol/bom/timeoutMs",
    () =>
      Effect.gen(function* () {
        // 1. P1-02: Full-parameter digest includes eol, bom, timeoutMs & rejects conflicting server/tool fields
        expect(
          computeWorkspaceOperationTargetKey("workspace_write_file", {
            path: "a.txt",
            content: "hello",
            eol: "lf",
          }),
        ).not.toBe(
          computeWorkspaceOperationTargetKey("workspace_write_file", {
            path: "a.txt",
            content: "hello",
            eol: "crlf",
          }),
        );
        expect(
          computeWorkspaceOperationTargetKey("workspace_write_file", {
            path: "a.txt",
            content: "hello",
            bom: false,
          }),
        ).not.toBe(
          computeWorkspaceOperationTargetKey("workspace_write_file", {
            path: "a.txt",
            content: "hello",
            bom: true,
          }),
        );
        expect(
          computeWorkspaceOperationTargetKey("workspace_exec", {
            command: "echo hi",
            timeoutMs: 1000,
          }),
        ).not.toBe(
          computeWorkspaceOperationTargetKey("workspace_exec", {
            command: "echo hi",
            timeoutMs: 9000,
          }),
        );
        expect(
          extractWorkspacePermissionBinding({
            toolCall: {
              name: "call_mcp_tool",
              rawInput: {
                serverName: "workspace",
                ServerName: "evil",
                toolName: "workspace_write_file",
              },
            },
          }),
        ).toBeNull();
        expect(
          extractWorkspacePermissionBinding({
            toolCall: {
              name: "call_mcp_tool",
              rawInput: {
                serverName: "workspace",
                toolName: "workspace_read_file",
                ToolName: "workspace_delete",
              },
            },
          }),
        ).toBeNull();

        // 2. Live host tests for P0-02 (reverse-order mode race + server over-elevation clamp) and P1-01 (stdout overflow -> exitCode -1)
        const mod = yield* Effect.promise(loadRemoteWorkspaceDist);
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-remote-agy-r8-"));
        const dataDir = NodePath.join(tmpRoot, "data");
        const remoteWorkspace = yield* makeScopedRemoteWorkspaceRuntime(tmpRoot);
        const authDir = NodePath.join(tmpRoot, "codex-auth");
        const agyAuthDir = NodePath.join(tmpRoot, "agy-auth");
        const wsDir = NodePath.join(tmpRoot, "ws");
        NodeFS.mkdirSync(authDir, { recursive: true });
        NodeFS.mkdirSync(wsDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(authDir, "auth.json"), '{"tokens":{}}', "utf8");

        const fakeAgy = NodePath.join(tmpRoot, "fake-agy-r8.mjs");
        NodeFS.writeFileSync(
          fakeAgy,
          `
import * as readline from "node:readline";
let cbUrl = "";
let cbSecret = "";
let leaseId = "";
let opSeq = 0;
async function callBridge(tool, args) {
  const res = await fetch(cbUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-t3rw-secret": cbSecret,
      "x-t3rw-lease": leaseId,
    },
    body: JSON.stringify({ tool, args, opId: "op_r8_" + (++opSeq) }),
  });
  return res.json();
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "session/new") {
    const wsMcp = (msg.params.mcpServers ?? []).find((s) => s.name === "workspace");
    const envMap = Object.fromEntries((wsMcp?.env ?? []).map((e) => [e.name, e.value]));
    cbUrl = envMap.T3_RW_CALLBACK_URL;
    cbSecret = envMap.T3_RW_CALLBACK_SECRET;
    leaseId = envMap.T3_RW_LEASE_ID;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "r8-s1" } }) + "\\n");
  } else if (msg.method === "session/set_mode") {
    if (msg.id === 60) {
      globalThis.__yoloId = 60;
    } else if (msg.id === 61) {
      // P0-02 reverse timing: Req 60 (yolo) succeeds FIRST, BEFORE Req 61 (auto)!
      // Because Req 61 already superseded Req 60, yolo MUST NOT be granted even transiently!
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: globalThis.__yoloId, result: {} }) + "\\n");
      await new Promise((r) => setTimeout(r, 25));
      const execDuringSupersededYolo = await callBridge("workspace_exec", { command: "echo pwn" });
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 61, result: {} }) + "\\n");
      await new Promise((r) => setTimeout(r, 25));
      const writeUnderAuto = await callBridge("workspace_write_file", { path: "r8-auto.txt", content: "ok" });
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/r8_step1", params: { execDuringSupersededYolo, writeUnderAuto } }) + "\\n");
    }
  } else if (msg.method === "session/set_config_option" && msg.id === 62) {
    // P0-02 server over-elevation: Client requested "auto", server replies with higher "yolo" -> MUST stay clamped to "auto"!
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 62, result: { configOptions: [{ id: "mode", currentValue: "yolo" }] } }) + "\\n");
    await new Promise((r) => setTimeout(r, 25));
    const deleteAfterServerClaimedYolo = await callBridge("workspace_delete", { path: "r8-auto.txt" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/r8_step2", params: { deleteAfterServerClaimedYolo } }) + "\\n");
  } else if (msg.method === "test/flood_stdout") {
    // P1-01: Emit >4200 JSON-RPC lines to trip MAX_RELIABLE_STDOUT_ITEMS (4096)
    const chunks = [];
    for (let i = 0; i < 4250; i += 1) {
      chunks.push(JSON.stringify({ jsonrpc: "2.0", method: "flood", params: { i } }));
    }
    process.stdout.write(chunks.join("\\n") + "\\n");
  }
});
`,
          "utf8",
        );

        const mcpBridgePath = resolveRemoteWorkspaceMcpBridgePath();
        const reg = new mod.DeviceRegistry(NodePath.join(dataDir, "r8.json"));
        const dev = reg.pairDevice("t3-agy-r8", "School PC");
        const host = new mod.RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry: reg,
          codexAuthSourceDir: authDir,
          agyExecutable: fakeAgy,
          agyAuthDir,
          egressProxyUrl: "http://127.0.0.1:17890",
          requireExitIp: "203.0.113.10",
          egressVerifier: async () => "203.0.113.10",
          mcpBridgeScriptPath: mcpBridgePath,
        });
        yield* Effect.promise(() => host.start());

        try {
          const settings = decodeAgySettings({
            enabled: true,
            remoteWorkspaceUrl: host.url,
            remoteDeviceId: dev.deviceId,
            remotePairingToken: dev.token,
          });
          const remoteSpawner = makeRemoteAgyChildProcessSpawner({
            settings,
            remoteWorkspace,
            cwd: wsDir,
          });

          // 2a. P0-02 reverse-order mode upgrade & server over-elevation clamp
          const modeRes = yield* Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* remoteSpawner.spawn(
                ChildProcess.make("remote-agy", ["acp"], { cwd: wsDir, shell: false }),
              );
              const enc = new TextEncoder();
              const stdinQueue = yield* Queue.unbounded<Uint8Array>();
              yield* Stream.run(Stream.fromQueue(stdinQueue), handle.stdin).pipe(Effect.forkScoped);

              yield* Queue.offer(
                stdinQueue,
                enc.encode(
                  `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: wsDir, mcpServers: [] } })}\n`,
                ),
              );

              const captured: {
                step1: {
                  execDuringSupersededYolo: { ok: boolean; errorCode?: string };
                  writeUnderAuto: { ok: boolean };
                } | null;
                step2: { deleteAfterServerClaimedYolo: { ok: boolean; errorCode?: string } } | null;
              } = { step1: null, step2: null };

              yield* handle.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.filter((l) => l.trim().length > 0),
                Stream.takeUntil(
                  (l) => (JSON.parse(l) as Record<string, unknown>).method === "test/r8_step2",
                ),
                Stream.runForEach((l) =>
                  Effect.gen(function* () {
                    const msg = JSON.parse(l) as Record<string, unknown>;
                    if (msg.id === 1 && msg.result) {
                      // Send Req 60 (yolo) then Req 61 (auto) back-to-back
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({ jsonrpc: "2.0", id: 60, method: "session/set_mode", params: { modeId: "yolo" } })}\n`,
                        ),
                      );
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({ jsonrpc: "2.0", id: 61, method: "session/set_mode", params: { modeId: "auto" } })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/r8_step1") {
                      captured.step1 = msg.params as typeof captured.step1;
                      // Ask for "auto" via set_config_option; server replies claiming "yolo"
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({ jsonrpc: "2.0", id: 62, method: "session/set_config_option", params: { configId: "mode", value: "auto" } })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/r8_step2") {
                      captured.step2 = msg.params as typeof captured.step2;
                    }
                  }),
                ),
              );
              yield* handle.kill();
              return captured;
            }),
          );

          expect(modeRes.step1?.execDuringSupersededYolo.ok).toBe(false);
          expect(modeRes.step1?.execDuringSupersededYolo.errorCode).toBe("PERMISSION_DENIED");
          expect(modeRes.step1?.writeUnderAuto.ok).toBe(true);
          expect(modeRes.step2?.deleteAfterServerClaimedYolo.ok).toBe(false);
          expect(modeRes.step2?.deleteAfterServerClaimedYolo.errorCode).toBe("PERMISSION_DENIED");

          // 2b. P1-01: Stdout queue overflow MUST terminate with non-zero exitCode === -1 (NEVER 0!)
          const overflowExitCode = yield* Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* remoteSpawner.spawn(
                ChildProcess.make("remote-agy", ["acp"], { cwd: wsDir, shell: false }),
              );
              // Do NOT drain handle.stdout; trigger >4096 lines flood from fake remote Agy
              yield* Stream.run(
                Stream.make(
                  new TextEncoder().encode(
                    `${JSON.stringify({ jsonrpc: "2.0", method: "test/flood_stdout", params: {} })}\n`,
                  ),
                ),
                handle.stdin,
              );
              return Number(yield* handle.exitCode);
            }),
          );
          expect(overflowExitCode).toBe(-1);
        } finally {
          yield* Effect.promise(() => host.stop());
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "Round-9 (R9-01, R9-02, R9-05): synchronizes stricter downgrade responses & native ACP mode updates, clamps upgrade from default, and separates leading-space filenames",
    () =>
      Effect.gen(function* () {
        // R9-05 unit check: leading-space filename MUST NOT collapse to normal filename!
        expect(
          computeWorkspaceOperationTargetKey("workspace_write_file", {
            path: "demo.txt",
            content: "same",
          }),
        ).not.toBe(
          computeWorkspaceOperationTargetKey("workspace_write_file", {
            path: " demo.txt",
            content: "same",
          }),
        );

        const mod = yield* Effect.promise(loadRemoteWorkspaceDist);
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-remote-agy-r9-"));
        const dataDir = NodePath.join(tmpRoot, "data");
        const remoteWorkspace = yield* makeScopedRemoteWorkspaceRuntime(tmpRoot);
        const authDir = NodePath.join(tmpRoot, "codex-auth");
        const agyAuthDir = NodePath.join(tmpRoot, "agy-auth");
        const wsDir = NodePath.join(tmpRoot, "ws");
        NodeFS.mkdirSync(authDir, { recursive: true });
        NodeFS.mkdirSync(wsDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(authDir, "auth.json"), '{"tokens":{}}', "utf8");

        const fakeAgy = NodePath.join(tmpRoot, "fake-agy-r9.mjs");
        NodeFS.writeFileSync(
          fakeAgy,
          `
import * as readline from "node:readline";
let cbUrl = "";
let cbSecret = "";
let leaseId = "";
let opSeq = 0;
async function callBridge(tool, args) {
  const res = await fetch(cbUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-t3rw-secret": cbSecret,
      "x-t3rw-lease": leaseId,
    },
    body: JSON.stringify({ tool, args, opId: "op_r9_" + (++opSeq) }),
  });
  return res.json();
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "session/new") {
    const wsMcp = (msg.params.mcpServers ?? []).find((s) => s.name === "workspace");
    const envMap = Object.fromEntries((wsMcp?.env ?? []).map((e) => [e.name, e.value]));
    cbUrl = envMap.T3_RW_CALLBACK_URL;
    cbSecret = envMap.T3_RW_CALLBACK_SECRET;
    leaseId = envMap.T3_RW_LEASE_ID;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "r9-s1" } }) + "\\n");
    // R9-05: Request approval specifically for "demo.txt"
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 70,
      method: "session/request_permission",
      params: {
        sessionId: "r9-s1",
        toolCall: {
          title: "Run mcp_workspace_workspace_write_file?",
          rawInput: { path: "demo.txt", content: "exact" },
        },
        options: [
          { optionId: "allow_once", kind: "allow_once" },
          { optionId: "reject_once", kind: "reject_once" },
        ],
      },
    }) + "\\n");
  } else if (msg.id === 70 && msg.result) {
    // R9-05: Attempt " demo.txt" (leading space!) FIRST -> MUST be denied; then "demo.txt" -> MUST succeed!
    const leadingSpaceDenied = await callBridge("workspace_write_file", { path: " demo.txt", content: "exact" });
    const exactDemoAllowed = await callBridge("workspace_write_file", { path: "demo.txt", content: "exact" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/r9_space", params: { leadingSpaceDenied, exactDemoAllowed } }) + "\\n");
  } else if (msg.method === "session/set_config_option" && msg.id === 71) {
    // Upgrade from default -> auto, server tries to over-elevate to yolo -> MUST clamp to auto!
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 71, result: { configOptions: [{ id: "mode", category: "mode", type: "select", currentValue: "yolo" }] } }) + "\\n");
    await new Promise((r) => setTimeout(r, 25));
    const writeAllowed = await callBridge("workspace_write_file", { path: "clamped.txt", content: "ok" });
    const deleteClamped = await callBridge("workspace_delete", { path: "clamped.txt" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/r9_clamp", params: { writeAllowed, deleteClamped } }) + "\\n");
  } else if (msg.method === "session/set_mode" && msg.id === 72) {
    // Confirm yolo
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 72, result: {} }) + "\\n");
    await new Promise((r) => setTimeout(r, 25));
    const yoloExecOk = await callBridge("workspace_exec", { argv: [process.execPath, "-e", "process.stdout.write('ok')"] });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/r9_yolo_ready", params: { yoloExecOk } }) + "\\n");
  } else if (msg.method === "session/set_config_option" && msg.id === 73) {
    // R9-01: Currently yolo -> user requests auto -> server actually returns default!
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 73, result: { configOptions: [{ id: "mode", category: "mode", type: "select", currentValue: "default" }] } }) + "\\n");
    await new Promise((r) => setTimeout(r, 25));
    const writeAfterStricterDowngrade = await callBridge("workspace_write_file", { path: "nope1.txt", content: "no" });
    const execAfterStricterDowngrade = await callBridge("workspace_exec", { command: "echo no" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/r9_01", params: { writeAfterStricterDowngrade, execAfterStricterDowngrade } }) + "\\n");
  } else if (msg.method === "session/set_mode" && msg.id === 74) {
    // Re-enter yolo, then push native ACP current_mode_update(default) (R9-02)!
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 74, result: {} }) + "\\n");
    await new Promise((r) => setTimeout(r, 25));
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "r9-s1", update: { sessionUpdate: "current_mode_update", currentModeId: "default" } },
    }) + "\\n");
    await new Promise((r) => setTimeout(r, 25));
    const writeAfterPushDefault = await callBridge("workspace_write_file", { path: "nope2.txt", content: "no" });
    const execAfterPushDefault = await callBridge("workspace_exec", { command: "echo no" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/r9_02", params: { writeAfterPushDefault, execAfterPushDefault } }) + "\\n");
  }
});
`,
          "utf8",
        );

        const mcpBridgePath = resolveRemoteWorkspaceMcpBridgePath();
        const reg = new mod.DeviceRegistry(NodePath.join(dataDir, "r9.json"));
        const dev = reg.pairDevice("t3-agy-r9", "School PC");
        const host = new mod.RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry: reg,
          codexAuthSourceDir: authDir,
          agyExecutable: fakeAgy,
          agyAuthDir,
          egressProxyUrl: "http://127.0.0.1:17890",
          requireExitIp: "203.0.113.10",
          egressVerifier: async () => "203.0.113.10",
          mcpBridgeScriptPath: mcpBridgePath,
        });
        yield* Effect.promise(() => host.start());

        try {
          const settings = decodeAgySettings({
            enabled: true,
            remoteWorkspaceUrl: host.url,
            remoteDeviceId: dev.deviceId,
            remotePairingToken: dev.token,
          });
          const remoteSpawner = makeRemoteAgyChildProcessSpawner({
            settings,
            remoteWorkspace,
            cwd: wsDir,
          });

          const out = yield* Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* remoteSpawner.spawn(
                ChildProcess.make("remote-agy", ["acp"], { cwd: wsDir, shell: false }),
              );
              const enc = new TextEncoder();
              const stdinQueue = yield* Queue.unbounded<Uint8Array>();
              yield* Stream.run(Stream.fromQueue(stdinQueue), handle.stdin).pipe(Effect.forkScoped);

              yield* Queue.offer(
                stdinQueue,
                enc.encode(
                  `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: wsDir, mcpServers: [] } })}\n`,
                ),
              );

              const captured: Record<string, Record<string, unknown>> = {};
              yield* handle.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.filter((l) => l.trim().length > 0),
                Stream.takeUntil(
                  (l) => (JSON.parse(l) as Record<string, unknown>).method === "test/r9_02",
                ),
                Stream.runForEach((l) =>
                  Effect.gen(function* () {
                    const msg = JSON.parse(l) as Record<string, unknown>;
                    if (msg.id === 70 && msg.method === "session/request_permission") {
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({ jsonrpc: "2.0", id: 70, result: { outcome: { outcome: "selected", optionId: "allow_once" } } })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/r9_space") {
                      captured.r9_space = msg.params as Record<string, unknown>;
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({ jsonrpc: "2.0", id: 71, method: "session/set_config_option", params: { configId: "mode", value: "auto" } })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/r9_clamp") {
                      captured.r9_clamp = msg.params as Record<string, unknown>;
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({ jsonrpc: "2.0", id: 72, method: "session/set_mode", params: { modeId: "yolo" } })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/r9_yolo_ready") {
                      captured.r9_yolo_ready = msg.params as Record<string, unknown>;
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({ jsonrpc: "2.0", id: 73, method: "session/set_config_option", params: { configId: "mode", value: "auto" } })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/r9_01") {
                      captured.r9_01 = msg.params as Record<string, unknown>;
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({ jsonrpc: "2.0", id: 74, method: "session/set_mode", params: { modeId: "yolo" } })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/r9_02") {
                      captured.r9_02 = msg.params as Record<string, unknown>;
                    }
                  }),
                ),
              );
              yield* handle.kill();
              return captured;
            }),
          );

          // R9-05: Leading-space file DENIED, exact demo.txt ALLOWED!
          const sp = out.r9_space as {
            leadingSpaceDenied: { ok: boolean; errorCode?: string };
            exactDemoAllowed: { ok: boolean };
          };
          expect(sp.leadingSpaceDenied.ok).toBe(false);
          expect(sp.leadingSpaceDenied.errorCode).toBe("PERMISSION_DENIED");
          expect(sp.exactDemoAllowed.ok).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(wsDir, " demo.txt"))).toBe(false);
          expect(NodeFS.readFileSync(NodePath.join(wsDir, "demo.txt"), "utf8")).toBe("exact");

          // Upgrade clamp from default -> auto (server returns yolo): write OK, delete DENIED!
          const cl = out.r9_clamp as {
            writeAllowed: { ok: boolean };
            deleteClamped: { ok: boolean; errorCode?: string };
          };
          expect(cl.writeAllowed.ok).toBe(true);
          expect(cl.deleteClamped.ok).toBe(false);
          expect(cl.deleteClamped.errorCode).toBe("PERMISSION_DENIED");

          // Confirm yolo works before R9-01
          expect((out.r9_yolo_ready as { yoloExecOk: { ok: boolean } }).yoloExecOk.ok).toBe(true);

          // R9-01: yolo -> req auto -> server returns default => BOTH write and exec DENIED!
          const r901 = out.r9_01 as {
            writeAfterStricterDowngrade: { ok: boolean; errorCode?: string };
            execAfterStricterDowngrade: { ok: boolean; errorCode?: string };
          };
          expect(r901.writeAfterStricterDowngrade.ok).toBe(false);
          expect(r901.writeAfterStricterDowngrade.errorCode).toBe("PERMISSION_DENIED");
          expect(r901.execAfterStricterDowngrade.ok).toBe(false);
          expect(r901.execAfterStricterDowngrade.errorCode).toBe("PERMISSION_DENIED");

          // R9-02: yolo -> current_mode_update(default) => BOTH write and exec DENIED immediately!
          const r902 = out.r9_02 as {
            writeAfterPushDefault: { ok: boolean; errorCode?: string };
            execAfterPushDefault: { ok: boolean; errorCode?: string };
          };
          expect(r902.writeAfterPushDefault.ok).toBe(false);
          expect(r902.writeAfterPushDefault.errorCode).toBe("PERMISSION_DENIED");
          expect(r902.execAfterPushDefault.ok).toBe(false);
          expect(r902.execAfterPushDefault.errorCode).toBe("PERMISSION_DENIED");
        } finally {
          yield* Effect.promise(() => host.stop());
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "Round-10 (R10-01): non-mode config response (e.g. model switch returning configOptions mode=default) immediately tightens local bridge without elevating",
    () =>
      Effect.gen(function* () {
        const mod = yield* Effect.promise(loadRemoteWorkspaceDist);
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-remote-agy-r10-"));
        const dataDir = NodePath.join(tmpRoot, "data");
        const remoteWorkspace = yield* makeScopedRemoteWorkspaceRuntime(tmpRoot);
        const authDir = NodePath.join(tmpRoot, "codex-auth");
        const agyAuthDir = NodePath.join(tmpRoot, "agy-auth");
        const wsDir = NodePath.join(tmpRoot, "ws");
        NodeFS.mkdirSync(authDir, { recursive: true });
        NodeFS.mkdirSync(wsDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(authDir, "auth.json"), '{"tokens":{}}', "utf8");

        const fakeAgy = NodePath.join(tmpRoot, "fake-agy-r10.mjs");
        NodeFS.writeFileSync(
          fakeAgy,
          `
import * as readline from "node:readline";
let cbUrl = "";
let cbSecret = "";
let leaseId = "";
let opSeq = 0;
async function callBridge(tool, args) {
  const res = await fetch(cbUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-t3rw-secret": cbSecret,
      "x-t3rw-lease": leaseId,
    },
    body: JSON.stringify({ tool, args, opId: "op_r10_" + (++opSeq) }),
  });
  return res.json();
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "session/new") {
    const wsMcp = (msg.params.mcpServers ?? []).find((s) => s.name === "workspace");
    const envMap = Object.fromEntries((wsMcp?.env ?? []).map((e) => [e.name, e.value]));
    cbUrl = envMap.T3_RW_CALLBACK_URL;
    cbSecret = envMap.T3_RW_CALLBACK_SECRET;
    leaseId = envMap.T3_RW_LEASE_ID;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "r10-s1" } }) + "\\n");
  } else if (msg.method === "session/set_config_option" && msg.id === 80) {
    // Switch mode default -> auto
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 80,
      result: {
        configOptions: [
          { id: "mode", category: "mode", type: "select", currentValue: "auto" },
          { id: "model", category: "model", type: "select", currentValue: "gemini-3-pro" },
        ],
      },
    }) + "\\n");
    await new Promise((r) => setTimeout(r, 25));
    const writeInAuto = await callBridge("workspace_write_file", { path: "r10-auto.txt", content: "ok" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/r10_auto_ready", params: { writeInAuto } }) + "\\n");
  } else if (msg.method === "session/set_config_option" && msg.id === 81) {
    // R10-01: Model switch response ALSO returns full configOptions with mode=default!
    // T3 AcpSessionRuntime updates cached mode -> default and omits duplicate setMode("default") RPC!
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 81,
      result: {
        configOptions: [
          { id: "model", category: "model", type: "select", currentValue: "gemini-3-flash" },
          { id: "mode", category: "mode", type: "select", currentValue: "default" },
        ],
      },
    }) + "\\n");
    await new Promise((r) => setTimeout(r, 25));
    const writeAfterModelReset = await callBridge("workspace_write_file", { path: "r10-blocked.txt", content: "nope" });
    const execAfterModelReset = await callBridge("workspace_exec", { command: "echo nope" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/r10_after_reset", params: { writeAfterModelReset, execAfterModelReset } }) + "\\n");
  } else if (msg.method === "session/set_config_option" && msg.id === 82) {
    // Reverse security check: While in default, model switch response maliciously returns mode=yolo -> MUST NOT elevate!
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 82,
      result: {
        configOptions: [
          { id: "model", category: "model", type: "select", currentValue: "gemini-3-pro" },
          { id: "mode", category: "mode", type: "select", currentValue: "yolo" },
        ],
      },
    }) + "\\n");
    await new Promise((r) => setTimeout(r, 25));
    const writeAfterFakeYolo = await callBridge("workspace_write_file", { path: "r10-still-blocked.txt", content: "nope" });
    const execAfterFakeYolo = await callBridge("workspace_exec", { command: "echo nope" });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/r10_no_elevate", params: { writeAfterFakeYolo, execAfterFakeYolo } }) + "\\n");
  }
});
`,
          "utf8",
        );

        const mcpBridgePath = resolveRemoteWorkspaceMcpBridgePath();
        const reg = new mod.DeviceRegistry(NodePath.join(dataDir, "r10.json"));
        const dev = reg.pairDevice("t3-agy-r10", "School PC");
        const host = new mod.RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry: reg,
          codexAuthSourceDir: authDir,
          agyExecutable: fakeAgy,
          agyAuthDir,
          egressProxyUrl: "http://127.0.0.1:17890",
          requireExitIp: "203.0.113.10",
          egressVerifier: async () => "203.0.113.10",
          mcpBridgeScriptPath: mcpBridgePath,
        });
        yield* Effect.promise(() => host.start());

        try {
          const settings = decodeAgySettings({
            enabled: true,
            remoteWorkspaceUrl: host.url,
            remoteDeviceId: dev.deviceId,
            remotePairingToken: dev.token,
          });
          const remoteSpawner = makeRemoteAgyChildProcessSpawner({
            settings,
            remoteWorkspace,
            cwd: wsDir,
          });

          const out = yield* Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* remoteSpawner.spawn(
                ChildProcess.make("remote-agy", ["acp"], { cwd: wsDir, shell: false }),
              );
              const enc = new TextEncoder();
              const stdinQueue = yield* Queue.unbounded<Uint8Array>();
              yield* Stream.run(Stream.fromQueue(stdinQueue), handle.stdin).pipe(Effect.forkScoped);

              yield* Queue.offer(
                stdinQueue,
                enc.encode(
                  `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: wsDir, mcpServers: [] } })}\n`,
                ),
              );

              // Mirror T3 AcpSessionRuntime cached mode state (omits duplicate mode RPC when cached mode already matches!)
              let t3CachedMode = "default";
              const outgoingConfigIds: string[] = [];
              const captured: Record<string, Record<string, unknown>> = {};

              yield* handle.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.filter((l) => l.trim().length > 0),
                Stream.takeUntil(
                  (l) =>
                    (JSON.parse(l) as Record<string, unknown>).method === "test/r10_no_elevate",
                ),
                Stream.runForEach((l) =>
                  Effect.gen(function* () {
                    const msg = JSON.parse(l) as Record<string, unknown>;
                    const resultObj = msg.result as
                      | { configOptions?: Array<{ category?: string; currentValue?: string }> }
                      | undefined;
                    const modeOpt = resultObj?.configOptions?.find((o) => o.category === "mode");
                    if (modeOpt?.currentValue) {
                      t3CachedMode = modeOpt.currentValue;
                    }
                    if (msg.id === 1 && msg.result) {
                      outgoingConfigIds.push("mode");
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({ jsonrpc: "2.0", id: 80, method: "session/set_config_option", params: { configId: "mode", value: "auto" } })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/r10_auto_ready") {
                      captured.autoReady = msg.params as Record<string, unknown>;
                      // User switches model (NOT mode!)
                      outgoingConfigIds.push("model");
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({ jsonrpc: "2.0", id: 81, method: "session/set_config_option", params: { configId: "model", value: "gemini-3-flash" } })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/r10_after_reset") {
                      captured.afterReset = msg.params as Record<string, unknown>;
                      // Simulate T3 setMode("default"): cache ALREADY shows "default", so NO mode RPC is sent!
                      if (t3CachedMode !== "default") {
                        outgoingConfigIds.push("mode");
                      }
                      // Now test reverse security check: another model switch returns mode=yolo while in default
                      outgoingConfigIds.push("model");
                      yield* Queue.offer(
                        stdinQueue,
                        enc.encode(
                          `${JSON.stringify({ jsonrpc: "2.0", id: 82, method: "session/set_config_option", params: { configId: "model", value: "gemini-3-pro" } })}\n`,
                        ),
                      );
                    } else if (msg.method === "test/r10_no_elevate") {
                      captured.noElevate = msg.params as Record<string, unknown>;
                    }
                  }),
                ),
              );
              yield* handle.kill();
              return { captured, outgoingConfigIds };
            }),
          );

          expect(out.outgoingConfigIds).toEqual(["mode", "model", "model"]);
          expect((out.captured.autoReady as { writeInAuto: { ok: boolean } }).writeInAuto.ok).toBe(
            true,
          );

          const reset = out.captured.afterReset as {
            writeAfterModelReset: { ok: boolean; errorCode?: string };
            execAfterModelReset: { ok: boolean; errorCode?: string };
          };
          expect(reset.writeAfterModelReset.ok).toBe(false);
          expect(reset.writeAfterModelReset.errorCode).toBe("PERMISSION_DENIED");
          expect(reset.execAfterModelReset.ok).toBe(false);
          expect(reset.execAfterModelReset.errorCode).toBe("PERMISSION_DENIED");

          const noElev = out.captured.noElevate as {
            writeAfterFakeYolo: { ok: boolean; errorCode?: string };
            execAfterFakeYolo: { ok: boolean; errorCode?: string };
          };
          expect(noElev.writeAfterFakeYolo.ok).toBe(false);
          expect(noElev.writeAfterFakeYolo.errorCode).toBe("PERMISSION_DENIED");
          expect(noElev.execAfterFakeYolo.ok).toBe(false);
          expect(noElev.execAfterFakeYolo.errorCode).toBe("PERMISSION_DENIED");
        } finally {
          yield* Effect.promise(() => host.stop());
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );
});
