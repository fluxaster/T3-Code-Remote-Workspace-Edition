import { optionalFields } from "../optionalFields.ts";
import { buildRemoteWorkspacePrompt, mergeClaudePrompt } from "./claudeWorkspacePrompt.ts";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ClaudeDiagnostics } from "./claudeDiagnostics.ts";
import { guardChildPipes } from "./childPipes.ts";
import { spawn, type ChildProcess } from "node:child_process";
import type { AgentRunner, RunnerStartOptions } from "./codexRunner.ts";
import {
  ClaudeUsageTracking,
  ClaudeCalls,
  claudeTermination,
  isClaudeReset,
} from "./claudeUsageTracking.ts";
import { claudeAgentId } from "./turnPerformance.ts";
import type { RunnerUsage } from "./turnState.ts";
import {
  commitClaudeChat,
  getAccountAuthEpoch,
  prepareAuthSnapshotSync,
  readClaudeSetupToken,
  redactSecrets,
  type AuthSyncSnapshot,
} from "./accountAuthSync.ts";

export interface ClaudeRunnerOptions extends RunnerStartOptions {
  claudeExecutable?: string;
  /**
   * HARD SAFETY GATE:
   * Claude requests exit through a verified egress proxy by default.
   * Runner refuses to spawn Claude unless EITHER:
   *  - `egressGuard` is strict (`requireExitIp` set) and passes live verification, OR
   *  - BOTH `requiredProxyUrl` is set AND `proxyVerified === true`, OR
   *  - `allowDirectEgress === true` (and no `egressGuard` is configured).
   */
  requiredProxyUrl?: string;
  proxyVerified?: boolean;
  allowDirectEgress?: boolean;
  claudeConfigDir?: string;
}

const DISALLOWED_HOST_NATIVE_TOOLS = [
  "Bash",
  "PowerShell",
  "Read",
  "Write",
  "Edit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "EnterWorktree",
  "ExitWorktree",
].join(",");

/**
 * Isolated Claude Code Runner hosted on Server S.
 * Enforces:
 *  1) Hard egress proxy gate (refuses startup if unverified unless `--allow-direct-egress` is set)
 *  2) Disallowed host native file/shell tools
 *  3) Single-line CLAUDE.md + session-scoped `workspace` MCP server
 *  4) Isolated ephemeral working directory wiped on close
 */
export class ClaudeCodeRunner implements AgentRunner {
  readonly engine = "claude" as const;
  readonly providerThreadId: string;
  private readonly opts: ClaudeRunnerOptions;
  private readonly sandboxBaseDir: string;
  private readonly emptyCwd: string;
  private shadowClaudeHome: string;
  private readonly mcpConfigPath: string;
  private authSnapshot: AuthSyncSnapshot | null = null;
  private currentProc: ChildProcess | null = null;
  private currentProcSpawned = false;
  private currentProcSettled = true;
  private currentProcExited: Promise<void> = Promise.resolve();
  private activeTurnStarting = false;
  private activeTurnId = "";
  private hasStartedNativeSession = false;
  private readonly usageTracking = new ClaudeUsageTracking();
  private interruptedProc?: ChildProcess;
  private currentTurnUsage?: RunnerUsage;
  private liveCalls?: ClaudeCalls;
  private closed = false;

