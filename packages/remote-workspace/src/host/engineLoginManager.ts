import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentEngineKind } from "../protocol/types.ts";
import type { EgressGuard } from "./egressGuard.ts";
import {
  bumpAccountAuthEpoch,
  bumpAccountCancelEpoch,
  getAccountAuthEpoch,
  getAccountCancelEpoch,
  isAccountLoginActive,
  releaseAccountLogin,
  tryAcquireAccountLogin,
} from "./accountAuthSync.ts";

export interface EngineAuthFileStatus {
  engine: AgentEngineKind;
  accountId?: string;
  authDir: string;
  authenticated: boolean;
  detail: string;
  updatedAt: string | null;
}

export interface HeadlessLoginJob {
  jobId: string;
  engine: AgentEngineKind;
  accountId: string;
  status: "starting" | "awaiting_code" | "completed" | "failed" | "cancelled";
  authUrl: string | null;
  outputTail: string[];
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

interface InternalLoginJob extends HeadlessLoginJob {
  child: ChildProcess | null;
  exited: boolean;
  exitPromise: Promise<void>;
  timer?: NodeJS.Timeout;
  killEscalationTimer?: NodeJS.Timeout;
  stdoutRemainder: string;
  stderrRemainder: string;
}

const URL_RE = /https:\/\/[^\s"'<>]+/i;
const MAX_STORED_JOBS = 20;
const ALLOWED_BASE_ENV_KEYS = [
  "PATH",
  "Path",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
];

function buildMinimalLoginEnv(proxyEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ALLOWED_BASE_ENV_KEYS) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  Object.assign(env, proxyEnv);
  env.NO_PROXY = "127.0.0.1,localhost,::1";
  env.no_proxy = "127.0.0.1,localhost,::1";
  env.BROWSER = "echo";
  return env;
}

export class EngineLoginManager {
  private readonly jobs = new Map<string, InternalLoginJob>();
  /** Monotonic generation incremented on stopAll() so in-flight starts abort after egress violation (Fixes P0-R2-02!) */
  private stopGeneration = 0;
  /** Per-engine start serialization lock prevents concurrent login requests racing on the same authDir */
  private readonly startLocks = new Map<string, Promise<void>>();

  inspectSingleAccountAuth(
    engine: AgentEngineKind,
    authDir: string,
    accountId = "default",
  ): EngineAuthFileStatus {
    if (engine === "codex") {
      const codexAuthFile = authDir ? path.join(authDir, "auth.json") : "";
      if (codexAuthFile && fs.existsSync(codexAuthFile)) {
        const st = fs.statSync(codexAuthFile);
        return {
          engine: "codex",
          accountId,
          authDir,
          authenticated: st.size > 20,
          detail: st.size > 20 ? `auth.json present (${st.size} B)` : "auth.json empty",
          updatedAt: st.mtime.toISOString(),
        };
      }
      return {
        engine: "codex",
        accountId,
        authDir,
        authenticated: false,
        detail: "Missing auth.json",
        updatedAt: null,
      };
    }
    if (engine === "claude") {
      let claudeAuthed = false;
      let claudeDetail = "Not signed in";
      let claudeMtime: string | null = null;
      if (authDir && fs.existsSync(authDir)) {
        for (const candidate of [".credentials.json", "credentials.json", ".claude.json"]) {
          const p = path.join(authDir, candidate);
          if (fs.existsSync(p)) {
            const st = fs.statSync(p);
            if (st.size > 20) {
              claudeAuthed = true;
              claudeDetail = `${candidate} present (${st.size} B)`;
              claudeMtime = st.mtime.toISOString();
              break;
            }
          }
        }
        if (!claudeAuthed) {
          const entries = fs.readdirSync(authDir).filter((f) => !f.startsWith("."));
          if (entries.length > 0) {
            claudeDetail = `${entries.length} config entries (check login)`;
          }
        }
      }
      return {
        engine: "claude",
        accountId,
        authDir,
        authenticated: claudeAuthed,
        detail: claudeDetail,
        updatedAt: claudeMtime,
      };
    }
    let agyAuthed = false;
    let agyDetail = "Not signed in";
    let agyMtime: string | null = null;
    if (authDir && fs.existsSync(authDir)) {
      const subDir = path.join(authDir, "antigravity-acp");
      const scanDir = fs.existsSync(subDir) ? subDir : authDir;
      try {
        const files = fs.readdirSync(scanDir);
        const tokenFile = files.find((f) => /oauth|token|cred|auth/i.test(f));
        if (tokenFile) {
          const st = fs.statSync(path.join(scanDir, tokenFile));
          if (st.size > 20) {
            agyAuthed = true;
            agyDetail = `${tokenFile} present (${st.size} B)`;
            agyMtime = st.mtime.toISOString();
          }
        }
      } catch {
        // ignore
      }
    }
    return {
      engine: "agy",
      accountId,
      authDir,
      authenticated: agyAuthed,
      detail: agyDetail,
      updatedAt: agyMtime,
    };
  }

