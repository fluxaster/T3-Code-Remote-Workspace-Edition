import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import type {
  CanUseTool,
  SpawnOptions as ClaudeSpawnOptions,
  SpawnedProcess as ClaudeSpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import {
  resolveProviderRemoteExecutionMode,
  settingsSecretLiteral,
  type ClaudeSettings,
  type RuntimeMode as T3RuntimeMode,
} from "@t3tools/contracts";
import {
  runRemoteClaudeHistory as bundledRunRemoteClaudeHistory,
  type SessionPurpose,
} from "@t3tools/remote-workspace/client";
import * as NodeOS from "node:os";

import {
  acquirePooledRemoteClient,
  decodeRemoteAccessKeyInput,
  getActiveLocalMcpTargetsForDriver,
  getActiveRemoteFilesystemScope,
  resolveRemoteWorkspaceConfig,
  type RemoteClaudeProxyHandleLike,
  type RemoteFilesystemScope,
  type ResolvedRemoteCodexConfig,
} from "./RemoteCodexAppServerClient.ts";

export function isRemoteClaudeSettings(
  settings:
    | (Pick<ClaudeSettings, "remoteWorkspaceUrl"> & { readonly remoteExecutionMode?: string | undefined })
    | null
    | undefined,
): boolean {
  return (
    resolveProviderRemoteExecutionMode(settings) === "remote" &&
    Boolean(settings?.remoteWorkspaceUrl && settings.remoteWorkspaceUrl.trim().length > 0)
  );
}

export function resolveRemoteClaudeConfig(settings: ClaudeSettings): ResolvedRemoteCodexConfig {
  return resolveRemoteWorkspaceConfig(settings, "Claude");
}

function mapRuntimeMode(mode: T3RuntimeMode): "approval-required" | "auto-accept-edits" | "auto" | "full-access" {
  switch (mode) {
    case "full-access":
      return "full-access";
    case "auto-accept-edits":
      return "auto-accept-edits";
    case "auto":
      return "auto";
    default:
      return "approval-required";
  }
}

export interface RemoteClaudeProbeResult {
  readonly available: boolean;
  readonly proxyEnforced: boolean;
  readonly hostName: string;
  readonly reason?: string;
}

/**
 * Probes the Remote Workspace Host for Claude availability & egress verification
 * WITHOUT requiring a local `claude` CLI binary on Client B!
 */
export async function probeRemoteClaudeHost(
  settings: ClaudeSettings,
): Promise<RemoteClaudeProbeResult> {
  const cfg = resolveRemoteClaudeConfig(settings);
  const pooled = await acquirePooledRemoteClient(cfg);
  try {
    const caps = pooled.entry.client.capabilities;
    const claudeEngine = caps?.engines?.find((e) => e.kind === "claude");
    return {
      available: Boolean(claudeEngine?.available),
      proxyEnforced: Boolean(claudeEngine?.proxyEnforced),
      hostName: pooled.entry.client.remoteHostName || cfg.serverUrl,
      ...(claudeEngine?.reason ? { reason: claudeEngine.reason } : {}),
    };
  } finally {
    pooled.release();
  }
}

/**
 * Virtual `SpawnedProcess` for `@anthropic-ai/claude-agent-sdk`'s `spawnClaudeCodeProcess` hook!
 * Reuses 100% of T3's 18k-line `ClaudeAdapter` while executing the official Claude CLI
 * inside the remote host's egress-gated `ClaudeProxySession` and routing all file/Git/shell tools
 * back to this Windows computer's `LocalWorkspaceBridge`.
 */
export function createRemoteClaudeSpawnProcess(input: {
  readonly settings: ClaudeSettings;
  readonly threadId: string;
  readonly runtimeMode: T3RuntimeMode;
  readonly filesystemScope?: RemoteFilesystemScope;
  readonly purpose?: SessionPurpose;
  readonly allowWorkspaceTools?: boolean;
  readonly cwd: string;
  readonly extraRoots?: ReadonlyArray<string>;
  readonly attachmentsDir?: string;
  readonly t3McpTargets?: Record<string, { url: string; headers?: Record<string, string> }>;
  readonly canUseTool?: CanUseTool;
  readonly stderr?: (data: string) => void;
}): (spawnOptions: ClaudeSpawnOptions) => ClaudeSpawnedProcess {
  return (spawnOptions: ClaudeSpawnOptions): ClaudeSpawnedProcess => {
    const emitter = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();

    let killed = false;
    let exited = false;
    let exitCode: number | null = null;
    let signalCode: NodeJS.Signals | null = null;
    let proxy: RemoteClaudeProxyHandleLike | null = null;
    let releasePool: (() => void) | null = null;
    let unregisterApproval: (() => void) | null = null;
    let stdinEnded = false;
    const bufferedLines: string[] = [];
    let stdinPartial = "";

    const emitExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited) return;
      exited = true;
      exitCode = code;
      signalCode = signal;
      stdout.end();
      const unreg = unregisterApproval;
      unregisterApproval = null;
      unreg?.();
      const rel = releasePool;
      releasePool = null;
      rel?.();
      emitter.emit("exit", code, signal);
    };

    const flushLine = (line: string) => {
      if (exited || killed) return;
      if (proxy) {
        proxy.writeLine(line);
      } else {
        bufferedLines.push(line);
      }
    };

    stdin.setEncoding("utf8");
    stdin.on("data", (chunk: string) => {
      stdinPartial += chunk;
      let idx = stdinPartial.indexOf("\n");
      while (idx >= 0) {
        const line = stdinPartial.slice(0, idx).replace(/\r$/, "");
        stdinPartial = stdinPartial.slice(idx + 1);
        if (line.length > 0) flushLine(line);
        idx = stdinPartial.indexOf("\n");
      }
    });
    stdin.on("end", () => {
      if (stdinPartial.trim().length > 0) {
        flushLine(stdinPartial.replace(/\r$/, ""));
        stdinPartial = "";
      }
      stdinEnded = true;
      proxy?.endStdin();
    });

    const closeRemote = (sig: NodeJS.Signals = "SIGTERM") => {
      if (killed) return true;
      killed = true;
      signalCode = sig;
      const p = proxy;
      proxy = null;
      if (p) {
        void p.close(false).finally(() => emitExit(null, sig));
      } else {
        emitExit(null, sig);
      }
      return true;
    };

    if (spawnOptions.signal) {
      if (spawnOptions.signal.aborted) {
        queueMicrotask(() => closeRemote("SIGTERM"));
      } else {
        spawnOptions.signal.addEventListener("abort", () => closeRemote("SIGTERM"), { once: true });
      }
    }

    // Boot remote Claude proxy asynchronously while buffering any early SDK stdin lines
    void (async () => {
      try {
        const cfg = resolveRemoteClaudeConfig(input.settings);
        const pooled = await acquirePooledRemoteClient(cfg);
        if (killed || exited) {
          pooled.release();
          return;
        }
        releasePool = pooled.release;
        // Bridge local LocalWorkspaceBridge approval gates directly into T3's native Claude `canUseTool` UI!
        if (input.canUseTool) {
          const canUseToolFn = input.canUseTool;
          const handler = async (req: {
            threadId: string;
            leaseId: string;
            workspaceDir: string;
            tool: string;
            args: Record<string, unknown>;
            clientDisplayPath?: string;
            subagentThreadId?: string;
            signal: AbortSignal;
          }): Promise<"accept" | "acceptForSession" | "decline"> => {
            if (req.signal.aborted || exited || killed) return "decline";
            try {
              const toolUseID = `local_claude_appr_${NodeCrypto.randomBytes(6).toString("hex")}`;
              const res = await canUseToolFn(
                `mcp__workspace__${req.tool}`,
                {
                  ...req.args,
                  ...(req.clientDisplayPath ? { clientPath: req.clientDisplayPath } : {}),
                  workspaceDir: req.workspaceDir,
                },
                {
                  requestId: toolUseID,
                  signal: req.signal,
                  toolUseID,
                  ...(req.subagentThreadId ? { agentID: req.subagentThreadId } : {}),
                },
              );
              if (!res || res.behavior !== "allow") return "decline";
              if (
                "updatedPermissions" in res &&
                Array.isArray(res.updatedPermissions) &&
                res.updatedPermissions.length > 0
              ) {
                return "acceptForSession";
              }
              return "accept";
            } catch {
              return "decline";
            }
          };
          pooled.entry.approvalHandlersByThread.set(input.threadId, handler);
          unregisterApproval = () => {
            if (pooled.entry.approvalHandlersByThread.get(input.threadId) === handler) {
              pooled.entry.approvalHandlersByThread.delete(input.threadId);
            }
          };
        }
        const extraRootEntries: Array<{ id: string; dir: string; readOnly?: boolean }> = (
          input.extraRoots ?? []
        ).map((dir, i) => ({
          id: `@extra${i}`,
          dir,
          readOnly: false,
        }));
        if (input.attachmentsDir) {
          try {
            NodeFS.mkdirSync(input.attachmentsDir, { recursive: true });
            extraRootEntries.push({
              id: "@attachments",
              dir: input.attachmentsDir,
              readOnly: true,
            });
          } catch {
            // ignore if attachment dir cannot be prepared
          }
        }
        const accountId = input.settings.remoteAccountId?.trim() || undefined;
        const sessionPurpose: SessionPurpose = input.purpose ?? "chat";
        const localMcpTargets =
          sessionPurpose === "chat" ? getActiveLocalMcpTargetsForDriver("claudeAgent") : {};
        const opened = await pooled.entry.client.openClaudeProxy({
          threadId: input.threadId,
          primaryDir: input.cwd || spawnOptions.cwd || process.cwd(),
          extraRoots: extraRootEntries,
          ...(accountId ? { accountId } : {}),
          runtimeMode: mapRuntimeMode(input.runtimeMode),
          filesystemScope: input.filesystemScope ?? getActiveRemoteFilesystemScope(),
          purpose: sessionPurpose,
          ...(input.allowWorkspaceTools !== undefined
            ? { allowWorkspaceTools: input.allowWorkspaceTools }
            : {}),
          requestedArgs: spawnOptions.args,
          ...(sessionPurpose === "chat" && input.t3McpTargets && Object.keys(input.t3McpTargets).length > 0
            ? { t3McpTargets: input.t3McpTargets }
            : {}),
          ...(Object.keys(localMcpTargets).length > 0 ? { localMcpTargets } : {}),
        });
        if (killed || exited) {
          await opened.close(false).catch(() => {});
          return;
        }
        proxy = opened;
        opened.onStdoutLine((line) => {
          if (!exited) stdout.write(`${line}\n`, "utf8");
        });
        opened.onStderrLine((line) => {
          input.stderr?.(`${line}\n`);
        });
        opened.onTerminated((info) => {
          if (info.reason) input.stderr?.(`${info.reason}\n`);
          emitExit(info.code, null);
        });
        for (const pending of bufferedLines.splice(0)) {
          opened.writeLine(pending);
        }
        if (stdinEnded) {
          opened.endStdin();
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        input.stderr?.(`[RemoteClaude] ${error.message}\n`);
        if (!exited) {
          emitter.emit("error", error);
          emitExit(1, null);
        }
      }
    })();

    // Preserve live property getters via Object.defineProperties (Object.assign evaluates getters once! Fixes P1-06!)
    Object.defineProperties(emitter, {
      stdin: { value: stdin, enumerable: true },
      stdout: { value: stdout, enumerable: true },
      killed: { get: () => killed, enumerable: true },
      exitCode: { get: () => exitCode, enumerable: true },
      signalCode: { get: () => signalCode, enumerable: true },
      kill: { value: (sig?: NodeJS.Signals) => closeRemote(sig ?? "SIGTERM"), enumerable: true },
    });
    return emitter as unknown as ClaudeSpawnedProcess;
  };
}

