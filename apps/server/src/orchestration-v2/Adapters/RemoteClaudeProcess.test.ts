// oxlint-disable effecttsgo/node-builtin-import -- These integration fixtures create executable CLI scripts and inspect their files synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { checkClaudeProviderStatus } from "../../provider/ClaudeProvider.ts";
import { RemoteApprovalError } from "../../remote/remoteApprovalOutcome.ts";
import { isRemoteExecution } from "../../remote/remoteExecutionPolicy.ts";
import { createRemoteClaudeSpawnProcess } from "./RemoteClaudeProcess.ts";
import {
  loadRemoteHostRuntime,
  resolveRemoteWorkspaceMcpBridgePath,
} from "./remoteWorkspaceTestHost.ts";

import {
  claudeSessionAccount,
  makeRemoteWorkspaceRuntime,
  makeScopedRemoteWorkspaceRuntime,
  remoteLimitsFromSnapshot,
  type RemoteApprovalHandler,
  type RemoteClaudeMcpTarget,
  type RemoteClaudeProxyHandleLike,
} from "../../remote/remoteWorkspaceRuntime.ts";
import { resolveUsageLimitsAfterProbe } from "@t3tools/provider-core/server/usageLimits";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Native T3 RemoteClaudeProcess Integration (Egress-Gated)", () => {
  it("passes per-route timeouts, separates errors from refusals and interrupts a waiting callback on exit", async () => {
    const opened = Promise.withResolvers<void>();
    const confirmed = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<AbortSignal>();
    const answer = Promise.withResolvers<Awaited<ReturnType<CanUseTool>>>();
    let approve!: RemoteApprovalHandler;
    let terminate!: Parameters<RemoteClaudeProxyHandleLike["onTerminated"]>[0];
    let targets: Record<string, RemoteClaudeMcpTarget> | undefined;
    class LocalClient {
      readonly isConnected = true;
      constructor(options: { onApprovalRequired: RemoteApprovalHandler }) {
        approve = options.onApprovalRequired;
      }
      async openClaudeProxy(input: { t3McpTargets?: Record<string, RemoteClaudeMcpTarget> }) {
        targets = input.t3McpTargets;
        return {
          onStdoutLine: () => () => {},
          onStderrLine: () => () => {},
          onTerminated(listener: typeof terminate) {
            terminate = listener;
            opened.resolve();
            return () => {};
          },
          close: async () => {},
        };
      }
      async disconnect() {}
    }
    const runtime = makeRemoteWorkspaceRuntime(undefined, async () => ({
      RemoteWorkspaceClient: LocalClient as never,
    }));
    const settings = decodeClaudeSettings({
      enabled: true,
      remoteWorkspaceUrl: "ws://127.0.0.1:19876/ws",
      remoteDeviceId: "fixture",
      remotePairingToken: "test",
      remoteSyncLocalSkills: false,
    });
    const url = "http://127.0.0.1:19876/mcp";
    const spawn = createRemoteClaudeSpawnProcess({
      remoteWorkspace: runtime,
      settings,
      onAccountConfirmed: () => confirmed.promise,
      cwd: ".",
      threadId: "thread",
      runtimeMode: "approval-required",
      t3McpTargets: {
        "t3-code": { url, timeout: 3_900_000 },
        "t3-code-direct": { url, timeout: 12_345 },
      },
      canUseTool: async (_name, args, options) => {
        if (args.action === "error") throw new Error("callback failed");
        if (args.action === "route")
          throw new RemoteApprovalError({ code: "APPROVAL_ROUTE_UNAVAILABLE" });
        if (args.action === "decline")
          return { behavior: "deny", message: "no", decisionClassification: "user_reject" };
        if (args.action === "deny" || args.action === "cancel")
          return { behavior: "deny", message: "no", interrupt: args.action === "cancel" };
        if (args.action === "choices") {
          expect(options.allowedDecisions).toEqual(["accept", "decline"]);
          expect(args).not.toHaveProperty("allowedDecisions");
          return { behavior: "allow" };
        }
        if (args.action === "missing") return null;
        waiting.resolve(options.signal);
        return answer.promise;
      },
    });
    const process = spawn({
      command: "claude",
      env: {},
      cwd: ".",
      signal: new AbortController().signal,
      args: [],
    });
    process.once("error", opened.reject);
    try {
      await opened.promise;
      expect(targets).toEqual({
        "t3-code": { url, timeout: 3_900_000 },
        "t3-code-direct": { url, timeout: 12_345 },
      });
      const ask = (action: string) =>
        approve({
          threadId: "thread",
          leaseId: "lease",
          workspaceDir: ".",
          tool: "workspace_exec",
          args: { action },
          allowedDecisions: action === "empty" ? [] : ["accept", "decline"],
          signal: new AbortController().signal,
        });
      await expect(ask("error")).rejects.toMatchObject({ code: "APPROVAL_CALLBACK_FAILED" });
      await expect(ask("missing")).rejects.toMatchObject({ code: "APPROVAL_CALLBACK_FAILED" });
      await expect(ask("choices")).resolves.toBe("accept");
      await expect(ask("decline")).resolves.toBe("decline");
      await expect(ask("deny")).rejects.toMatchObject({ code: "APPROVAL_UNAVAILABLE" });
      await expect(ask("route")).rejects.toMatchObject({ code: "APPROVAL_UNAVAILABLE" });
      await expect(ask("empty")).rejects.toMatchObject({ code: "APPROVAL_UNAVAILABLE" });
      await expect(ask("cancel")).rejects.toMatchObject({ code: "APPROVAL_CANCELLED" });
      const cancelled = expect(ask("pending")).rejects.toMatchObject({
        code: "APPROVAL_CANCELLED",
      });
      const signal = await waiting.promise;
      terminate({ code: 1, reason: "closed" });
      await cancelled;
      expect(signal.aborted).toBe(true);
      expect(process.exitCode).toBe(1);
      answer.resolve({ behavior: "allow" });
    } finally {
      confirmed.resolve();
      process.kill("SIGTERM");
      await runtime.close();
    }
  });

  it.live(
    "reports locked warning when egress is unverified, and ready + streams NDJSON over spawnClaudeCodeProcess with ZERO local claude CLI when egress is verified",
    () =>
      Effect.gen(function* () {
        const { DeviceRegistry, RemoteWorkspaceHost } =
          yield* Effect.promise(loadRemoteHostRuntime);
        const dataDir = makeTempDir("t3-remote-claude-data-");
        const authDir = makeTempDir("t3-remote-claude-auth-");
        const fakeBinDir = makeTempDir("t3-remote-claude-bin-");
        const wsDir = makeTempDir("t3-remote-claude-ws-");
        NodeFS.writeFileSync(NodePath.join(authDir, "auth.json"), '{"tokens":{}}', "utf8");

        const fakeClaudeJs = NodePath.join(fakeBinDir, "fake-claude.mjs");
        NodeFS.writeFileSync(
          fakeClaudeJs,
          `
import * as readline from "node:readline";
const args = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin });
process.stdout.write(JSON.stringify({
  type: "system",
  subtype: "init",
  cwd: process.cwd(),
  args,
  hasHttpProxy: Boolean(process.env.HTTP_PROXY),
}) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request.subtype === "apply_flag_settings") {
    process.stdout.write(JSON.stringify({ type: "control_response", timeout: msg.request.settings.env.MCP_TOOL_TIMEOUT }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", echo: msg }) + "\\n");
  process.exit(0);
});
`,
          "utf8",
        );

        const mcpBridge = resolveRemoteWorkspaceMcpBridgePath();

        const registry = new DeviceRegistry(NodePath.join(dataDir, "devices.json"));
        const paired = registry.pairDevice("school-claude-win11", "School PC B Claude");

        // 1) Host WITHOUT strict verified egress -> checkClaudeProviderStatus MUST report warning (locked)
        const lockedHost = new RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry,
          codexAuthSourceDir: authDir,
          claudeExecutable: fakeClaudeJs,
          mcpBridgeScriptPath: mcpBridge,
        });
        yield* Effect.promise(() => lockedHost.start());
        try {
          const lockedSettings = decodeClaudeSettings({
            enabled: true,
            binaryPath: "/nonexistent/claude-not-installed",
            remoteWorkspaceUrl: lockedHost.url,
            remoteDeviceId: paired.deviceId,
            remotePairingToken: paired.token,
          });
          expect(isRemoteExecution(lockedSettings)).toBe(true);
          const lockedDraft = yield* Effect.scoped(
            checkClaudeProviderStatus(lockedSettings).pipe(Effect.provide(NodeServices.layer)),
          );
          expect(lockedDraft.status).toBe("warning");
          expect(lockedDraft.message).toContain("verified egress proxy");
        } finally {
          yield* Effect.promise(() => lockedHost.stop());
        }

        // 2) Host WITH strict verified egress -> ready + full virtual SpawnedProcess streaming!
        const verifiedHost = new RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry,
          codexAuthSourceDir: authDir,
          claudeExecutable: fakeClaudeJs,
          egressProxyUrl: "http://127.0.0.1:17890",
          requireExitIp: "203.0.113.10",
          egressVerifier: async () => "203.0.113.10",
          mcpBridgeScriptPath: mcpBridge,
        });
        yield* Effect.promise(() => verifiedHost.start());
        try {
          const settings = decodeClaudeSettings({
            enabled: true,
            binaryPath: "/nonexistent/claude-not-installed",
            remoteWorkspaceUrl: verifiedHost.url,
            remoteDeviceId: paired.deviceId,
            remotePairingToken: paired.token,
          });

          const readyDraft = yield* Effect.scoped(
            checkClaudeProviderStatus(settings).pipe(Effect.provide(NodeServices.layer)),
          );
          expect(readyDraft.status).toBe("ready");
          expect(readyDraft.auth.status).toBe("authenticated");
          expect(readyDraft.models.length).toBeGreaterThan(0);

          let effectiveWindow: string | undefined;
          let confirmedProfile: string | undefined;
          const spawner = createRemoteClaudeSpawnProcess({
            onAccountConfirmed: async (account) => {
              confirmedProfile = account?.remoteAccountFingerprint;
            },
            onCompactWindow: (value) => {
              effectiveWindow = value;
            },
            remoteWorkspace: yield* makeScopedRemoteWorkspaceRuntime(dataDir),
            settings,
            threadId: "t3-claude-thr-1",
            runtimeMode: "approval-required",
            cwd: wsDir,
          });

          const child = spawner({
            command: "/nonexistent/claude",
            args: ["--model", "claude-sonnet-4-6", "--add-dir", "/etc/passwd"],
            cwd: wsDir,
            env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "0.75M" },
            signal: yield* Effect.abortSignal,
          });

          const stdoutLines: Array<Record<string, unknown>> = [];
          let partial = "";
          const exited = new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.stdout.on("data", (chunk: Buffer | string) => {
              partial += chunk.toString();
              let idx = partial.indexOf("\n");
              while (idx >= 0) {
                const line = partial.slice(0, idx).trim();
                partial = partial.slice(idx + 1);
                if (line) stdoutLines.push(JSON.parse(line) as Record<string, unknown>);
                idx = partial.indexOf("\n");
              }
            });
            child.once("exit", (code) => resolve(code));
          });

          child.stdin.write(
            `${JSON.stringify({
              type: "control_request",
              request_id: "mcp-timeout",
              request: {
                subtype: "apply_flag_settings",
                settings: { env: { MCP_TOOL_TIMEOUT: "3900000" } },
              },
            })}\n`,
          );
          child.stdin.write(`${JSON.stringify({ type: "user", text: "hi remote claude" })}\n`);
          const exitCode = yield* Effect.promise(() => exited);

          expect(exitCode).toBe(0);
          expect(effectiveWindow).toBe("750000");
          expect(confirmedProfile).toBe(
            claudeSessionAccount({ resolvedAccountId: "default" })!.remoteAccountFingerprint,
          );
          // Verify live getter preserved via Object.defineProperties (Fixes P1-06!)
          expect(child.exitCode).toBe(0);
          const init = stdoutLines.find((l) => l.type === "system")!;
          expect(init.cwd).toBe(NodePath.resolve(wsDir));
          expect(init.hasHttpProxy).toBe(true);
          expect(init.args as string[]).toContain("--disallowedTools");
          expect(init.args as string[]).not.toContain("/etc/passwd");
          expect(stdoutLines.find((line) => line.type === "control_response")?.timeout).toBe(
            "3900000",
          );
          const res = stdoutLines.find((l) => l.type === "result")!;
          expect((res.echo as { text: string }).text).toBe("hi remote claude");
        } finally {
          yield* Effect.promise(() => verifiedHost.stop());
        }
      }),
  );

  it.live(
    "emits a localizable [remote_host_unreachable] reason code with preserved technical detail when host is unreachable (P2-26)",
    () =>
      Effect.gen(function* () {
        const settings = decodeClaudeSettings({
          enabled: true,
          binaryPath: "/nonexistent/claude-not-installed",
          remoteWorkspaceUrl: "http://127.0.0.1:1",
          remoteDeviceId: "unreachable-device",
          remotePairingToken: "unreachable-token",
        });
        const draft = yield* Effect.scoped(
          checkClaudeProviderStatus(settings).pipe(Effect.provide(NodeServices.layer)),
        );
        expect(draft.status).toBe("error");
        expect(draft.message).toMatch(/^\[remote_host_unreachable\]\s+\S/);
        expect(draft.message).not.toContain("Remote Workspace Host unreachable:");
      }),
  );

  it("propagates an idle reset without treating a genuine probe failure as a reset", () => {
    const checkedAt = "2026-12-25T10:00:00.000Z";
    const resetsAt = "2026-12-25T11:00:00.000Z";
    const identity = { engine: "claude" as const, accountId: "work", checkedAt };
    const weekly = {
      id: "seven_day",
      kind: "weekly" as const,
      label: "Weekly",
      usedPercent: 64,
      resetsAt: "2026-12-31T10:00:00.000Z",
    };
    const published = remoteLimitsFromSnapshot({
      ...identity,
      windows: [
        { id: "five_hour", kind: "session", label: "Session", usedPercent: 100, resetsAt },
        weekly,
      ],
    }).usageLimits;
    const probe = (unavailableReason: string, unavailableMessage: string) =>
      resolveUsageLimitsAfterProbe({
        published,
        probed: remoteLimitsFromSnapshot({
          ...identity,
          windows: [],
          unavailableReason,
          unavailableMessage,
        }).usageLimits,
        now: Date.parse(resetsAt),
      });
    for (const reason of ["unavailable", "resetPending"]) {
      const reset = probe(
        reason,
        "Quota window reset while idle; refresh or start a turn to fetch updated limits.",
      );
      expect(reset?.unavailable?.reason).toBe("resetPending");
      expect(reset?.windows).toEqual([weekly]);
    }
    const failure = probe("unavailable", "Provider did not supply quota data");
    expect(failure?.unavailable?.reason).toBe("probeFailed");
    expect(failure?.windows).toEqual([weekly]);
  });

  it("turns legacy Host login notices into the same localizable state as unauthenticated", () => {
    for (const unavailableReason of ["unavailable", "unauthenticated"]) {
      const { usageLimits } = remoteLimitsFromSnapshot({
        engine: "agy",
        accountId: "work",
        checkedAt: "2026-12-25T10:00:00.000Z",
        windows: [],
        unavailableReason,
        unavailableMessage: "Antigravity account is not signed in on Remote Host.",
      });
      expect(usageLimits.unavailable).toEqual({
        reason: "unsupported",
        remoteSignInRequired: true,
      });
    }
  });

  it.effect(
    "routes manual Claude limits through the runtime state directory and reports failures",
    () =>
      Effect.gen(function* () {
        const stateDir = makeTempDir("t3-state-");
        const calls: Array<[string, string | undefined, boolean | undefined]> = [];
        const runtime = makeRemoteWorkspaceRuntime(
          stateDir,
          undefined,
          async (_, engine, dir, fresh) => {
            calls.push([engine, dir, fresh]);
            if (fresh) throw new Error("remote limits timed out");
            return {
              email: "test@example.com",
              usageLimits: {
                checkedAt: "2026-12-26T10:00:00.000Z",
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 0 }],
              },
            };
          },
        );
        yield* Effect.addFinalizer(() => Effect.promise(runtime.close));
        const settings = decodeClaudeSettings({ enabled: true });
        const read = yield* runtime.readLimits(settings, "claude");
        expect(read.usageLimits.windows).toHaveLength(1);
        const failed = yield* runtime.readLimits(settings, "claude", { fresh: true });
        expect(failed.usageLimits.unavailable?.reason).toBe("probeFailed");
        expect(failed.usageLimits.unavailable?.message).toContain("remote limits timed out");
        expect(calls).toEqual([
          ["claude", stateDir, false],
          ["claude", stateDir, true],
        ]);
      }),
  );

  it.live(
    "emits non-zero exit code 1 (never null,null) when remote host restarts and expires an active Claude lease",
    () =>
      Effect.gen(function* () {
        const { DeviceRegistry, RemoteWorkspaceHost } =
          yield* Effect.promise(loadRemoteHostRuntime);
        const dataDir = makeTempDir("t3-remote-claude-restart-data-");
        const authDir = makeTempDir("t3-remote-claude-restart-auth-");
        const fakeBinDir = makeTempDir("t3-remote-claude-restart-bin-");
        const wsDir = makeTempDir("t3-remote-claude-restart-ws-");
        const stateDir = makeTempDir("t3-remote-claude-restart-state-");
        NodeFS.writeFileSync(NodePath.join(authDir, "auth.json"), '{"tokens":{}}', "utf8");

        const fakeClaudeJs = NodePath.join(fakeBinDir, "fake-claude-hang.mjs");
        NodeFS.writeFileSync(
          fakeClaudeJs,
          `
process.stdout.write(JSON.stringify({ type: "system", subtype: "init" }) + "\\n");
setInterval(() => {}, 60000);
`,
          "utf8",
        );

        const mcpBridge = resolveRemoteWorkspaceMcpBridgePath();
        const registry = new DeviceRegistry(NodePath.join(dataDir, "devices.json"));
        const paired = registry.pairDevice("restart-test-win11", "Restart Test PC");

        const host1 = new RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry,
          codexAuthSourceDir: authDir,
          claudeExecutable: fakeClaudeJs,
          claudeProxyVerified: true,
          allowDirectEgress: true,
          mcpBridgeScriptPath: mcpBridge,
        });
        yield* Effect.promise(() => host1.start());
        const port = Number(new URL(host1.url).port);

        const runtime = makeRemoteWorkspaceRuntime(stateDir);
        const settings = decodeClaudeSettings({
          enabled: true,
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: host1.url,
          remoteDeviceId: paired.deviceId,
          remotePairingToken: paired.token,
        });

        let host2: InstanceType<typeof RemoteWorkspaceHost> | undefined;
        try {
          const spawnFn = createRemoteClaudeSpawnProcess({
            remoteWorkspace: runtime,
            settings,
            threadId: "thread-restart-deadlock-test",
            runtimeMode: "full-access",
            cwd: wsDir,
          });
          const proc = spawnFn({
            command: "claude",
            args: ["--output-format", "stream-json"],
            cwd: wsDir,
            env: {},
            signal: AbortSignal.timeout(30_000),
          });

          const firstLine = yield* Effect.promise(
            () =>
              new Promise<string>((resolve) => {
                proc.stdout.once("data", (buf: Buffer) => resolve(buf.toString("utf8")));
              }),
          );
          expect(firstLine).toContain('"subtype":"init"');

          const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
            (resolve) => {
              proc.once("exit", (code, signal) => resolve({ code, signal }));
            },
          );

          // Simulate 107 host restart on the exact same port (fresh host has no memory of the old lease!)
          yield* Effect.promise(() => host1.stop());
          const restartedHost = new RemoteWorkspaceHost({
            host: "127.0.0.1",
            port,
            dataDir,
            registry,
            codexAuthSourceDir: authDir,
            claudeExecutable: fakeClaudeJs,
            claudeProxyVerified: true,
            allowDirectEgress: true,
            mcpBridgeScriptPath: mcpBridge,
          });
          host2 = restartedHost;
          yield* Effect.promise(() => restartedHost.start());

          const exitInfo = yield* Effect.promise(() => exitPromise);
          // Must be non-zero (1), NEVER (null, null) which deadlocks Claude Agent SDK's waitForExit()!
          expect(exitInfo.code).toBe(1);
          expect(exitInfo.signal).toBeNull();
          expect(proc.exitCode).toBe(1);
        } finally {
          yield* Effect.promise(runtime.close);
          if (host2) {
            const toStop = host2;
            yield* Effect.promise(() => toStop.stop());
          } else {
            yield* Effect.promise(() => host1.stop().catch(() => {}));
          }
        }
      }),
  );
});
