import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { spawn, type ChildProcess } from "node:child_process";
import type { AgentRunner, RunnerStartOptions } from "./codexRunner.ts";
import {
  commitUpdatedAuthSnapshot,
  prepareAuthSnapshotSync,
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
  private readonly shadowClaudeHome: string;
  private readonly mcpConfigPath: string;
  private authSnapshot: AuthSyncSnapshot | null = null;
  private currentProc: ChildProcess | null = null;
  private currentProcSpawned = false;
  private currentProcSettled = true;
  private currentProcExited: Promise<void> = Promise.resolve();
  private activeTurnStarting = false;
  private activeTurnId = "";
  private hasStartedNativeSession = false;
  private currentTurnUsage?: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens?: number;
  };
  private closed = false;

  constructor(opts: ClaudeRunnerOptions) {
    this.opts = opts;
    // Official Claude CLI `--session-id` requires a pure RFC 4122 UUID
    this.providerThreadId = crypto.randomUUID();
    const safeHost = (opts.hostId ?? `pid_${process.pid}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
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
    if (this.opts.requiredProxyUrl && this.opts.proxyVerified) {
      return {
        HTTP_PROXY: this.opts.requiredProxyUrl,
        HTTPS_PROXY: this.opts.requiredProxyUrl,
        ALL_PROXY: this.opts.requiredProxyUrl,
        http_proxy: this.opts.requiredProxyUrl,
        https_proxy: this.opts.requiredProxyUrl,
        all_proxy: this.opts.requiredProxyUrl,
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
      };
    }
    if (this.opts.allowDirectEgress) {
      return { NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" };
    }
    throw new Error(
      "CLAUDE_PROXY_UNVERIFIED: Refusing to start Claude runner until verified egress proxy is configured (or start host with --allow-direct-egress).",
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
      });
    }
    const claudeMd =
      `主任务和所有子Agent对项目的读写、搜索、Git、终端、测试和后台操作一律只使用本会话绑定的 workspace MCP 工具（客户端OS: ${this.opts.clientCaps.platform}, 默认Shell: ${this.opts.clientCaps.defaultShell}）；断线或权限不足时立即停止并说明，绝不改用服务器原生工具。\n`;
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

  getCurrentTurnUsage():
    | { inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteTokens?: number }
    | undefined {
    return this.currentTurnUsage ? { ...this.currentTurnUsage } : undefined;
  }

  isExited(): boolean {
    const proc = this.currentProc;
    return !proc || this.currentProcSettled || proc.exitCode !== null || proc.signalCode !== null;
  }

  async startTurn(input: { turnId: string; text: string; model?: string }): Promise<void> {
    if (this.closed) {
      throw new Error("CLAUDE_RUNNER_CLOSED: Runner has been closed");
    }
    if (this.activeTurnStarting || this.currentProc) {
      throw new Error("CLAUDE_TURN_ALREADY_ACTIVE: Another Claude turn is already in progress");
    }
    this.activeTurnStarting = true;
    let proxyEnv: Record<string, string>;
    try {
      proxyEnv = await this.assertAndGetProxyEnv();
      // P0-R2-03: Re-check closed state AFTER async egress verification so close() during startTurn NEVER spawns!
      if (this.closed) {
        throw new Error("CLAUDE_RUNNER_CLOSED: Runner was closed during proxy verification");
      }
    } catch (err) {
      this.activeTurnStarting = false;
      throw err;
    }

    const myTurnId = input.turnId;
    this.activeTurnId = myTurnId;
    this.currentTurnUsage = undefined;
    this.opts.onEvent({ kind: "turn.started", turnId: myTurnId });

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
      ...sessionArgs,
      "--mcp-config",
      this.mcpConfigPath,
      "--strict-mcp-config",
      "--disallowedTools",
      DISALLOWED_HOST_NATIVE_TOOLS,
    ];
    if (input.model) args.push("--model", input.model);

    // Minimal isolated environment matching ClaudeProxySession (never leak host secrets from process.env)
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
    Object.assign(env, proxyEnv);
    env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
    env.DISABLE_AUTOUPDATER = "1";
    env.CLAUDE_CONFIG_DIR = this.shadowClaudeHome;

    let proc: ChildProcess;
    try {
      proc = spawn(spawnCmd, args, {
        cwd: this.emptyCwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      this.activeTurnStarting = false;
      throw err;
    }
    this.currentProc = proc;
    this.currentProcSpawned = false;
    this.currentProcSettled = false;
    this.activeTurnStarting = false;
    proc.once("spawn", () => {
      if (this.currentProc === proc) {
        this.currentProcSpawned = true;
      }
    });

    let resolveExited!: () => void;
    this.currentProcExited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });

    const assistantUsageByMsgId = new Map<
      string,
      { inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteTokens: number }
    >();
    let anonymousMsgSeq = 0;
    let capturedUsage:
      | { inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteTokens?: number }
      | undefined;

    const recomputeAssistantUsage = () => {
      let inputTokens = 0;
      let outputTokens = 0;
      let cachedInputTokens = 0;
      let cacheWriteTokens = 0;
      for (const u of assistantUsageByMsgId.values()) {
        inputTokens += u.inputTokens;
        outputTokens += u.outputTokens;
        cachedInputTokens += u.cachedInputTokens;
        cacheWriteTokens += u.cacheWriteTokens;
      }
      if (inputTokens > 0 || outputTokens > 0 || cachedInputTokens > 0 || cacheWriteTokens > 0) {
        capturedUsage = {
          inputTokens,
          outputTokens,
          cachedInputTokens,
          ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        };
        if (this.currentProc === proc) {
          this.currentTurnUsage = { ...capturedUsage };
        }
      }
    };

    const rl = readline.createInterface({ input: proc.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (obj.type === "assistant") {
          const message = obj.message as
            | {
                id?: string;
                content?: Array<{ type?: string; text?: string }>;
                usage?: Record<string, unknown>;
              }
            | undefined;
          if (message?.usage && typeof message.usage === "object") {
            const u = message.usage;
            const inBase = Number(u.input_tokens ?? u.inputTokens ?? 0) || 0;
            const cacheRead = Number(u.cache_read_input_tokens ?? u.cached_tokens ?? 0) || 0;
            const cacheCreate = Number(u.cache_creation_input_tokens ?? 0) || 0;
            const outTok = Number(u.output_tokens ?? u.outputTokens ?? 0) || 0;
            const totalIn = inBase + cacheRead + cacheCreate;
            // Only cacheRead counts as a cache hit (cacheCreate is cache write, not hit)
            const totalCached = cacheRead;
            if (totalIn > 0 || outTok > 0 || totalCached > 0) {
              // P1-R2-03: Deduplicate repeated snapshots of the same message.id, accumulate across distinct tool-use steps!
              const msgKey =
                typeof message.id === "string" && message.id
                  ? message.id
                  : typeof obj.uuid === "string" && obj.uuid
                    ? obj.uuid
                    : `anon_${++anonymousMsgSeq}`;
              const prev = assistantUsageByMsgId.get(msgKey);
              assistantUsageByMsgId.set(msgKey, {
                inputTokens: Math.max(prev?.inputTokens ?? 0, totalIn),
                outputTokens: Math.max(prev?.outputTokens ?? 0, outTok),
                cachedInputTokens: Math.max(prev?.cachedInputTokens ?? 0, totalCached),
                cacheWriteTokens: Math.max(prev?.cacheWriteTokens ?? 0, cacheCreate),
              });
              recomputeAssistantUsage();
            }
          }
          const texts = message?.content?.filter((c) => c.type === "text").map((c) => c.text ?? "") ?? [];
          if (texts.length > 0 && !this.closed) {
            this.opts.onEvent({
              kind: "message.completed",
              turnId: myTurnId,
              itemId: String(obj.uuid ?? "msg"),
              text: texts.join("\n"),
              phase: "final_answer",
            });
          }
        } else if (obj.type === "result") {
          const usage = (obj.usage && typeof obj.usage === "object" ? obj.usage : null) as Record<
            string,
            unknown
          > | null;
          const modelUsage =
            obj.modelUsage && typeof obj.modelUsage === "object"
              ? (obj.modelUsage as Record<string, Record<string, unknown>>)
              : null;
          let inBase = Number(usage?.input_tokens ?? usage?.inputTokens ?? 0) || 0;
          let outTok = Number(usage?.output_tokens ?? usage?.outputTokens ?? 0) || 0;
          let cacheRead = Number(usage?.cache_read_input_tokens ?? usage?.cached_tokens ?? 0) || 0;
          let cacheCreate = Number(usage?.cache_creation_input_tokens ?? 0) || 0;
          if (modelUsage && inBase === 0 && outTok === 0 && cacheRead === 0 && cacheCreate === 0) {
            for (const m of Object.values(modelUsage)) {
              inBase += Number(m?.inputTokens ?? m?.input_tokens ?? 0) || 0;
              outTok += Number(m?.outputTokens ?? m?.output_tokens ?? 0) || 0;
              cacheRead += Number(m?.cacheReadInputTokens ?? m?.cache_read_input_tokens ?? 0) || 0;
              cacheCreate +=
                Number(m?.cacheCreationInputTokens ?? m?.cache_creation_input_tokens ?? 0) || 0;
            }
          }
          const totalIn = inBase + cacheRead + cacheCreate;
          // Only cacheRead counts as a cache hit (cacheCreate is cache write, not hit)
          const totalCached = cacheRead;
          // P1-R2-03: Never overwrite valid assistant usage with zeros if result omits usage!
          if (totalIn > 0 || outTok > 0 || totalCached > 0 || cacheCreate > 0) {
            const effWrite = cacheCreate > 0 ? cacheCreate : (capturedUsage?.cacheWriteTokens ?? 0);
            capturedUsage = {
              inputTokens: totalIn > 0 ? totalIn : (capturedUsage?.inputTokens ?? 0),
              outputTokens: outTok > 0 ? outTok : (capturedUsage?.outputTokens ?? 0),
              cachedInputTokens: totalCached > 0 ? totalCached : (capturedUsage?.cachedInputTokens ?? 0),
              ...(effWrite > 0 ? { cacheWriteTokens: effWrite } : {}),
            };
            if (this.currentProc === proc) {
              this.currentTurnUsage = { ...capturedUsage };
            }
          }
        }
      } catch {
        // ignore non-json line
      }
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
        this.currentTurnUsage = undefined;
      }
      resolveExited();
      if (!this.closed) {
        this.opts.onEvent({
          kind: "turn.completed",
          turnId: myTurnId,
          status: code === 0 && !errMsg ? "completed" : "failed",
          ...(errMsg
            ? { errorMessage: errMsg }
            : code !== 0
              ? { errorMessage: `Claude exited with code ${code}` }
              : {}),
          ...(capturedUsage ? { usage: capturedUsage } : {}),
        });
      }
    };

    proc.once("error", (err) => {
      // P0-R4-02: Only treat `error` as terminal exit when the process NEVER spawned (no PID).
      // Signal delivery errors on an already-spawned child do NOT mean the child has exited!
      if (!this.currentProcSpawned && proc.pid === undefined) {
        finishProc(-1, `Claude spawn error: ${err.message}`);
      }
    });
    proc.once("close", (code) => {
      finishProc(code);
    });
  }

  /** Allows Host to observe eventual exit of a stubborn process after CLAUDE_CLOSE_TIMEOUT */
  waitForExit(): Promise<void> {
    return this.currentProcExited;
  }

  async steerTurn(): Promise<void> {
    throw new Error("Mid-turn steer requires SDK interactive stream mode; interrupt and send follow-up.");
  }

  async interruptTurn(): Promise<void> {
    if (this.currentProc && !this.currentProcSettled && this.currentProc.exitCode === null) {
      try {
        this.currentProc.kill("SIGINT");
      } catch {
        // ignore if already exited
      }
    }
  }

  async respondApproval(): Promise<void> {
    // Handled via client-side bridge approval gate
  }

  async close(): Promise<void> {
    this.closed = true;
    const proc = this.currentProc;
    const exitedPromise = this.currentProcExited;
    this.currentTurnUsage = undefined;
    // P0-R3-02: NEVER check `!proc.killed` (which becomes true after SIGINT even if child ignored it!)
    const isStillRunning = () =>
      Boolean(proc && !this.currentProcSettled && proc.exitCode === null && proc.signalCode === null);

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
        throw new Error(`CLAUDE_CLOSE_TIMEOUT: Claude child process (pid=${proc?.pid ?? "unknown"}) did not exit after SIGKILL`);
      }
    }
    if (this.currentProc === proc) {
      this.currentProc = null;
      this.currentProcSettled = true;
    }
    await commitUpdatedAuthSnapshot(this.authSnapshot).catch(() => {});
    this.authSnapshot = null;
    await fs.promises.rm(this.sandboxBaseDir, { recursive: true, force: true }).catch(() => {});
  }
}
