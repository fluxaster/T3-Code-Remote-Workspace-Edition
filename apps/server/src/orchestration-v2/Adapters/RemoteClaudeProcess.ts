// oxlint-disable effecttsgo/node-builtin-import -- The Claude SDK accepts Node streams and EventEmitter-compatible process handles.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";

import type {
  CanUseTool,
  SpawnOptions as ClaudeSpawnOptions,
  SpawnedProcess as ClaudeSpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import {
  parseAutoCompactWindow,
  settingsSecretLiteral,
  type ClaudeSettings,
  type RuntimeMode as T3RuntimeMode,
} from "@t3tools/contracts";
import {
  discoverLocalHooksForEngine,
  discoverLocalSkillsForEngine,
  runRemoteClaudeHistory as bundledRunRemoteClaudeHistory,
  type SessionPurpose,
} from "@t3tools/remote-workspace/client";
import * as NodeOS from "node:os";

import { resolveRemoteWorkspaceConfig } from "../../remote/remoteWorkspaceConfig.ts";
import {
  approvalCallbackFailure,
  RemoteApprovalError,
} from "../../remote/remoteApprovalOutcome.ts";
import type { UsageAccount } from "@t3tools/provider-core/server/snapshot";
import {
  allowedRemoteDecisions,
  claudeSessionAccount,
  logRemoteHookTruncation,
  mapT3RuntimeMode,
  reportClientFailure,
  type RemoteApprovalHandler,
  type RemoteClaudeMcpTarget,
  type RemoteWorkspaceRuntime,
  type RemoteClaudeProxyHandleLike,
  type RemoteFilesystemScope,
} from "../../remote/remoteWorkspaceRuntime.ts";

export type ClaudePermissionOptions = Parameters<CanUseTool>[2] & {
  readonly allowedDecisions?: ReturnType<typeof allowedRemoteDecisions>;
};

type ClaudePermissionCallback = (
  name: string,
  input: Record<string, unknown>,
  options: ClaudePermissionOptions,
) => ReturnType<CanUseTool>;

export function claudeApprovalHandler(
  canUseTool: ClaudePermissionCallback,
  processSignal: AbortSignal,
): RemoteApprovalHandler {
  return async (req) => {
    const signal = AbortSignal.any([req.signal, processSignal]);
    if (signal.aborted) throw new RemoteApprovalError({ code: "APPROVAL_CANCELLED" });
    const cancelled = Promise.withResolvers<never>();
    const onAbort = () => cancelled.reject(new RemoteApprovalError({ code: "APPROVAL_CANCELLED" }));
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const toolUseID = `local_claude_appr_${NodeCrypto.randomBytes(6).toString("hex")}`;
      const allowedDecisions = allowedRemoteDecisions(req);
      if (!allowedDecisions.length) throw new RemoteApprovalError({ code: "APPROVAL_UNAVAILABLE" });
      const res = await Promise.race([
        cancelled.promise,
        canUseTool(
          `mcp__workspace__${req.tool}`,
          {
            ...req.args,
            ...(req.clientDisplayPath ? { clientPath: req.clientDisplayPath } : {}),
            workspaceDir: req.workspaceDir,
          },
          {
            requestId: toolUseID,
            allowedDecisions,
            signal,
            toolUseID,
            ...(req.subagentThreadId ? { agentID: req.subagentThreadId } : {}),
          },
        ),
      ]);
      if (signal.aborted) throw new RemoteApprovalError({ code: "APPROVAL_CANCELLED" });
      if (res?.behavior === "deny") {
        if (res.decisionClassification === "user_reject") return "decline";
        throw new RemoteApprovalError({
          code: res.interrupt ? "APPROVAL_CANCELLED" : "APPROVAL_UNAVAILABLE",
        });
      }
      if (res?.behavior !== "allow")
        throw new RemoteApprovalError({ code: "APPROVAL_CALLBACK_FAILED" });
      return res.updatedPermissions?.length && allowedDecisions.includes("acceptForSession")
        ? "acceptForSession"
        : "accept";
    } catch (cause) {
      if (signal.aborted) throw new RemoteApprovalError({ code: "APPROVAL_CANCELLED", cause });
      const error = approvalCallbackFailure(cause);
      if (error.code === "APPROVAL_ROUTE_UNAVAILABLE") {
        throw new RemoteApprovalError({ code: "APPROVAL_UNAVAILABLE", cause });
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };
}

/**
 * Virtual `SpawnedProcess` for `@anthropic-ai/claude-agent-sdk`'s `spawnClaudeCodeProcess` hook!
 * Reuses 100% of T3's 18k-line `ClaudeAdapter` while executing the official Claude CLI
 * inside the remote host's egress-gated `ClaudeProxySession` and routing all file/Git/shell tools
 * back to this Windows computer's `LocalWorkspaceBridge`.
 */
export function createRemoteClaudeSpawnProcess(input: {
  readonly remoteWorkspace: RemoteWorkspaceRuntime;
  readonly onCompactWindow?: (value: string | undefined) => void;
  readonly onAccountConfirmed?: (account: UsageAccount | undefined) => Promise<void>;
  readonly settings: ClaudeSettings;
  readonly threadId: string;
  readonly runtimeMode: T3RuntimeMode;
  readonly filesystemScope?: RemoteFilesystemScope;
  readonly purpose?: SessionPurpose;
  readonly allowWorkspaceTools?: boolean;
  readonly cwd: string;
  readonly extraRoots?: ReadonlyArray<string>;
  readonly attachmentsDir?: string;
  readonly t3McpTargets?: Record<string, RemoteClaudeMcpTarget>;
  readonly canUseTool?: ClaudePermissionCallback;
  readonly stderr?: (data: string) => void;
}): (spawnOptions: ClaudeSpawnOptions) => ClaudeSpawnedProcess {
  const runtime = input.remoteWorkspace;
  return (spawnOptions: ClaudeSpawnOptions): ClaudeSpawnedProcess => {
    const emitter = new NodeEvents.EventEmitter();
    const stdin = new NodeStream.PassThrough();
    const stdout = new NodeStream.PassThrough();
    const processLifetime = new AbortController();

    let killed = false;
    let exited = false;
    let exitCode: number | null = null;
    let signalCode: NodeJS.Signals | null = null;
    let proxy: RemoteClaudeProxyHandleLike | null = null;
    let releasePool: (() => void) | null = null;
    const subscriptions: Array<() => void> = [];
    let stdinEnded = false;
    let bufferedLines: string[] | undefined = [];
    let stdinPartial = "";

    let onAbort: (() => void) | null = null;

    const emitExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited) return;
      exited = true;
      processLifetime.abort();
      exitCode = code;
      signalCode = signal;
      // P2-06: Always detach abort listener and clear proxy reference on exit to prevent listener leaks & duplicate closes.
      if (onAbort && spawnOptions.signal) {
        spawnOptions.signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
      proxy = null;
      if (!stdin.destroyed && !stdin.writableEnded) {
        stdin.end();
      }
      stdout.end();
      for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
      const rel = releasePool;
      releasePool = null;
      rel?.();
      emitter.emit("exit", code, signal);
    };

    const flushLine = (line: string) => {
      if (exited || killed) return;
      if (bufferedLines) {
        bufferedLines.push(line);
      } else {
        proxy?.writeLine(line);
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
      if (!bufferedLines) proxy?.endStdin();
    });

    const closeRemote = (sig: NodeJS.Signals = "SIGTERM") => {
      if (killed || exited) return true;
      killed = true;
      processLifetime.abort();
      signalCode = sig;
      if (onAbort && spawnOptions.signal) {
        spawnOptions.signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
      const p = proxy;
      proxy = null;
      if (p) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const closeDone = p
          .close(false)
          .catch((error) => reportClientFailure("Claude shutdown", error));
        const bounded = Promise.race([
          closeDone,
          new Promise<void>((resolve) => {
            // oxlint-disable-next-line effecttsgo/global-timers -- Native Node SpawnedProcess.kill() boundary outside Effect.
            timer = setTimeout(resolve, 1500);
          }),
        ]);
        void bounded.finally(() => {
          if (timer) clearTimeout(timer);
          emitExit(null, sig);
        });
      } else {
        emitExit(null, sig);
      }
      return true;
    };

    if (spawnOptions.signal) {
      if (spawnOptions.signal.aborted) {
        queueMicrotask(() => closeRemote("SIGTERM"));
      } else {
        onAbort = () => closeRemote("SIGTERM");
        spawnOptions.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    // Boot remote Claude proxy asynchronously while buffering any early SDK stdin lines
    void (async () => {
      try {
        const cfg = resolveRemoteWorkspaceConfig(input.settings, "Claude", runtime.stateDir);
        const pooled = await runtime.acquire(cfg, spawnOptions.signal);
        if (killed || exited) {
          pooled.release();
          return;
        }
        releasePool = pooled.release;
        if (input.canUseTool) {
          pooled.registerApproval(
            input.threadId,
            claudeApprovalHandler(input.canUseTool, processLifetime.signal),
          );
        }
        const extraRootEntries: Array<{ id: string; dir: string; readOnly?: boolean }> = (
          input.extraRoots ?? []
        ).map((dir, i) => ({
          id: `@extra${i}`,
          dir,
          readOnly: false,
        }));
        if (input.attachmentsDir) {
          NodeFS.mkdirSync(input.attachmentsDir, { recursive: true });
          extraRootEntries.push({ id: "@attachments", dir: input.attachmentsDir, readOnly: true });
        }
        const accountId = input.settings.remoteAccountId?.trim() || undefined;
        const sessionPurpose: SessionPurpose = input.purpose ?? "chat";
        const localMcpTargets =
          sessionPurpose === "chat" ? runtime.getActiveLocalMcpTargetsForDriver("claudeAgent") : {};
        // The Host interprets K/M suffixes and returns the effective count in the open acknowledgement.
        const autoCompactWindow =
          input.settings.autoCompactWindow.trim() ||
          spawnOptions.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW?.trim();
        // P2-18: Forward allowlisted prompt cache TTL and MCP startup wait flag to remote Claude CLI
        const rawCacheTtl =
          typeof spawnOptions.env?.CLAUDE_CODE_PROMPT_CACHE_TTL === "string"
            ? spawnOptions.env.CLAUDE_CODE_PROMPT_CACHE_TTL.trim().toLowerCase()
            : "";
        const promptCacheTtl: "5m" | "1h" | undefined =
          rawCacheTtl === "5m" || rawCacheTtl === "1h" ? rawCacheTtl : undefined;
        const rawMcpNonblocking =
          typeof spawnOptions.env?.MCP_CONNECTION_NONBLOCKING === "string"
            ? spawnOptions.env.MCP_CONNECTION_NONBLOCKING.trim()
            : "";
        const mcpConnectionNonblocking: "0" | "1" | undefined =
          rawMcpNonblocking === "0" || rawMcpNonblocking === "1" ? rawMcpNonblocking : undefined;
        const primaryDir = input.cwd || spawnOptions.cwd || process.cwd();
        const localSkills =
          sessionPurpose === "chat" && input.settings.remoteSyncLocalSkills !== false
            ? discoverLocalSkillsForEngine("claude", {
                cwd: primaryDir,
                customHome: input.settings.homePath,
                customSkillsDir: input.settings.remoteLocalSkillsPath,
              })
            : [];
        const localHooks =
          sessionPurpose === "chat" && input.settings.remoteBridgeLocalHooks === true
            ? discoverLocalHooksForEngine("claude", {
                cwd: primaryDir,
                customHome: input.settings.homePath,
              })
            : undefined;
        logRemoteHookTruncation("Claude", localHooks?.stats);
        const opened = await pooled.entry.client.openClaudeProxy({
          threadId: input.threadId,
          primaryDir,
          extraRoots: extraRootEntries,
          ...(accountId ? { accountId } : {}),
          runtimeMode: mapT3RuntimeMode(input.runtimeMode),
          filesystemScope: input.filesystemScope ?? runtime.getActiveRemoteFilesystemScope(),
          purpose: sessionPurpose,
          ...(input.allowWorkspaceTools !== undefined
            ? { allowWorkspaceTools: input.allowWorkspaceTools }
            : {}),
          requestedArgs: spawnOptions.args,
          ...(autoCompactWindow ? { autoCompactWindow } : {}),
          ...(promptCacheTtl ? { promptCacheTtl } : {}),
          ...(mcpConnectionNonblocking ? { mcpConnectionNonblocking } : {}),
          ...(sessionPurpose === "chat" &&
          input.t3McpTargets &&
          Object.keys(input.t3McpTargets).length > 0
            ? { t3McpTargets: input.t3McpTargets }
            : {}),
          ...(Object.keys(localMcpTargets).length > 0 ? { localMcpTargets } : {}),
          ...(localSkills.length > 0 ? { localSkills } : {}),
          ...(localHooks && localHooks.descriptors.length > 0 ? { localHooks } : {}),
        });
        if (killed || exited) {
          await opened.close(false);
          return;
        }
        proxy = opened;
        // Account confirmation can still be pending when the Host closes the lease.
        const offTerminated = opened.onTerminated((info) => {
          if (info.reason) input.stderr?.(`${info.reason}\n`);
          // The SDK cannot settle waitForExit on a null exit code unless it killed the process.
          emitExit(info.code ?? (killed ? 0 : 1), null);
        });
        if (exited) {
          offTerminated();
          return;
        }
        subscriptions.push(offTerminated);
        if (input.onAccountConfirmed) {
          await input.onAccountConfirmed(claudeSessionAccount(opened));
          if (killed || exited) return;
        }
        // The client can recompute its request from settings. Only the Host owns this override.
        const effectiveWindow = parseAutoCompactWindow(opened.effectiveAutoCompactWindow);
        input.onCompactWindow?.(effectiveWindow === null ? undefined : String(effectiveWindow));
        subscriptions.push(
          opened.onStdoutLine((line) => {
            if (!exited) stdout.write(`${line}\n`, "utf8");
          }),
        );
        subscriptions.push(
          opened.onStderrLine((line) => {
            input.stderr?.(`${line}\n`);
          }),
        );
        for (const pending of bufferedLines) {
          opened.writeLine(pending);
        }
        bufferedLines = undefined;
        if (stdinEnded) {
          opened.endStdin();
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        input.stderr?.(`[RemoteClaude] ${error.message}\n`);
        if (!exited) {
          if (proxy) {
            void proxy
              .close(false)
              .catch((closeError) => reportClientFailure("Claude shutdown", closeError));
          }
          try {
            if (emitter.listenerCount("error")) emitter.emit("error", error);
            else reportClientFailure("Claude startup", error);
          } finally {
            emitExit(1, null);
          }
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
  readonly remoteWorkspace: RemoteWorkspaceRuntime;
  readonly settings: ClaudeSettings;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin: string;
  readonly allowWorkspaceTools: boolean;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  const runtime = input.remoteWorkspace;
  const cfg = resolveRemoteWorkspaceConfig(input.settings, "Claude", runtime.stateDir);
  const pooled = await runtime.acquire(cfg, input.signal);
  let proxy: RemoteClaudeProxyHandleLike | null = null;
  const subscriptions: Array<() => void> = [];
  let cancel: (() => void) | undefined;
  const onAbort = () => cancel?.();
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
      filesystemScope: runtime.getActiveRemoteFilesystemScope(),
      purpose: "text-generation",
      allowWorkspaceTools: input.allowWorkspaceTools,
      autoDiscoverInstructions: false,
      requestedArgs: [...input.args],
    });
    if (input.signal?.aborted) {
      await opened.close(false);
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
        cancel = () => finish(null);
        subscriptions.push(opened.onStdoutLine((line) => stdoutLines.push(line)));
        subscriptions.push(opened.onStderrLine((line) => stderrLines.push(line)));
        subscriptions.push(opened.onTerminated((info) => finish(info.code, info.reason)));
        if (settled) return;
        const payloadLines = input.stdin.split(/\r?\n/);
        for (const l of payloadLines) {
          opened.writeLine(l);
        }
        opened.endStdin();
      },
    );
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    try {
      for (const unsubscribe of subscriptions) unsubscribe();
      if (proxy) await proxy.close(false);
    } finally {
      pooled.release();
    }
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
  const cfg = resolveRemoteWorkspaceConfig(settings, "Claude", stateDir);
  const accessKey = settingsSecretLiteral(settings.remotePairingToken).trim();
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

export async function runRemoteClaudeHistoryJson(
  ...args: Parameters<typeof runRemoteClaudeHistoryOp>
) {
  return JSON.stringify(await runRemoteClaudeHistoryOp(...args));
}