  inspectAuthStatus(input: {
    codexAuthDir?: string;
    claudeConfigDir?: string;
    agyAuthDir?: string;
  }): EngineAuthFileStatus[] {
    return [
      this.inspectSingleAccountAuth("codex", input.codexAuthDir ?? "", "default"),
      this.inspectSingleAccountAuth("claude", input.claudeConfigDir ?? "", "default"),
      this.inspectSingleAccountAuth("agy", input.agyAuthDir ?? "", "default"),
    ];
  }

  hasActiveJob(engine: AgentEngineKind, accountId = "default"): boolean {
    const clean = accountId.trim().toLowerCase() || "default";
    if (isAccountLoginActive(engine, clean)) return true;
    for (const job of this.jobs.values()) {
      if (!job.exited && job.engine === engine && job.accountId === clean) {
        return true;
      }
    }
    return false;
  }

  async cancelAccountJobs(engine: AgentEngineKind, accountId = "default"): Promise<void> {
    const clean = accountId.trim().toLowerCase() || "default";
    // P1-02: Bump BOTH cancelEpoch & authEpoch FIRST so ANY queued or egress-waiting startHeadlessLogin aborts before mkdir/spawn!
    bumpAccountCancelEpoch(engine, clean);
    bumpAccountAuthEpoch(engine, clean);
    const lockKey = `${engine}:${clean}`;
    for (;;) {
      const matching = [...this.jobs.values()].filter(
        (j) => !j.exited && j.engine === engine && j.accountId === clean,
      );
      if (matching.length > 0) {
        await Promise.all(matching.map((j) => this.cancelJob(j.jobId)));
      }
      const inflightStart = this.startLocks.get(lockKey);
      if (!inflightStart) break;
      await inflightStart.catch(() => {});
    }
  }

  private pruneOldJobs(): void {
    if (this.jobs.size <= MAX_STORED_JOBS) return;
    for (const [id, job] of this.jobs.entries()) {
      if (this.jobs.size <= MAX_STORED_JOBS) break;
      if (job.exited) {
        this.jobs.delete(id);
      }
    }
  }