  constructor(opts: ClaudeRunnerOptions) {
    this.opts = opts;
    // Official Claude CLI `--session-id` requires a pure RFC 4122 UUID
    this.providerThreadId = crypto.randomUUID();
    const safeHost = (opts.hostId ?? `pid_${process.pid}`)
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 32);
    const safeDevice = opts.deviceId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
    const safeLease = opts.leaseId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
    this.sandboxBaseDir = path.join(os.tmpdir(), "t3-sessions", safeHost, safeDevice, safeLease);
    this.emptyCwd = path.join(this.sandboxBaseDir, "work");
    this.shadowClaudeHome = path.join(this.sandboxBaseDir, "claude_home");
    this.mcpConfigPath = path.join(this.sandboxBaseDir, "mcp-config.json");
  }

  private async assertAndGetProxyEnv(): Promise<Record<string, string>> {
    if (this.opts.egressGuard) {
      if (!this.opts.egressGuard.isStrict) {
        throw new Error(
          "CLAUDE_PROXY_UNVERIFIED: Refusing to start Claude runner until verified egress proxy (--egress-proxy + --require-exit-ip) is configured and verified.",
        );
      }
      await this.opts.egressGuard.assertVerified();
      return this.opts.egressGuard.getAgentProxyEnv();
    }
    if (this.opts.allowDirectEgress) {
      return { NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" };
    }
    throw new Error(
      "CLAUDE_PROXY_UNVERIFIED: Refusing to start Claude runner without a strict verified EgressGuard (or explicit --allow-direct-egress).",
    );
  }

  async initialize(): Promise<void> {
    // HARD SAFETY GATE: Never send any Claude network traffic without verified egress policy!
    await this.assertAndGetProxyEnv();

    await fs.promises.mkdir(this.emptyCwd, { recursive: true, mode: 0o700 });
    await fs.promises.mkdir(this.shadowClaudeHome, { recursive: true, mode: 0o700 });
    // Isolate Claude config & native history inside per-lease shadow dir (never write history into live authDir!)
    if (this.opts.claudeConfigDir && fs.existsSync(this.opts.claudeConfigDir)) {
      this.authSnapshot = prepareAuthSnapshotSync({
        engine: "claude",
        accountId: this.opts.accountId ?? "default",
        sourceDir: this.opts.claudeConfigDir,
        shadowDir: this.shadowClaudeHome,
        strictIdentityFiles: true,
      });
    }
    const claudeMd = mergeClaudePrompt(
      buildRemoteWorkspacePrompt(this.opts),
      this.opts.projectInstructions,
      [],
    );
    await fs.promises.writeFile(path.join(this.emptyCwd, "CLAUDE.md"), claudeMd, "utf8");

    const mcpConfig = {
      mcpServers: {
        workspace: {
          command: process.execPath,
          args: [this.opts.mcpBridgeScriptPath],
          env: {
            T3_RW_CALLBACK_URL: this.opts.callbackUrl,
            T3_RW_CALLBACK_SECRET: this.opts.callbackSecret,
            T3_RW_LEASE_ID: this.opts.leaseId,
            T3_RW_CLIENT_PLATFORM: this.opts.clientCaps.platform,
            T3_RW_CLIENT_SHELL: this.opts.clientCaps.defaultShell,
          },
        },
      },
    };
    await fs.promises.writeFile(this.mcpConfigPath, JSON.stringify(mcpConfig, null, 2), "utf8");
  }

  getCurrentTurnUsage(): RunnerUsage | undefined {
    if (this.currentTurnUsage) return { ...this.currentTurnUsage };
    return this.liveCalls ? this.observedUsage(this.liveCalls) : undefined;
  }

  private observedUsage(calls: ClaudeCalls): RunnerUsage | undefined {
    const totals = calls.totals();
    if (!totals.totalTokens) return;
    return {
      ...optionalFields({ model: calls.model || this.opts.model }),
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cachedInputTokens: totals.cachedTokens,
      ...(totals.cacheWriteTokens ? { cacheWriteTokens: totals.cacheWriteTokens } : {}),
      ...(totals.cacheWrite1hTokens ? { cacheWrite1hTokens: totals.cacheWrite1hTokens } : {}),
      stepSamples: calls.steps.samples(),
      modelUsageBreakdown: calls.parts(),
      usageScope: "observed",
    };
  }

  isExited(): boolean {
    // exitCode and signalCode can be set before stdout/stderr have drained.
    // Keep ownership until the close handler releases this turn's process.
    return this.currentProc === null;
  }

  async startTurn(input: { turnId: string; text: string; model?: string }): Promise<void> {
    if (this.closed) {
      throw new Error("CLAUDE_RUNNER_CLOSED: Runner has been closed");
    }
    if (this.activeTurnStarting || !this.isExited()) {
      throw new Error("CLAUDE_TURN_ALREADY_ACTIVE: Another Claude turn is already in progress");
    }
    this.activeTurnStarting = true;
    const myTurnId = input.turnId;
    const exe = this.opts.claudeExecutable ?? "claude";
    const isJsScript = /\.(m?js|cjs)$/i.test(exe);
    const spawnCmd = isJsScript ? process.execPath : exe;
    const sessionArgs = this.hasStartedNativeSession
      ? ["--resume", this.providerThreadId]
      : ["--session-id", this.providerThreadId];
    const args = [
      ...(isJsScript ? [exe] : []),
      "-p",
      input.text,
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      ...sessionArgs,
      "--mcp-config",
      this.mcpConfigPath,
      "--strict-mcp-config",
      "--disallowedTools",
      DISALLOWED_HOST_NATIVE_TOOLS,
    ];
    if (input.model) args.push("--model", input.model);

    // P0-R4-03 + P1-R4-02: Unified try/catch across ALL async prep (egress verify, shadow dir rotation,
    // strict credential copy, post-async closed/egress/epoch re-verification, and spawn) so activeTurnStarting
    // can NEVER get stuck AND egress/close races during mkdir NEVER launch a child process!
    const diagnostics = new ClaudeDiagnostics([this.emptyCwd, this.sandboxBaseDir]);
    let pipeError: string | undefined;
    let readLines: ReturnType<typeof guardChildPipes>;
    let proc: ChildProcess;
    let resolveExited!: () => void;
    let exitedResolved = false;
    const markProcExited = () => {
      if (exitedResolved) return;
      exitedResolved = true;
      resolveExited();
    };
    let stagedNextShadowHome: string | null = null;
    try {
      let proxyEnv = await this.assertAndGetProxyEnv();
      if (this.closed) {
        throw new Error("CLAUDE_RUNNER_CLOSED: Runner was closed during proxy verification");
      }

      const keepEnvKeys = [
        "PATH",
        "Path",
        "SYSTEMROOT",
        "SystemRoot",
        "COMSPEC",
        "ComSpec",
        "WINDIR",
        "TMP",
        "TEMP",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
      ];
      const env: NodeJS.ProcessEnv = {};
      for (const k of keepEnvKeys) {
        if (process.env[k] !== undefined) env[k] = process.env[k];
      }
      env.HOME = this.sandboxBaseDir;
      env.USERPROFILE = this.sandboxBaseDir;
      env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
      env.DISABLE_AUTOUPDATER = "1";

      const acctId = this.opts.accountId ?? "default";
      const curAuthEpoch = getAccountAuthEpoch("claude", acctId);
      let effectiveShadowHome = this.shadowClaudeHome;
      let nextSnapshot = this.authSnapshot;
      let prevShadowHomeToClean: string | null = null;

      if (
        this.opts.claudeConfigDir &&
        (!this.authSnapshot || curAuthEpoch !== this.authSnapshot.authEpoch)
      ) {
        const candidateDir = path.join(
          this.sandboxBaseDir,
          `claude-home-e${curAuthEpoch}-${crypto.randomBytes(4).toString("hex")}`,
        );
        stagedNextShadowHome = candidateDir;
        await fs.promises.mkdir(candidateDir, { recursive: true, mode: 0o700 });
        nextSnapshot = fs.existsSync(this.opts.claudeConfigDir)
          ? prepareAuthSnapshotSync({
              engine: "claude",
              accountId: acctId,
              sourceDir: this.opts.claudeConfigDir,
              shadowDir: candidateDir,
              strictIdentityFiles: true,
            })
          : null;
        prevShadowHomeToClean = this.shadowClaudeHome;
        effectiveShadowHome = candidateDir;
      }

      // P0-R4-03: Re-verify closed state, strict egress status + proxy env, and authEpoch AFTER ALL async prep!
      if (this.closed) {
        throw new Error("CLAUDE_RUNNER_CLOSED: Runner was closed before spawn");
      }
      if (this.opts.egressGuard) {
        if (!this.opts.egressGuard.isStrict || !this.opts.egressGuard.getStatus().verified) {
          throw new Error("CLAUDE_PROXY_UNVERIFIED: Egress verification invalidated before spawn");
        }
        proxyEnv = this.opts.egressGuard.getAgentProxyEnv();
        if (!proxyEnv.HTTPS_PROXY && !proxyEnv.HTTP_PROXY) {
          throw new Error("CLAUDE_PROXY_UNVERIFIED: EgressGuard proxy unavailable before spawn");
        }
      }
      if (this.opts.claudeConfigDir && getAccountAuthEpoch("claude", acctId) !== curAuthEpoch) {
        throw new Error(
          "CLAUDE_AUTH_CHANGED: Account credentials changed during turn startup; retry turn",
        );
      }

      Object.assign(env, proxyEnv);
      env.CLAUDE_CONFIG_DIR = effectiveShadowHome;
      env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS = "1";
      const setupTokenRec = readClaudeSetupToken(this.opts.claudeConfigDir, { strict: true });
      if (setupTokenRec) {
        env.CLAUDE_CODE_OAUTH_TOKEN = setupTokenRec.token;
      }

      proc = spawn(spawnCmd, args, {
        cwd: this.emptyCwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      // P1-R6-01: Register pending process & exit promise IMMEDIATELY so `close()` always tracks and kills it!
      this.currentProc = proc;
      diagnostics.stage = "spawn_confirmation";
      readLines = guardChildPipes(proc, (stream, error) => {
        if (this.currentProc !== proc || this.closed) return;
        pipeError = `Claude ${stream} pipe error: ${error.message}`;
        proc.kill("SIGKILL");
      });
      proc.stderr!.setEncoding("utf8");
      proc.stderr!.on("data", (chunk: string) => diagnostics.stderr(chunk));
      this.currentProcSpawned = false;
      this.currentProcSettled = false;
      this.currentProcExited = new Promise<void>((resolve) => {
        resolveExited = resolve;
      });
      proc.once("close", () => {
        if (this.currentProc === proc) {
          this.currentProcSettled = true;
          this.currentProc = null;
          delete this.liveCalls;
          delete this.currentTurnUsage;
        }
        markProcExited();
      });

      const killAndAwaitPendingProc = async (neverSpawned = false) => {
        if (neverSpawned && proc.pid === undefined) {
          if (this.currentProc === proc) {
            this.currentProc = null;
            this.currentProcSettled = true;
          }
          markProcExited();
          return;
        }
        const isAlive = () =>
          !this.currentProcSettled && proc.exitCode === null && proc.signalCode === null;
        if (isAlive()) {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
          await Promise.race([
            this.currentProcExited,
            new Promise<void>((r) => setTimeout(r, 800)),
          ]);
          if (isAlive()) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // ignore
            }
            await Promise.race([
              this.currentProcExited,
              new Promise<void>((r) => setTimeout(r, 1000)),
            ]);
          }
        }
        // P1-R7-01: If the process is STILL alive after SIGKILL timeout, NEVER clear `currentProc`,
        // NEVER mark `currentProcSettled = true`, NEVER resolve `currentProcExited`, and defer temp dir
        // cleanup until real exit!
        if (isAlive()) {
          if (stagedNextShadowHome) {
            const deferredDir = stagedNextShadowHome;
            stagedNextShadowHome = null;
            void this.currentProcExited.then(() =>
              fs.promises.rm(deferredDir, { recursive: true, force: true }).catch(() => {}),
            );
          }
          throw new Error(
            `CLAUDE_CLOSE_TIMEOUT: pending Claude process (pid=${proc.pid ?? "unknown"}) did not exit after SIGKILL`,
          );
        }
        if (this.currentProc === proc) {
          this.currentProc = null;
          this.currentProcSettled = true;
        }
        markProcExited();
      };

      // P2-R5-01: Wait for real OS `spawn` confirmation (or immediate pre-spawn `error` like ENOENT)
      // BEFORE publishing rotated shadowClaudeHome or emitting `turn.started`!
      try {
        await new Promise<void>((resolve, reject) => {
          const onSpawn = () => {
            proc.off("error", onErr);
            this.currentProcSpawned = true;
            diagnostics.stage = "protocol_init";
            resolve();
          };
          const onErr = (err: Error) => {
            proc.off("spawn", onSpawn);
            reject(err);
          };
          proc.once("spawn", onSpawn);
          proc.once("error", onErr);
        });
      } catch (spawnErr) {
        await killAndAwaitPendingProc(true);
        throw spawnErr;
      }

      // P1-R6-01: Re-check closed, strict egress & authEpoch AFTER `spawn` resolves; terminate child if invalidated!
      if (this.closed) {
        await killAndAwaitPendingProc();
        throw new Error("CLAUDE_RUNNER_CLOSED: Runner was closed during spawn confirmation");
      }
      if (
        this.opts.egressGuard &&
        (!this.opts.egressGuard.isStrict || !this.opts.egressGuard.getStatus().verified)
      ) {
        await killAndAwaitPendingProc();
        throw new Error(
          "CLAUDE_PROXY_UNVERIFIED: Egress verification invalidated during spawn confirmation",
        );
      }
      if (this.opts.claudeConfigDir && getAccountAuthEpoch("claude", acctId) !== curAuthEpoch) {
        await killAndAwaitPendingProc();
        throw new Error(
          "CLAUDE_AUTH_CHANGED: Account credentials changed during spawn confirmation; retry turn",
        );
      }

      // Commit rotated shadow dir & emit turn.started only after OS spawn AND post-spawn checks succeed!
      stagedNextShadowHome = null;
      this.shadowClaudeHome = effectiveShadowHome;
      this.authSnapshot = nextSnapshot;
      if (prevShadowHomeToClean && prevShadowHomeToClean !== effectiveShadowHome) {
        void fs.promises
          .rm(prevShadowHomeToClean, { recursive: true, force: true })
          .catch(() => {});
      }
      this.activeTurnId = myTurnId;
      delete this.liveCalls;
      delete this.currentTurnUsage;
      this.opts.onEvent({ kind: "turn.started", turnId: myTurnId });
    } catch (err) {
      this.activeTurnStarting = false;
      if (stagedNextShadowHome) {
        void fs.promises.rm(stagedNextShadowHome, { recursive: true, force: true }).catch(() => {});
      }
      throw diagnostics.failure(err);
    }
    this.activeTurnStarting = false;

    const calls = (this.liveCalls = new ClaudeCalls());
    const tracking = this.usageTracking;
    tracking.enqueue(
      {
        model: input.model ?? "",
        prompt: "",
        arrivedAtMs: Date.now(),
        reset: isClaudeReset(input.text),
      },
      false,
      "running",
    );
    let terminal: ReturnType<typeof claudeTermination> | undefined;
    let capturedUsage: ClaudeCodeRunner["currentTurnUsage"];
    const rl = readLines("stdout");
    rl.on("line", (line) => {
      if (terminal || !line.trimStart().startsWith("{")) return;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      if (tracking.isSettledFrame(obj)) return;
      diagnostics.observe(obj);
      if (!claudeAgentId(obj) && typeof obj.session_id === "string")
        tracking.setSession(obj.session_id);
      if (obj.type === "result" && !claudeAgentId(obj)) {
        // The CLI starts a fresh result index for each one-shot invocation.
        const match = tracking.matchResult({ ...obj, result_index: undefined });
        if (!match) return;
        const result = tracking.settle(obj, calls, input.model ?? "", match);
        terminal = claudeTermination(obj);
        capturedUsage = {
          ...(result.model ? { model: result.model } : {}),
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          cachedInputTokens: result.cachedTokens,
          ...(result.cacheWriteTokens ? { cacheWriteTokens: result.cacheWriteTokens } : {}),
          ...(result.cacheWrite1hTokens ? { cacheWrite1hTokens: result.cacheWrite1hTokens } : {}),
          ...(result.modelUsageBreakdown
            ? { modelUsageBreakdown: result.modelUsageBreakdown }
            : {}),
          ...(result.usageScope !== "observed" ? { usageScope: result.usageScope } : {}),
          ...(result.mainUsage ? { mainUsage: result.mainUsage } : {}),
          ...(result.stepSamples.length ? { stepSamples: result.stepSamples } : {}),
        };
      } else if (
        obj.type === "assistant" ||
        obj.type === "stream_event" ||
        ["message_start", "message_stop", "message_delta", "content_block_delta"].includes(
          String(obj.type),
        )
      ) {
        calls.observe(obj, Date.now());
        if (obj.type !== "assistant") return;
        const message = obj.message as
          | { content?: Array<{ type?: string; text?: string }> }
          | undefined;
        const texts = Array.isArray(message?.content)
          ? message.content.filter((part) => part?.type === "text").map((part) => part.text ?? "")
          : [];
        if (texts.length > 0 && !this.closed && !claudeAgentId(obj)) {
          this.opts.onEvent({
            kind: "message.completed",
            turnId: myTurnId,
            itemId: String(obj.uuid ?? "msg"),
            text: redactSecrets(texts.join("\n")),
            phase: "final_answer",
          });
        }
      }
      if (this.currentProc === proc && capturedUsage) this.currentTurnUsage = capturedUsage;
    });

    let settled = false;
    const finishProc = (code: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      if (code === 0) this.hasStartedNativeSession = true;
      rl.close();
      if (this.currentProc === proc) {
        this.currentProcSettled = true;
        this.currentProc = null;
        delete this.liveCalls;
        delete this.currentTurnUsage;
      }
      markProcExited();
      if (!terminal) {
        capturedUsage = this.observedUsage(calls);
        const match = tracking.matchResult({});
        if (match) tracking.settle({ is_error: true }, calls, input.model ?? "", match);
      }
      const interrupted =
        terminal?.status === "interrupted" || (this.interruptedProc === proc && !terminal);
      const failed = Boolean(errMsg || code !== 0 || terminal?.status === "error");
      if (this.interruptedProc === proc) delete this.interruptedProc;
      if (!this.closed) {
        this.opts.onEvent({
          kind: "turn.completed",
          turnId: myTurnId,
          status: interrupted ? "interrupted" : failed ? "failed" : "completed",
          endReason: interrupted
            ? (terminal?.endReason ?? "user_interrupt")
            : terminal?.status === "error"
              ? terminal.endReason
              : failed || !terminal
                ? "process_exit"
                : "completed",
          ...(failed && !interrupted
            ? {
                errorMessage: diagnostics.describe(errMsg ?? `Claude exited with code ${code}`),
                diagnostics: diagnostics.snapshot(),
              }
            : {}),
          ...(capturedUsage ? { usage: capturedUsage } : {}),
        });
      }
    };

    proc.on("error", (err) => {
      // P0-R4-02: Only treat `error` as terminal exit when the process NEVER spawned (no PID).
      // Signal delivery errors on an already-spawned child do NOT mean the child has exited!
      if (!this.currentProcSpawned && proc.pid === undefined) {
        finishProc(-1, `Claude spawn error: ${err.message}`);
      }
    });
    proc.once("close", (code) => {
      finishProc(code, pipeError);
    });
  }

  /** Allows Host to observe eventual exit of a stubborn process after CLAUDE_CLOSE_TIMEOUT */
  waitForExit(): Promise<void> {
    return this.currentProcExited;
  }

  async steerTurn(): Promise<void> {
    throw new Error(
      "Mid-turn steer requires SDK interactive stream mode; interrupt and send follow-up.",
    );
  }

  async interruptTurn(): Promise<void> {
    if (this.currentProc && !this.currentProcSettled && this.currentProc.exitCode === null) {
      try {
        if (this.currentProc.kill("SIGINT")) this.interruptedProc = this.currentProc;
      } catch {
        // ignore if already exited
      }
    }
  }

  async respondApproval(): Promise<void> {
    // Handled via client-side bridge approval gate
  }

  private closing?: Promise<void>;

  close(): Promise<void> {
    return (this.closing ??= this.closeProcess().finally(() => {
      delete this.closing;
    }));
  }

  private async closeProcess(): Promise<void> {
    this.closed = true;
    const proc = this.currentProc;
    const exitedPromise = this.currentProcExited;
    delete this.liveCalls;
    delete this.currentTurnUsage;
    // P0-R3-02: NEVER check `!proc.killed` (which becomes true after SIGINT even if child ignored it!)
    const isStillRunning = () =>
      Boolean(
        proc && !this.currentProcSettled && proc.exitCode === null && proc.signalCode === null,
      );

    if (isStillRunning()) {
      try {
        proc!.kill("SIGTERM");
      } catch {
        // ignore
      }
      await Promise.race([exitedPromise, new Promise<void>((r) => setTimeout(r, 800))]);
      if (isStillRunning()) {
        try {
          proc!.kill("SIGKILL");
        } catch {
          // ignore
        }
        await Promise.race([exitedPromise, new Promise<void>((r) => setTimeout(r, 1500))]);
      }
      if (isStillRunning()) {
        // Retain proc reference and refuse to pretend process/sandbox were cleaned up
        throw new Error(
          `CLAUDE_CLOSE_TIMEOUT: Claude child process (pid=${proc?.pid ?? "unknown"}) did not exit after SIGKILL`,
        );
      }
    }
    if (this.currentProc === proc) {
      this.currentProc = null;
      this.currentProcSettled = true;
    }
    await commitClaudeChat(this.authSnapshot);
    this.authSnapshot = null;
    await fs.promises.rm(this.sandboxBaseDir, { recursive: true, force: true }).catch(() => {});
  }
}