/**
 * Runs a one-shot Claude text-generation command on the Remote Workspace Host using
 * `purpose: "text-generation"` (strict 99 egress, ephemeral sandbox, zero chat MCPs/skills).
 */
export async function runRemoteClaudeTextGeneration(input: {
  readonly settings: ClaudeSettings;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin: string;
  readonly allowWorkspaceTools: boolean;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  const cfg = resolveRemoteClaudeConfig(input.settings);
  const pooled = await acquirePooledRemoteClient(cfg);
  let proxy: RemoteClaudeProxyHandleLike | null = null;
  const onAbort = () => {
    const p = proxy;
    proxy = null;
    if (p) void p.close(false).catch(() => {});
  };
  try {
    if (input.signal?.aborted) {
      throw new Error("Remote Claude text generation cancelled");
    }
    input.signal?.addEventListener("abort", onAbort, { once: true });
    const accountId = input.settings.remoteAccountId?.trim() || undefined;
    const opened = await pooled.entry.client.openClaudeProxy({
      threadId: `tg_claude_${NodeCrypto.randomBytes(6).toString("hex")}`,
      primaryDir: input.cwd || process.cwd(),
      ...(accountId ? { accountId } : {}),
      runtimeMode: "approval-required",
      filesystemScope: getActiveRemoteFilesystemScope(),
      purpose: "text-generation",
      allowWorkspaceTools: input.allowWorkspaceTools,
      autoDiscoverInstructions: false,
      requestedArgs: [...input.args],
    });
    if (input.signal?.aborted) {
      await opened.close(false).catch(() => {});
      throw new Error("Remote Claude text generation cancelled");
    }
    proxy = opened;
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    return await new Promise<{ stdout: string; stderr: string; exitCode: number }>(
      (resolve, reject) => {
        let settled = false;
        const finish = (code: number | null, reason?: string) => {
          if (settled) return;
          settled = true;
          if (input.signal?.aborted) {
            reject(new Error("Remote Claude text generation cancelled"));
            return;
          }
          if (reason) stderrLines.push(reason);
          resolve({
            stdout: stdoutLines.join("\n"),
            stderr: stderrLines.join("\n"),
            exitCode: code ?? 1,
          });
        };
        opened.onStdoutLine((line) => stdoutLines.push(line));
        opened.onStderrLine((line) => stderrLines.push(line));
        opened.onTerminated((info) => finish(info.code, info.reason));
        const payloadLines = input.stdin.split(/\r?\n/);
        for (const l of payloadLines) {
          opened.writeLine(l);
        }
        opened.endStdin();
      },
    );
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    const p = proxy;
    proxy = null;
    if (p) await p.close(false).catch(() => {});
    pooled.release();
  }
}

/**
 * Executes Claude native history read / fork operations directly against the Remote Workspace Host
 * (`POST /api/sync/claude-history`) so native forks and resume checks never read the local disk (P1-02).
 */
export async function runRemoteClaudeHistoryOp(
  settings: ClaudeSettings,
  stateDir: string | undefined,
  input: {
    readonly method: "getSessionMessages" | "getSubagentMessages" | "forkSession";
    readonly sessionId: string;
    readonly options?: Record<string, unknown> | undefined;
  },
): Promise<unknown> {
  const cfg = resolveRemoteClaudeConfig(settings);
  const rawSecret = settingsSecretLiteral(settings.remotePairingToken).trim();
  const decoded = decodeRemoteAccessKeyInput(rawSecret, settings.remoteDeviceId, stateDir);
  const accessKey = decoded?.kind === "api-key" ? decoded.token : rawSecret;
  const accountId = settings.remoteAccountId?.trim().toLowerCase() || undefined;
  return bundledRunRemoteClaudeHistory(
    {
      serverUrl: cfg.serverUrl,
      accessKey,
      clientId: cfg.deviceId,
      deviceName: NodeOS.hostname(),
    },
    {
      method: input.method,
      sessionId: input.sessionId,
      ...(accountId ? { accountId } : {}),
      ...(input.options ? { options: input.options } : {}),
    },
  );
}
