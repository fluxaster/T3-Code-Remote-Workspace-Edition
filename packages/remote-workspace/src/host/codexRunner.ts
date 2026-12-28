import { optionalFields } from "../optionalFields.ts";
import { workspacePrompt } from "./workspacePrompt.ts";
import { StandaloneCodexMeter, type CodexRunnerMeter } from "./codexRunnerMeter.ts";
import { codexChildDeclaration } from "./codexChildTurns.ts";
import {
  codexOutcomeUnconfirmed,
  CodexStartRecovery,
  hasCodexWork,
  identifySubmittedTurn,
} from "./codexStartRecovery.ts";
import type { AgentRunner } from "./runnerTypes.ts";
import type { UsageAmendment } from "./usageLedgerJournal.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { guardChildPipes } from "./childPipes.ts";
import { spawn, type ChildProcess } from "node:child_process";
import type {
  AgentEventPayload,
  ClientCapabilities,
  RuntimeMode,
  WorkspaceRootDescriptor,
} from "../protocol/types.ts";
import type { EgressGuard } from "./egressGuard.ts";
import {
  commitUpdatedAuthSnapshot,
  prepareAuthSnapshotSync,
  type AuthSyncSnapshot,
} from "./accountAuthSync.ts";

export interface RunnerStartOptions {
  hostId?: string;
  leaseId: string;
  deviceId: string;
  threadId: string;
  runtimeMode: RuntimeMode;
  model?: string;
  reasoningEffort?: string;
  clientCaps: ClientCapabilities;
  roots: ReadonlyArray<WorkspaceRootDescriptor>;
  projectInstructions?: string;
  callbackUrl: string;
  callbackSecret: string;
  mcpBridgeScriptPath: string;
  /** Host-side auth directory containing auth.json (never exposed to client) */
  codexAuthSourceDir: string;
  /** Logical account ID for auth CAS / epoch tracking */
  accountId?: string;
  codexExecutable?: string;
  /** Mandatory egress proxy guard (fail-closed before spawn when configured!) */
  egressGuard?: EgressGuard;
  /** Allow direct egress only when explicitly enabled and no egressGuard is configured */
  allowDirectEgress?: boolean;
  onEvent: (event: AgentEventPayload) => void;
  codexMeter?: CodexRunnerMeter;
  onUsageCorrection?: (amendments: readonly UsageAmendment[]) => void;
  /** Notifies Host immediately when the underlying process dies so the dead lease is never cached */
  onUnexpectedExit?: (reason: string) => void;
}

export type { AgentRunner };

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface TrackedTurn {
  logicalTurnId: string;
  nativeThreadId: string;
  nativeTurnId: string;
  startRpcId?: number;
  recovery?: CodexStartRecovery;
  settled: boolean;
}

function extractWorkspacePath(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  if (typeof args.path === "string" && args.path.trim()) return args.path.trim();
  if (typeof args.from === "string" && args.from.trim()) return args.from.trim();
  if (typeof args.cwd === "string" && args.cwd.trim()) return args.cwd.trim();
  return undefined;
}

function resolveCodexSpawn(explicit?: string): { command: string; argsPrefix: string[] } {
  if (explicit && fs.existsSync(explicit)) {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(explicit)) {
      return {
        command: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
        argsPrefix: ["/d", "/s", "/c", explicit],
      };
    }
    return { command: explicit, argsPrefix: [] };
  }
  if (process.platform === "win32") {
    const npmCmd = path.join(os.homedir(), "AppData", "Roaming", "npm", "codex.cmd");
    const cmdPath = fs.existsSync(npmCmd) ? npmCmd : "codex.cmd";
    return {
      command: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
      argsPrefix: ["/d", "/s", "/c", cmdPath],
    };
  }
  return { command: "codex", argsPrefix: [] };
}