  /**
   * P0-05 & P0-R2-02: Fail-closed egress enforcement with stopGeneration guard & per-engine serialization —
   * refuses to spawn headless login if egress fails or stopAll() fires during async cancellation!
   */
  async startHeadlessLogin(input: {
    engine: AgentEngineKind;
    accountId?: string;
    executable: string | undefined;
    authDir: string | undefined;
    egressGuard: EgressGuard | undefined;
    allowDirectEgress?: boolean;
  }): Promise<HeadlessLoginJob> {
    const accountId = input.accountId?.trim().toLowerCase() || "default";
    const lockKey = `${input.engine}:${accountId}`;
    const startGen = this.stopGeneration;
    // P1-02: Snapshot cancelEpoch BEFORE awaiting prevLock so queued logins cannot escape a concurrent cancelAccountJobs!
    const startCancelEpoch = getAccountCancelEpoch(input.engine, accountId);
    const prevLock = this.startLocks.get(lockKey) ?? Promise.resolve();
    let releaseLock!: () => void;
    const nextLock = new Promise<void>((r) => {
      releaseLock = r;
    });
    const chained = prevLock.then(() => nextLock);
    this.startLocks.set(lockKey, chained);
    await prevLock;

    try {
      if (
        this.stopGeneration !== startGen ||
        getAccountCancelEpoch(input.engine, accountId) !== startCancelEpoch
      ) {
        throw new Error(`Headless ${input.engine} login cancelled before start`);
      }
      if (!input.executable || !fs.existsSync(input.executable)) {
        throw new Error(`${input.engine} executable is not configured or missing on host`);
      }
      if (!input.authDir) {
        throw new Error(`${input.engine} isolated auth directory is not configured`);
      }

      // P1-12: Cancel and AWAIT real exit of any previous running job for the same engine+account BEFORE claiming lock!
      for (const existing of [...this.jobs.values()]) {
        if (existing.engine === input.engine && existing.accountId === accountId && !existing.exited) {
          await this.cancelJob(existing.jobId);
          if (!existing.exited) {
            throw new Error(`Previous ${input.engine}/${accountId} login process did not exit cleanly; refusing concurrent login`);
          }
        }
      }

      // P1-02: Acquire shared bidirectional account login claim AND snapshot authEpoch BEFORE async egress verification!
      const startEpoch = getAccountAuthEpoch(input.engine, accountId);
      const loginOwnerTag = `admin_login_${crypto.randomBytes(5).toString("hex")}`;
      if (!tryAcquireAccountLogin(input.engine, accountId, loginOwnerTag)) {
        throw new Error(
          `Another login session is already active for ${input.engine}/${accountId}; wait for it to finish or cancel it first`,
        );
      }

      let childSpawned = false;
      try {
      const allowDirect = Boolean(input.allowDirectEgress) && !input.egressGuard;
      if (!allowDirect) {
        if (!input.egressGuard || !input.egressGuard.isStrict) {
          throw new Error(
            `Headless ${input.engine} login refused: strict verified egress proxy is required (or start host with --allow-direct-egress)`,
          );
        }
        await input.egressGuard.assertVerified(false);
        if (
          this.stopGeneration !== startGen ||
          getAccountCancelEpoch(input.engine, accountId) !== startCancelEpoch ||
          getAccountAuthEpoch(input.engine, accountId) !== startEpoch
        ) {
          throw new Error(`Headless ${input.engine} login aborted: account or egress invalidated during verification`);
        }
      }

      // P0-R2-02 + P1-02: Re-check stopGeneration, cancelEpoch, authEpoch AND live strict egress state RIGHT BEFORE mkdir/spawn!
      if (
        getAccountCancelEpoch(input.engine, accountId) !== startCancelEpoch ||
        getAccountAuthEpoch(input.engine, accountId) !== startEpoch
      ) {
        throw new Error(`Headless ${input.engine} login aborted: account was modified or deleted before spawn`);
      }
      let proxyEnv: Record<string, string> = {};
      if (allowDirect) {
        if (this.stopGeneration !== startGen) {
          throw new Error(`Headless ${input.engine} login aborted: stopAll occurred before spawn`);
        }
      } else {
        if (this.stopGeneration !== startGen || !input.egressGuard?.isStrict || !input.egressGuard.getStatus().verified) {
          throw new Error(`Headless ${input.engine} login aborted: egress violation or stopAll occurred before spawn`);
        }
        proxyEnv = input.egressGuard.getAgentProxyEnv();
        if (!proxyEnv.HTTPS_PROXY && !proxyEnv.HTTP_PROXY) {
          throw new Error(
            `Headless ${input.engine} login refused: EgressGuard did not provide an active HTTP/HTTPS proxy`,
          );
        }
      }

      fs.mkdirSync(input.authDir, { recursive: true, mode: 0o700 });
      const jobId = `login_${crypto.randomBytes(5).toString("hex")}`;
      const env = buildMinimalLoginEnv(proxyEnv);

      let cmd = input.executable;
      let args: string[];
      if (input.engine === "agy") {
        // Remove ALL_PROXY for agy (prevents python-socks error; uses HTTP_PROXY/HTTPS_PROXY HTTP-CONNECT bridge!)
        delete env.ALL_PROXY;
        delete env.all_proxy;
        env.GEMINI_HOME = input.authDir;
        env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
        env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
        env.AGY_ACP_FORCE_FILE_STORAGE = "1";
        env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
        env.SSL_CERT_FILE = env.SSL_CERT_FILE || "/etc/ssl/certs/ca-certificates.crt";
        args = [
          "acp",
          "--login",
          "--gemini-dir",
          input.authDir,
          "--app-data-dir",
          "antigravity-acp",
        ];
      } else if (input.engine === "codex") {
        env.CODEX_HOME = input.authDir;
        env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "T3 Code";
        args = ["login", "--device-auth"];
      } else {
        env.CLAUDE_CONFIG_DIR = input.authDir;
        env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
        env.BROWSER = "true";
        args = ["auth", "login"];
      }

      if (/\.m?js$/i.test(cmd)) {
        args = [cmd, ...args];
        cmd = process.execPath;
      }

      const child = spawn(cmd, args, {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      childSpawned = true;

      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((r) => {
        resolveExit = r;
      });

      const job: InternalLoginJob = {
        jobId,
        engine: input.engine,
        accountId,
        status: "starting",
        authUrl: null,
        outputTail: [],
        startedAt: new Date().toISOString(),
        finishedAt: null,
        error: null,
        child,
        exited: false,
        exitPromise,
        stdoutRemainder: "",
        stderrRemainder: "",
      };

      const consumeLine = (rawLine: string) => {
        const clean = rawLine.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trim();
        if (!clean) return;
        const bounded = clean.slice(0, 1024);
        job.outputTail.push(bounded);
        if (job.outputTail.length > 40) job.outputTail.shift();
        const urlMatch = URL_RE.exec(bounded);
        if (urlMatch && !job.authUrl) {
          job.authUrl = urlMatch[0];
          if (job.status === "starting") {
            job.status = "awaiting_code";
          }
        }
      };

      // P1-R2-11: Only extract URLs from complete lines (or when followed by whitespace), never half-streamed chunks!
      const pushChunk = (stream: "stdout" | "stderr", chunk: string) => {
        const prev = stream === "stdout" ? job.stdoutRemainder : job.stderrRemainder;
        const combined = prev + chunk;
        const lines = combined.split(/\r?\n/);
        const remainder = lines.pop() ?? "";
        if (stream === "stdout") job.stdoutRemainder = remainder.slice(0, 2048);
        else job.stderrRemainder = remainder.slice(0, 2048);
        for (const l of lines) consumeLine(l);
        // Only match remainder if URL is clearly delimited by trailing whitespace
        const delimitedUrl = /(https:\/\/[^\s"'<>]+)\s/.exec(remainder);
        if (delimitedUrl && !job.authUrl) {
          job.authUrl = delimitedUrl[1]!;
          if (job.status === "starting") job.status = "awaiting_code";
        }
      };

      child.stdin?.on("error", () => {
        // Prevent EPIPE on closed stdin from crashing Host
      });
      child.stdout?.on("data", (buf: Buffer) => pushChunk("stdout", buf.toString("utf8")));
      child.stderr?.on("data", (buf: Buffer) => pushChunk("stderr", buf.toString("utf8")));

      const finalizeJob = (status: HeadlessLoginJob["status"], error: string | null) => {
        if (job.exited) return;
        if (job.stdoutRemainder) consumeLine(job.stdoutRemainder);
        if (job.stderrRemainder) consumeLine(job.stderrRemainder);
        job.stdoutRemainder = "";
        job.stderrRemainder = "";
        if (job.timer) clearTimeout(job.timer);
        if (job.killEscalationTimer) clearTimeout(job.killEscalationTimer);
        job.exited = true;
        job.child = null;
        job.finishedAt = new Date().toISOString();
        if (job.status !== "cancelled") {
          job.status = status;
          job.error = error;
        }
        // Invalidate any older in-flight session OAuth snapshots when a manual login finishes
        bumpAccountAuthEpoch(input.engine, accountId);
        releaseAccountLogin(input.engine, accountId, loginOwnerTag);
        resolveExit();
        this.pruneOldJobs();
      };

      child.on("error", (err) => {
        // P1-04: Only treat `error` as terminal exit when the child NEVER spawned (`pid === undefined`)!
        // Signal delivery errors on an already-spawned child do NOT mean the process has exited.
        if (child.pid === undefined) {
          finalizeJob("failed", err.message);
        } else {
          job.error = job.error || err.message;
        }
      });

      child.on("close", (code) => {
        if (code === 0) {
          finalizeJob("completed", null);
        } else {
          finalizeJob("failed", job.error || `Login process exited with code ${code}`);
        }
      });

      job.timer = setTimeout(() => {
        if (!job.exited && job.child) {
          job.error = "Login timed out after 5 minutes";
          try {
            job.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 5 * 60 * 1000);
      job.timer.unref?.();

      this.jobs.set(jobId, job);
      this.pruneOldJobs();
      // Give CLI ~800ms to emit OAuth URL before returning initial response
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 800))]);
      return this.toPublicJob(job);
      } finally {
        if (!childSpawned) {
          releaseAccountLogin(input.engine, accountId, loginOwnerTag);
        }
      }
    } finally {
      releaseLock();
      if (this.startLocks.get(lockKey) === chained) {
        this.startLocks.delete(lockKey);
      }
    }
  }

  submitLoginCode(jobId: string, code: string): HeadlessLoginJob {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Login job not found: ${jobId}`);
    if (job.exited || !job.child || !job.child.stdin || job.child.stdin.destroyed) {
      throw new Error("Login process is no longer waiting for input");
    }
    const clean = code.replace(/[\r\n]/g, "").trim();
    if (!clean) throw new Error("Authorization code cannot be empty");
    job.child.stdin.write(`${clean}\n`, "utf8");
    return this.toPublicJob(job);
  }

  async cancelJob(jobId: string): Promise<HeadlessLoginJob | null> {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    job.status = "cancelled";
    if (!job.exited && job.child) {
      try {
        job.child.kill("SIGTERM");
      } catch {
        // ignore
      }
      job.killEscalationTimer = setTimeout(() => {
        if (!job.exited && job.child) {
          try {
            job.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 2000);
      job.killEscalationTimer.unref?.();
      await Promise.race([job.exitPromise, new Promise((r) => setTimeout(r, 2500))]);
    }
    return this.toPublicJob(job);
  }

  listJobs(): HeadlessLoginJob[] {
    return [...this.jobs.values()]
      .map((j) => this.toPublicJob(j))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, 10);
  }

  stopAll(reason = "Cancelled"): void {
    // P0-R2-02: Synchronously invalidate ALL pending/in-flight startHeadlessLogin() calls!
    this.stopGeneration += 1;
    for (const job of this.jobs.values()) {
      if (job.timer) clearTimeout(job.timer);
      if (job.killEscalationTimer) clearTimeout(job.killEscalationTimer);
      if (!job.exited && job.child) {
        job.status = "cancelled";
        job.error = reason;
        try {
          job.child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
    this.jobs.clear();
  }

  private toPublicJob(job: InternalLoginJob): HeadlessLoginJob {
    return {
      jobId: job.jobId,
      engine: job.engine,
      accountId: job.accountId,
      status: job.status,
      authUrl: job.authUrl,
      outputTail: [...job.outputTail],
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error,
    };
  }
}
