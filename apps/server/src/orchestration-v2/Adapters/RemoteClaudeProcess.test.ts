import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { pathToFileURL } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { checkClaudeProviderStatus } from "../../provider/ClaudeProvider.ts";
import {
  createRemoteClaudeSpawnProcess,
  isRemoteClaudeSettings,
} from "./RemoteClaudeProcess.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      NodeFs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

async function loadRemoteHostRuntime() {
  const siblingDist = NodePath.resolve(
    process.cwd(),
    "..",
    "..",
    "..",
    "t3-remote-workspace",
    "dist",
    "index.js",
  );
  return (await import(pathToFileURL(siblingDist).href)) as {
    DeviceRegistry: new (path?: string) => {
      pairDevice(id: string, name: string): { deviceId: string; token: string };
    };
    RemoteWorkspaceHost: new (opts: Record<string, unknown>) => {
      url: string;
      start(): Promise<void>;
      stop(): Promise<void>;
    };
  };
}

describe("Native T3 RemoteClaudeProcess Integration (Egress-Gated)", () => {
  it("reports locked warning when egress is unverified, and ready + streams NDJSON over spawnClaudeCodeProcess with ZERO local claude CLI when egress is verified", async () => {
    const { DeviceRegistry, RemoteWorkspaceHost } = await loadRemoteHostRuntime();
    const dataDir = makeTempDir("t3-remote-claude-data-");
    const authDir = makeTempDir("t3-remote-claude-auth-");
    const fakeBinDir = makeTempDir("t3-remote-claude-bin-");
    const wsDir = makeTempDir("t3-remote-claude-ws-");
    NodeFs.writeFileSync(NodePath.join(authDir, "auth.json"), '{"tokens":{}}', "utf8");

    const fakeClaudeJs = NodePath.join(fakeBinDir, "fake-claude.mjs");
    NodeFs.writeFileSync(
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
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", echo: msg }) + "\\n");
  process.exit(0);
});
`,
      "utf8",
    );

    const mcpBridge = NodePath.resolve(
      process.cwd(),
      "..",
      "..",
      "..",
      "t3-remote-workspace",
      "dist",
      "mcp",
      "stdioBridge.js",
    );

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
    await lockedHost.start();
    try {
      const lockedSettings = Schema.decodeSync(ClaudeSettings)({
        enabled: true,
        binaryPath: "/nonexistent/claude-not-installed",
        remoteWorkspaceUrl: lockedHost.url,
        remoteDeviceId: paired.deviceId,
        remotePairingToken: paired.token,
      });
      expect(isRemoteClaudeSettings(lockedSettings)).toBe(true);
      const lockedDraft = await Effect.runPromise(
        Effect.scoped(
          checkClaudeProviderStatus(lockedSettings).pipe(Effect.provide(NodeServices.layer)),
        ),
      );
      expect(lockedDraft.status).toBe("warning");
      expect(lockedDraft.message).toContain("verified egress proxy");
    } finally {
      await lockedHost.stop();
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
    await verifiedHost.start();
    try {
      const settings = Schema.decodeSync(ClaudeSettings)({
        enabled: true,
        binaryPath: "/nonexistent/claude-not-installed",
        remoteWorkspaceUrl: verifiedHost.url,
        remoteDeviceId: paired.deviceId,
        remotePairingToken: paired.token,
      });

      const readyDraft = await Effect.runPromise(
        Effect.scoped(checkClaudeProviderStatus(settings).pipe(Effect.provide(NodeServices.layer))),
      );
      expect(readyDraft.status).toBe("ready");
      expect(readyDraft.auth.status).toBe("authenticated");
      expect(readyDraft.models.length).toBeGreaterThan(0);

      const spawner = createRemoteClaudeSpawnProcess({
        settings,
        threadId: "t3-claude-thr-1",
        runtimeMode: "approval-required",
        cwd: wsDir,
      });

      const child = spawner({
        command: "/nonexistent/claude",
        args: ["--model", "claude-sonnet-4-6", "--add-dir", "/etc/passwd"],
        cwd: wsDir,
        env: {},
        signal: new AbortController().signal,
      });

      const stdoutLines: Array<Record<string, unknown>> = [];
      let partial = "";
      const exited = new Promise<number | null>((resolve) => {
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

      // Write early line immediately (even before async openClaudeProxy finishes — tests buffering!)
      child.stdin.write(`${JSON.stringify({ type: "user", text: "hi remote claude" })}\n`);
      const exitCode = await exited;

      expect(exitCode).toBe(0);
      // Verify live getter preserved via Object.defineProperties (Fixes P1-06!)
      expect(child.exitCode).toBe(0);
      const init = stdoutLines.find((l) => l.type === "system")!;
      expect(init.cwd).toBe(NodePath.resolve(wsDir));
      expect(init.hasHttpProxy).toBe(true);
      expect(init.args as string[]).toContain("--disallowedTools");
      expect(init.args as string[]).not.toContain("/etc/passwd");
      const res = stdoutLines.find((l) => l.type === "result")!;
      expect((res.echo as { text: string }).text).toBe("hi remote claude");
    } finally {
      await verifiedHost.stop();
    }
  }, 20_000);
});