function buildMinimalRunnerEnv(
  shadowCodexHome: string,
  sandboxHomeDir: string,
  egressProxyEnv?: Record<string, string>,
  allowHostProxyFallback = false,
): NodeJS.ProcessEnv {
  const keepKeys = [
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
  for (const k of keepKeys) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  env.HOME = sandboxHomeDir;
  env.USERPROFILE = sandboxHomeDir;
  if (egressProxyEnv) {
    Object.assign(env, egressProxyEnv);
  } else if (allowHostProxyFallback) {
    for (const k of [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
    ]) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
  } else {
    env.NO_PROXY = "127.0.0.1,localhost,::1";
    env.no_proxy = "127.0.0.1,localhost,::1";
  }
  env.CODEX_HOME = shadowCodexHome;
  env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "T3 Code";
  return env;
}

/**
 * Isolated Codex App-Server Runner hosted on Server S.
 * Fixes from Round-1 audit:
 *  - Correct `expectedTurnId` on `turn/steer` (P0-09)
 *  - Per-turn tracking map (`nativeThreadId:nativeTurnId`) preventing cross-turn mis-settlement (P0-10)
 *  - Tracks child subagent native turnIds so `interruptTurn({ subagentThreadId })` sends required `turnId` and reports real terminal status (P0-11)
 *  - Single authoritative client-side approval model (Host allows bound `workspace` MCP protocol calls; Client Bridge enforces approval-required fail-closed) (P0-08)
 *  - `tool_timeout_sec = 300` in config.toml so 4-minute builds aren't killed prematurely at 60s (P0-21)
 *  - Waits for real process exit before wiping 0700 sandbox + removes empty parent device dir (P0-19/P0-20)
 *  - Emits failed `turn.completed` on unexpected process crash so clients never hang in running state
 */
export class CodexAppServerRunner implements AgentRunner {
  readonly engine = "codex" as const;
  private _providerThreadId = "";
  private readonly opts: RunnerStartOptions;
  private readonly deviceSandboxParent: string;
  private readonly sandboxBaseDir: string;
  private readonly emptyCwd: string;
  private readonly shadowCodexHome: string;
  private authSnapshot: AuthSyncSnapshot | null = null;
  private proc: ChildProcess | null = null;
  private procExited = true;
  private procClosedPromise: Promise<void> = Promise.resolve();
  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  /** Root active turn record created BEFORE sending turn/start (fixes P0-C & P0-D!) */
  private activeRootTurn: TrackedTurn | null = null;
  private readonly activeByNativeId = new Map<string, TrackedTurn>();
  private readonly recentByNativeId = new Map<string, TrackedTurn>();
  private readonly meter: CodexRunnerMeter;
  /** Native turn tracking for both root and subagents */
  private readonly activeNativeTurnByThread = new Map<string, string>();
  private closed = false;

  constructor(opts: RunnerStartOptions) {
    this.opts = opts;
    this.meter =
      opts.codexMeter ??
      new StandaloneCodexMeter(opts.accountId ?? "default", (items) =>
        opts.onUsageCorrection?.(items),
      );
    const safeHost = (opts.hostId ?? `pid_${process.pid}`)
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 32);
    const safeDevice = opts.deviceId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
    const safeLease = opts.leaseId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
    // Scoped per-hostId so starting a second Host NEVER touches another Host's live sessions! (Fixes P0-A!)
    this.deviceSandboxParent = path.join(os.tmpdir(), "t3-sessions", safeHost, safeDevice);
    this.sandboxBaseDir = path.join(this.deviceSandboxParent, safeLease);
    this.emptyCwd = path.join(this.sandboxBaseDir, "work");
    this.shadowCodexHome = path.join(this.sandboxBaseDir, "codex_home");
  }

  get providerThreadId(): string {
    return this._providerThreadId;
  }

  async initialize(): Promise<void> {
    try {
      // HARD EGRESS GATE: Verify egress proxy BEFORE spawning Codex so the host NEVER bypasses configured egress! (H4 / P1-06)
      if (this.opts.egressGuard) {
        await this.opts.egressGuard.assertVerified();
      } else if (this.opts.allowDirectEgress !== true) {
        throw new Error(
          "CODEX_RUNNER_UNVERIFIED: Refusing to start CodexAppServerRunner until verified egress proxy is configured (or start host with --allow-direct-egress).",
        );
      }
      await fs.promises.mkdir(this.emptyCwd, { recursive: true, mode: 0o700 });
      await fs.promises.mkdir(this.shadowCodexHome, { recursive: true, mode: 0o700 });

      const srcAuth = path.join(this.opts.codexAuthSourceDir, "auth.json");
      if (!fs.existsSync(srcAuth)) {
        throw new Error(
          `Codex auth.json not found in host auth dir: ${this.opts.codexAuthSourceDir}`,
        );
      }
      this.authSnapshot = prepareAuthSnapshotSync({
        engine: "codex",
        accountId: this.opts.accountId ?? "default",
        sourceDir: this.opts.codexAuthSourceDir,
        shadowDir: this.shadowCodexHome,
      });

      const mcpArgs = [this.opts.mcpBridgeScriptPath];
      const configToml = [
        "analytics.enabled = false",
        ...(this.opts.reasoningEffort
          ? [`model_reasoning_effort = ${JSON.stringify(this.opts.reasoningEffort)}`]
          : []),
        "",
        "[features]",
        "shell_tool = false",
        "apps = false",
        "computer_use = false",
        "browser_use = false",
        "memories = false",
        "plugins = false",
        "",
        "[agents]",
        "max_threads = 6",
        "max_depth = 2",
        "",
        "[mcp_servers.workspace]",
        `command = ${JSON.stringify(process.execPath)}`,
        `args = ${JSON.stringify(mcpArgs)}`,
        "required = true",
        "tool_timeout_sec = 300",
        "",
        "[mcp_servers.workspace.env]",
        `T3_RW_CALLBACK_URL = ${JSON.stringify(this.opts.callbackUrl)}`,
        `T3_RW_CALLBACK_SECRET = ${JSON.stringify(this.opts.callbackSecret)}`,
        `T3_RW_LEASE_ID = ${JSON.stringify(this.opts.leaseId)}`,
        `T3_RW_CLIENT_PLATFORM = ${JSON.stringify(this.opts.clientCaps.platform)}`,
        `T3_RW_CLIENT_SHELL = ${JSON.stringify(this.opts.clientCaps.defaultShell)}`,
        `T3_RW_SUPPORTS_TASK_QUERY_WAIT = ${JSON.stringify(this.opts.clientCaps.supportsTaskQueryWait === true ? "1" : "0")}`,
        "",
      ].join("\n");

      const configPath = path.join(this.shadowCodexHome, "config.toml");
      await fs.promises.writeFile(configPath, configToml, { encoding: "utf8", mode: 0o600 });

      const resolvedSpawn = resolveCodexSpawn(this.opts.codexExecutable);
      const spawnEnv = buildMinimalRunnerEnv(
        this.shadowCodexHome,
        this.sandboxBaseDir,
        this.opts.egressGuard?.getAgentProxyEnv(),
        !this.opts.egressGuard && this.opts.allowDirectEgress === true,
      );

      const proc = spawn(
        resolvedSpawn.command,
        [...resolvedSpawn.argsPrefix, "app-server", "--listen", "stdio://"],
        {
          cwd: this.emptyCwd,
          env: spawnEnv,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      this.proc = proc;
      this.procExited = false;

      let pipeError: string | undefined;
      const readLines = guardChildPipes(proc, (stream, error) => {
        if (this.proc !== proc || this.closed) return;
        pipeError = `${stream} pipe error: ${(error as NodeJS.ErrnoException).code ?? error.name}`;
        proc.stdin?.end();
        proc.kill("SIGKILL");
      });
      this.procClosedPromise = new Promise<void>((resolve) => {
        proc.once("close", (code, signal) => {
          if (this.proc !== proc) return;
          this.procExited = true;
          this.proc = null;
          this.handleUnexpectedExit(code, pipeError ?? signal);
          resolve();
        });
        proc.on("error", (err) => {
          // P1-04: Only treat `error` as terminal exit when the process NEVER spawned (`pid === undefined`)!
          if (proc.pid !== undefined) {
            return;
          }
          this.procExited = true;
          this.proc = null;
          this.handleUnexpectedExit(-1, err.message);
          resolve();
        });
      });

      const rl = readLines("stdout");
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const msg = JSON.parse(trimmed) as Record<string, unknown>;
          this.handleCodexMessage(msg);
        } catch {
          // ignore non-json noise
        }
      });

      const errRl = readLines("stderr");
      errRl.on("line", (line) => {
        if (line.includes("ERROR") && !this.closed) {
          // Emit categorized notice without leaking host paths
          this.opts.onEvent({
            kind: "session.notice",
            level: "warn",
            code: "CODEX_RUNTIME_ERROR",
            message: line
              .replace(/([A-Za-z]:\\|\/tmp\/|\/opt\/|\/root\/)\S+/g, "<host-path>")
              .slice(0, 240),
          });
        }
      });

      await this.rpcCall("initialize", {
        clientInfo: { name: "T3 Code", title: "T3 Code", version: "0.1.17" },
        capabilities: { experimentalApi: true },
      });
      this.rpcNotify("initialized", {});

      const threadRes = (await this.rpcCall("thread/start", {
        cwd: this.emptyCwd,
        sandbox: "read-only",
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        ephemeral: false,
        ...(this.opts.model ? { model: this.opts.model } : {}),
        developerInstructions: workspacePrompt("codex-runner", this.opts),
      })) as { thread?: { id?: string } };

      const tid = threadRes?.thread?.id;
      if (!tid) {
        throw new Error("Codex thread/start returned no thread id");
      }
      this._providerThreadId = tid;
    } catch (err) {
      // Ensure zero orphaned process or temp directory on init failure!
      await this.close();
      throw err;
    }
  }

  async startTurn(input: {
    turnId: string;
    text: string;
    model?: string;
    reasoningEffort?: string;
  }): Promise<void> {
    if (this.closed)
      throw Object.assign(new Error("Runner is closed"), { outcomeUnconfirmed: false });
    if (this.activeRootTurn && !this.activeRootTurn.settled) {
      throw new Error(
        `A turn is already active on this thread (${this.activeRootTurn.logicalTurnId}). Use steer or wait for completion.`,
      );
    }

    // Create TrackedTurn BEFORE calling turn/start so early turn/started or turn/completed
    // notifications bind to the SAME record and NEVER re-activate after settling! (Fixes P0-C!)
    const tracked: TrackedTurn = {
      logicalTurnId: input.turnId,
      nativeThreadId: this._providerThreadId,
      nativeTurnId: "",
      settled: false,
    };
    this.activeRootTurn = tracked;
    this.meter.begin?.(input.turnId, this._providerThreadId, input.model ?? this.opts.model ?? "");

    try {
      const res = (await this.rpcCall(
        "turn/start",
        {
          threadId: this._providerThreadId,
          ...(input.model ? { model: input.model } : {}),
          ...(input.reasoningEffort || this.opts.reasoningEffort
            ? { effort: input.reasoningEffort ?? this.opts.reasoningEffort }
            : {}),
          input: [{ type: "text", text: input.text }],
        },
        45_000,
        (id) => {
          tracked.startRpcId = id;
        },
      )) as { turn?: { id?: string } };

      const nativeTurnId = res?.turn?.id ?? "";
      if (nativeTurnId && !tracked.nativeTurnId && !tracked.settled) {
        this.bindNativeTurn(tracked, nativeTurnId);
      }

      // Only emit turn.started if not already settled by an early turn/completed notification!
      if (!tracked.settled) {
        this.opts.onEvent({
          kind: "turn.started",
          turnId: input.turnId,
          providerTurnId: tracked.nativeTurnId,
        });
      }
    } catch (err) {
      if (this.activeRootTurn === tracked && !tracked.settled) {
        const current = this.meter.current();
        if (!this.closed && tracked.startRpcId !== undefined && codexOutcomeUnconfirmed(err)) {
          if (hasCodexWork(current)) throw err;
          tracked.recovery = new CodexStartRecovery(
            () => this.expireUnconfirmed(tracked),
            () => this.checkUnconfirmed(tracked),
          );
          if (current) {
            current.codexSubmission = "unconfirmed";
            current.codexStartRecovery = tracked.recovery;
          }
        } else {
          this.retireTurn(tracked);
        }
      }
      throw err;
    }
  }

  private async checkUnconfirmed(turn: TrackedTurn): Promise<void> {
    if (this.closed || this.activeRootTurn !== turn || !turn.recovery) return;
    const threadId = turn.nativeThreadId;
    const result = await this.rpcCall("thread/read", { threadId, includeTurns: true }, 5_000);
    if (this.closed || this.activeRootTurn !== turn || !turn.recovery) return;
    const found = identifySubmittedTurn(result, threadId, turn.nativeTurnId, this.recentByNativeId);
    if (!found) return;
    if (found.status === "inProgress") {
      // The read confirms an identity, not a healthy event stream. Keep the
      // deadline until the actual turn produces a matching notification.
      this.bindNativeTurn(turn, found.id);
    } else if (
      this.getCurrentTurnUsage() &&
      ["completed", "interrupted", "failed"].includes(found.status)
    ) {
      this.handleCodexMessage({ method: "turn/completed", params: { threadId, turn: found } });
    }
  }

  private expireUnconfirmed(turn: TrackedTurn): void {
    if (this.closed || this.activeRootTurn !== turn || turn.settled || this.resumeWorkingTurn(turn))
      return;
    const usage = this.getCurrentTurnUsage();
    this.retireTurn(turn);
    this.meter.complete?.("failed");
    this.opts.onEvent({
      kind: "turn.completed",
      turnId: turn.logicalTurnId,
      status: "failed",
      endReason: "unreconciled",
      errorMessage: "TURN_OUTCOME_UNRECONCILED",
      ...(usage ? { usage } : {}),
    });
    // A future unlabelled frame must never attach to a successor on this channel.
    if (this.opts.onUnexpectedExit) this.opts.onUnexpectedExit("TURN_OUTCOME_UNRECONCILED");
    else void this.close().catch((error) => console.warn("[codex] runner close failed", error));
  }

  async steerTurn(input: { turnId: string; text: string }): Promise<void> {
    if (!this.activeRootTurn || this.activeRootTurn.settled) {
      throw new Error("No active root turn to steer");
    }
    if (input.turnId && input.turnId !== this.activeRootTurn.logicalTurnId) {
      throw new Error(
        `TURN_STALE: requested steer on ${input.turnId}, active turn is ${this.activeRootTurn.logicalTurnId}`,
      );
    }
    const expectedTurnId = this.activeRootTurn.nativeTurnId;
    if (!expectedTurnId) {
      throw new Error("Active turn has no nativeTurnId yet");
    }
    await this.rpcCall("turn/steer", {
      threadId: this._providerThreadId,
      expectedTurnId,
      input: [{ type: "text", text: input.text }],
    });
  }

  async interruptTurn(input: { turnId?: string; subagentThreadId?: string }): Promise<void> {
    if (input.subagentThreadId) {
      const subTurnId = this.activeNativeTurnByThread.get(input.subagentThreadId);
      if (!subTurnId) {
        throw new Error(`No active native turn known for subagent ${input.subagentThreadId}`);
      }
      await this.rpcCall("turn/interrupt", {
        threadId: input.subagentThreadId,
        turnId: subTurnId,
      });
      return;
    }

    if (!this.activeRootTurn || this.activeRootTurn.settled) {
      throw new Error("TURN_STALE: no active root turn to interrupt");
    }
    // Verify logical turnId so a delayed interrupt for L1 NEVER kills newly started L2! (Fixes P0-D!)
    if (input.turnId && input.turnId !== this.activeRootTurn.logicalTurnId) {
      throw new Error(
        `TURN_STALE: interrupt targeted ${input.turnId}, but active turn is ${this.activeRootTurn.logicalTurnId}`,
      );
    }
    const rootTurnId =
      this.activeRootTurn.nativeTurnId || this.activeNativeTurnByThread.get(this._providerThreadId);
    if (!rootTurnId) {
      throw new Error("Active root turn has not registered nativeTurnId yet");
    }
    await this.rpcCall("turn/interrupt", {
      threadId: this._providerThreadId,
      turnId: rootTurnId,
    });
  }

  async respondApproval(): Promise<void> {
    // Authoritative approval is handled cleanly on Client A's LocalWorkspaceBridge (single prompt, fail-closed)
  }

  isExited(): boolean {
    return (
      this.procExited || !this.proc || this.proc.exitCode !== null || this.proc.signalCode !== null
    );
  }

  waitForExit(): Promise<void> {
    return this.procClosedPromise;
  }

  async close(): Promise<void> {
    this.activeRootTurn?.recovery?.stop();
    if (this.closed && this.isExited()) {
      await commitUpdatedAuthSnapshot(this.authSnapshot).catch(() => {});
      this.authSnapshot = null;
      await this.cleanupSandbox();
      return;
    }
    this.closed = true;

    for (const pending of this.pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Runner closed"));
    }
    this.pendingRpcs.clear();

    const proc = this.proc;
    if (proc && !this.isExited()) {
      try {
        proc.stdin?.end();
        proc.kill();
      } catch {
        // ignore
      }
      // Wait for real process exit up to 2.5s, escalating to SIGKILL
      const exited = await Promise.race([
        this.procClosedPromise.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
      ]);
      if (!exited && !this.isExited()) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        await Promise.race([this.procClosedPromise, new Promise<void>((r) => setTimeout(r, 1000))]);
      }
    }

    // NEVER commit OAuth snapshot or wipe sandbox while child is still alive!
    if (!this.isExited()) {
      return;
    }
    this.proc = null;
    await commitUpdatedAuthSnapshot(this.authSnapshot).catch(() => {});
    this.authSnapshot = null;
    await this.cleanupSandbox();
  }

  private async cleanupSandbox(): Promise<void> {
    try {
      await fs.promises.rm(this.sandboxBaseDir, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 120,
      });
      // Also prune empty parent device dir so /tmp/t3-rw-sessions stays spotless
      const remaining = await fs.promises.readdir(this.deviceSandboxParent).catch(() => ["keep"]);
      if (remaining.length === 0) {
        await fs.promises.rmdir(this.deviceSandboxParent).catch(() => {});
      }
    } catch {
      // ignore after retries
    }
  }

  getCurrentTurnUsage():
    | { inputTokens: number; outputTokens: number; cachedInputTokens: number }
    | undefined {
    const turn = this.meter.current();
    if (!turn || (!turn.codexUsageFrameCount && !turn.totalTokens)) return;
    return {
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      cachedInputTokens: turn.cachedTokens,
    };
  }

  private resumeWorkingTurn(turn: TrackedTurn): boolean {
    const current = this.meter.current();
    if (!turn.recovery || !current || !hasCodexWork(current)) return false;
    turn.recovery.stop();
    if (current.codexStartRecovery === turn.recovery) delete current.codexStartRecovery;
    delete turn.recovery;
    current.codexSubmission = "confirmed";
    return true;
  }

  private bindNativeTurn(turn: TrackedTurn, nativeId: string): void {
    if (turn.settled || this.recentByNativeId.has(nativeId)) return;
    if (turn.nativeTurnId && turn.nativeTurnId !== nativeId) return;
    const notify = !turn.nativeTurnId || this.meter.current()?.codexSubmission === "unconfirmed";
    turn.nativeTurnId = nativeId;
    this.activeByNativeId.set(nativeId, turn);
    this.activeNativeTurnByThread.set(turn.nativeThreadId, nativeId);
    this.meter.observe("turn/started", { threadId: turn.nativeThreadId, turn: { id: nativeId } });
    if (turn.recovery) {
      const active = this.meter.current();
      if (active) active.codexSubmission = "confirmed";
      if (notify)
        this.opts.onEvent({
          kind: "turn.started",
          turnId: turn.logicalTurnId,
          providerTurnId: nativeId,
        });
    }
  }

  private retireTurn(turn: TrackedTurn): void {
    turn.recovery?.stop();
    delete turn.recovery;
    turn.settled = true;
    if (this.activeRootTurn === turn) this.activeRootTurn = null;
    const id = turn.nativeTurnId;
    if (!id) return;
    this.activeByNativeId.delete(id);
    if (this.activeNativeTurnByThread.get(turn.nativeThreadId) === id) {
      this.activeNativeTurnByThread.delete(turn.nativeThreadId);
    }
    this.recentByNativeId.set(id, turn);
    if (this.recentByNativeId.size > 256) {
      this.recentByNativeId.delete(this.recentByNativeId.keys().next().value!);
    }
  }

  private handleUnexpectedExit(code: number | null, signal: NodeJS.Signals | string | null): void {
    for (const pending of this.pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Codex app-server exited (code=${code}, signal=${signal})`));
    }
    this.pendingRpcs.clear();

    if (!this.closed) {
      const inFlight =
        this.activeRootTurn && !this.activeRootTurn.settled ? this.activeRootTurn : null;
      if (inFlight) {
        const usageSnapshot = this.getCurrentTurnUsage();
        const unresolved =
          inFlight.recovery || (inFlight.startRpcId !== undefined && !inFlight.nativeTurnId);
        this.retireTurn(inFlight);
        this.meter.complete?.("failed");
        this.opts.onEvent({
          kind: "turn.completed",
          turnId: inFlight.logicalTurnId,
          status: "failed",
          endReason: unresolved && !usageSnapshot ? "unreconciled" : "process_exit",
          errorMessage: `Codex runtime exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "none"})`,
          ...(usageSnapshot ? { usage: usageSnapshot } : {}),
        });
      }
      this.opts.onEvent({
        kind: "session.notice",
        level: "error",
        code: "RUNNER_EXITED",
        message: `Codex runtime process exited unexpectedly (code=${code ?? "null"})`,
      });
      this.opts.onUnexpectedExit?.(`code=${code ?? "null"}, signal=${signal ?? "none"}`);
    }
  }

  private rpcCall(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 45_000,
    submitted?: (id: number) => void,
  ): Promise<unknown> {
    if (!this.proc?.stdin?.writable) {
      return Promise.reject(new Error("Codex app-server stdin not writable"));
    }
    const id = this.nextRpcId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(
          Object.assign(new Error(`Codex RPC timeout: ${method}`), { outcomeUnconfirmed: true }),
        );
      }, timeoutMs);
      this.pendingRpcs.set(id, { resolve, reject, timer });
      try {
        this.proc!.stdin!.write(payload, "utf8");
        submitted?.(id);
      } catch (error) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(
          Object.assign(error instanceof Error ? error : new Error(String(error)), {
            outcomeUnconfirmed: false,
          }),
        );
      }
    });
  }

  private rpcNotify(method: string, params: Record<string, unknown>): void {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n", "utf8");
  }

  private rpcReply(id: number | string, result: unknown): void {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n", "utf8");
  }

  private resolveLogicalTurnId(nativeTurnId?: string): string {
    if (nativeTurnId) {
      const mapped =
        this.activeByNativeId.get(nativeTurnId) ?? this.recentByNativeId.get(nativeTurnId);
      if (mapped) return mapped.logicalTurnId;
    }
    return this.activeRootTurn?.logicalTurnId ?? "";
  }

  private handleCodexMessage(msg: Record<string, unknown>): void {
    const id = msg.id as number | string | undefined;
    const method = typeof msg.method === "string" ? msg.method : undefined;

    if (id !== undefined && !method) {
      const pending = this.pendingRpcs.get(Number(id));
      if (!pending) {
        const turn = this.activeRootTurn;
        const lateId = (msg.result as { turn?: { id?: string } } | undefined)?.turn?.id;
        if (
          !this.closed &&
          turn?.recovery &&
          turn.startRpcId === Number(id) &&
          typeof lateId === "string" &&
          lateId
        ) {
          this.bindNativeTurn(turn, lateId);
        }
        return;
      }
      this.pendingRpcs.delete(Number(id));
      clearTimeout(pending.timer);
      if (msg.error) {
        const errObj = msg.error as { message?: string };
        pending.reject(
          Object.assign(new Error(errObj.message ?? JSON.stringify(msg.error)), {
            outcomeUnconfirmed: codexOutcomeUnconfirmed(errObj),
          }),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    const params = (msg.params ?? {}) as Record<string, unknown>;

    // Server-initiated requests (approvals / elicitation)
    if (id !== undefined && method) {
      if (method === "mcpServer/elicitation/request") {
        const serverName = String(params.serverName ?? "");
        // ONLY accept protocol-level dispatch for our bound `workspace` MCP server;
        // actual user approval enforcement happens authoritatively once on Client A!
        if (serverName === "workspace") {
          this.rpcReply(id, { action: "accept" });
        } else {
          this.rpcReply(id, { action: "decline" });
        }
        return;
      }
      // Hard-decline any native host shell/patch approval request!
      this.rpcReply(id, { decision: "decline" });
      return;
    }

    if (!method) return;
    const notifThreadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const isSubagent = Boolean(notifThreadId && notifThreadId !== this._providerThreadId);
    const subagentThreadId = isSubagent ? notifThreadId : undefined;
    const notifTurnId =
      typeof params.turnId === "string"
        ? params.turnId
        : typeof (params.turn as { id?: unknown } | undefined)?.id === "string"
          ? (params.turn as { id: string }).id
          : undefined;

    if (method === "turn/started" && notifTurnId) {
      if (isSubagent && notifThreadId) {
        this.activeNativeTurnByThread.set(notifThreadId, notifTurnId);
        this.meter.observe(method, params);
      } else if (this.activeRootTurn) {
        this.bindNativeTurn(this.activeRootTurn, notifTurnId);
      }
      return;
    }
    if (
      !isSubagent &&
      notifTurnId &&
      this.recentByNativeId.has(notifTurnId) &&
      method !== "thread/tokenUsage/updated"
    ) {
      if (codexChildDeclaration(params)) this.meter.observe(method, params);
      return;
    }
    // A dedicated runner serves a single root turn. Output can precede the
    // start notification and the RPC response can be lost altogether.
    if (
      !isSubagent &&
      notifTurnId &&
      this.activeRootTurn &&
      (!this.activeRootTurn.nativeTurnId || this.activeRootTurn.recovery) &&
      !this.recentByNativeId.has(notifTurnId) &&
      (method === "thread/tokenUsage/updated" || method.startsWith("item/"))
    ) {
      this.bindNativeTurn(this.activeRootTurn, notifTurnId);
    }
    if (
      method === "thread/tokenUsage/updated" ||
      method === "thread/started" ||
      method === "error" ||
      method.startsWith("item/")
    ) {
      this.meter.observe(method, params);
      if (this.activeRootTurn?.recovery) this.resumeWorkingTurn(this.activeRootTurn);
      if (method === "thread/tokenUsage/updated") return;
    }

    const logicalTurnId = this.resolveLogicalTurnId(isSubagent ? undefined : notifTurnId);

    if (method === "item/agentMessage/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (delta) {
        this.opts.onEvent({
          kind: "message.delta",
          turnId: logicalTurnId,
          itemId: String(params.itemId ?? "msg"),
          delta,
          ...optionalFields({ subagentThreadId }),
        });
      }
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const item = (params.item ?? {}) as Record<string, unknown>;
      const itype = String(item.type ?? "");
      const itemId = String(item.id ?? "item");

      if (itype === "agentMessage" && method === "item/completed") {
        const text = typeof item.text === "string" ? item.text : "";
        const phase =
          item.phase === "commentary" || item.phase === "final_answer" ? item.phase : undefined;
        this.opts.onEvent({
          kind: "message.completed",
          turnId: logicalTurnId,
          itemId,
          text,
          ...(phase !== undefined ? { phase } : {}),
          ...optionalFields({ subagentThreadId }),
        });
      } else if (itype === "mcpToolCall") {
        const toolName = String(item.tool ?? "workspace");
        const args = (item.arguments ?? {}) as Record<string, unknown>;
        const workspacePath = extractWorkspacePath(args);
        if (method === "item/started") {
          this.opts.onEvent({
            kind: "tool.started",
            turnId: logicalTurnId,
            itemId,
            toolName,
            arguments: args,
            ...optionalFields({ workspacePath, subagentThreadId }),
          });
        } else {
          const statusRaw = String(item.status ?? "completed");
          const resultObj = item.result as
            | { isError?: boolean; content?: Array<{ text?: string }> }
            | null
            | undefined;
          const outText = resultObj?.content?.map((c) => c.text ?? "").join("\n") ?? undefined;
          // Distinguish real execution failure (e.g. exitCode != 0 or isError) on tool card!
          let execFailed = statusRaw === "failed" || Boolean(resultObj?.isError);
          if (!execFailed && toolName === "workspace_exec" && outText) {
            if (/^exit=(?:-?[1-9]\d*\b|unknown\b[^\n]*\b(?:failed|timed_out)\b)/.test(outText)) {
              execFailed = true;
            } else if (outText.startsWith("{")) {
              try {
                const parsed = JSON.parse(outText) as { status?: string; exitCode?: number };
                if (
                  parsed.status === "failed" ||
                  parsed.status === "timed_out" ||
                  (typeof parsed.exitCode === "number" && parsed.exitCode !== 0)
                ) {
                  execFailed = true;
                }
              } catch {
                // ignore non-json
              }
            }
          }
          const status =
            statusRaw === "declined" ? "declined" : execFailed ? "failed" : "completed";
          this.opts.onEvent({
            kind: "tool.completed",
            turnId: logicalTurnId,
            itemId,
            toolName,
            status,
            ...optionalFields({
              output: outText?.slice(0, 8000),
              workspacePath,
              durationMs: typeof item.durationMs === "number" ? item.durationMs : undefined,
              subagentThreadId,
            }),
          });
        }
      } else if (itype === "subAgentActivity") {
        const childId = String(item.agentThreadId ?? itemId);
        const kindRaw = String(item.kind ?? "running");
        const status =
          kindRaw === "completed"
            ? "completed"
            : kindRaw === "failed"
              ? "failed"
              : kindRaw === "cancelled"
                ? "cancelled"
                : kindRaw === "started"
                  ? "started"
                  : "running";
        this.opts.onEvent({
          kind: "subagent.updated",
          turnId: logicalTurnId,
          subagentThreadId: childId,
          ...(typeof item.agentPath === "string" ? { agentPath: item.agentPath } : {}),
          status,
        });
      }
      return;
    }

    if (method === "turn/completed") {
      const turn = (params.turn ?? {}) as Record<string, unknown>;
      const statusRaw = String(turn.status ?? "completed");
      const status =
        statusRaw === "interrupted" || statusRaw === "cancelled"
          ? "interrupted"
          : statusRaw === "failed"
            ? "failed"
            : "completed";
      const errObj = turn.error as { message?: string } | null | undefined;

      // Conditional delete: only delete activeNativeTurnByThread if it STILL points to this exact notifTurnId!
      if (
        notifThreadId &&
        notifTurnId &&
        this.activeNativeTurnByThread.get(notifThreadId) === notifTurnId
      ) {
        this.activeNativeTurnByThread.delete(notifThreadId);
      }

      if (isSubagent && subagentThreadId) {
        this.opts.onEvent({
          kind: "subagent.updated",
          turnId: logicalTurnId,
          subagentThreadId,
          status: status === "interrupted" ? "cancelled" : status,
          ...(errObj?.message ? { summary: errObj.message } : {}),
        });
        return;
      }

      // Match exact TrackedTurn by nativeTurnId so a late completion for an older turn NEVER settles a newer turn! (Fixes P0-C!)
      const matchedTurn =
        (notifTurnId ? this.activeByNativeId.get(notifTurnId) : undefined) ??
        (this.activeRootTurn &&
        (!this.activeRootTurn.nativeTurnId || this.activeRootTurn.nativeTurnId === notifTurnId)
          ? this.activeRootTurn
          : undefined);

      if (!matchedTurn || matchedTurn.settled) {
        return;
      }
      if (notifTurnId && !matchedTurn.nativeTurnId) this.bindNativeTurn(matchedTurn, notifTurnId);
      const usageSnapshot = this.getCurrentTurnUsage();
      this.retireTurn(matchedTurn);
      this.meter.complete?.(status);
      this.opts.onEvent({
        kind: "turn.completed",
        turnId: matchedTurn.logicalTurnId,
        status,
        endReason:
          status === "interrupted"
            ? "user_interrupt"
            : status === "failed"
              ? "provider_error"
              : "completed",
        ...optionalFields({ errorMessage: errObj?.message }),
        ...(usageSnapshot ? { usage: usageSnapshot } : {}),
      });
    }
  }
}
