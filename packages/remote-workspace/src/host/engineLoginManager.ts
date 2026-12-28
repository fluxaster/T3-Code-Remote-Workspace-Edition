import { buildAgyRuntimeProfile } from "./agyRuntimeProfile.ts";
import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentEngineKind } from "../protocol/types.ts";
import type { EgressGuard } from "./egressGuard.ts";
import {
  bumpAccountAuthEpoch,
  bumpAccountCancelEpoch,
  CLAUDE_SETUP_TOKEN_FILE,
  clearClaudeSetupToken,
  getAccountAuthEpoch,
  getAccountCancelEpoch,
  isAccountLoginActive,
  isValidAgyCredentialPayload,
  AGY_UNIFIED_MARKER,
  agyTokenPriority,
  resolveActiveAgyCredential,
  isValidClaudeSetupToken,
  maskSecretToken,
  redactSecrets,
  releaseAccountLogin,
  tryAcquireAccountLogin,
  withAccountAuthLock,
  writeClaudeSetupToken,
} from "./accountAuthSync.ts";
import { inspectAccountTokenState, type AccountAuthMode } from "./oauthRefreshManager.ts";

export type HeadlessLoginMode = "oauth" | "setup-token";

export interface EngineAuthFileStatus {
  engine: AgentEngineKind;
  accountId?: string;
  authDir: string;
  authMode: AccountAuthMode;
  authenticated: boolean;
  hasRefreshToken: boolean;
  expiresAt: string | null;
  lastRefreshedAt: string | null;
  tokenPreview?: string;
  detail: string;
  updatedAt: string | null;
}

export interface HeadlessLoginJob {
  jobId: string;
  engine: AgentEngineKind;
  accountId: string;
  mode: HeadlessLoginMode;
  status: "starting" | "awaiting_code" | "completed" | "failed" | "cancelled";
  authUrl: string | null;
  outputTail: string[];
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

interface InternalLoginJob extends HeadlessLoginJob {
  child: ChildProcess | null;
  /** Actual child process group ID inside the Linux PTY bridge (for direct SIGTERM/SIGKILL cleanup). */
  ptyChildPgid: number | null;
  exited: boolean;
  exitPromise: Promise<void>;
  timer?: NodeJS.Timeout;
  killEscalationTimer?: NodeJS.Timeout;
  stdoutRemainder: string;
  stderrRemainder: string;
  /** True when spawned via wide PTY bridge (`claude setup-token`) requiring `\r` for Enter */
  usesPty: boolean;
  /** Isolated login output, published only after validation under the account lock. */
  ephemeralConfigDir?: string;
  timedOut: boolean;
  finalizing: boolean;
  /** True once credentials have been durably committed inside the auth lock (post-commit cancel cannot revert status). */
  committed: boolean;
}

const URL_RE = /https:\/\/[^\s"'<>]+/i;
const OSC8_URL_RE = /\x1b\]8;[^;\x07\x1b]*;(https:\/\/[^\x07\x1b\s]+)(?:\x07|\x1b\\)/gi;
const SETUP_TOKEN_PREFIX = "sk-ant-oat01-";
const SETUP_TOKEN_TOKEN_RE = /sk-ant-oat01-[A-Za-z0-9_-]{20,256}/g;
const MAX_STORED_JOBS = 20;
const MAX_SETUP_TOKEN_BUFFER_CHARS = 256 * 1024;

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

/**
 * Stateful terminal escape stripper preserving cross-chunk ANSI CSI / OSC / DCS state so split
 * sequences like `tokenPart1\x1b[` + `32mtokenPart2` NEVER leak control bytes or split tokens!
 */
class StatefulAnsiStripper {
  private mode: "text" | "esc" | "csi" | "osc" | "osc_esc" = "text";

  feed(chunk: string): string {
    let out = "";
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!;
      const code = chunk.charCodeAt(i);
      if (this.mode === "text") {
        if (code === 0x1b) {
          this.mode = "esc";
        } else if (code === 0x0a || code === 0x0d || code === 0x09 || code >= 0x20) {
          if (code !== 0x7f) out += ch;
        }
      } else if (this.mode === "esc") {
        if (ch === "[") {
          this.mode = "csi";
        } else if (ch === "]") {
          this.mode = "osc";
        } else {
          // Single-char escape sequence
          this.mode = "text";
        }
      } else if (this.mode === "csi") {
        if (code >= 0x40 && code <= 0x7e) {
          this.mode = "text";
        }
      } else if (this.mode === "osc") {
        if (code === 0x07) {
          this.mode = "text";
        } else if (code === 0x1b) {
          this.mode = "osc_esc";
        }
      } else if (this.mode === "osc_esc") {
        this.mode = ch === "\\" ? "text" : "osc";
      }
    }
    return out;
  }
}

/**
 * Lightweight self-contained wide-PTY bridge for Unix (`claude setup-token` requires a real TTY
 * with wide columns so Ink TUI renders the full OSC-8 manual-code authorization URL without wrapping).
 *
 * Hard process-tree guarantees (Fixes P0-06):
 *  1) Sets Linux `PR_SET_PDEATHSIG(SIGKILL)` in child preexec_fn so if Python is ever SIGKILL'd,
 *     the kernel immediately kills the Claude process.
 *  2) Emits `@@T3_PTY_PGID=<pid>@@` on stderr so Node can also directly kill `-pgid` on timeout/cancel/stopAll.
 *  3) Terminates child process group immediately on SIGTERM, SIGINT, OR stdin EOF.
 *  4) Loops `os.write` until all bytes are flushed (handles short writes & EINTR).
 */
const PYTHON_PTY_BRIDGE = `
import ctypes, errno, fcntl, os, pty, select, signal, struct, subprocess, sys, termios

def write_all(fd, data):
    view = memoryview(data)
    written = 0
    while written < len(view):
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                raise OSError(errno.EPIPE, "short write")
            written += n
        except InterruptedError:
            continue

def child_preexec():
    os.setsid()
    try:
        libc = ctypes.CDLL("libc.so.6")
        PR_SET_PDEATHSIG = 1
        rc = libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL)
        if rc != 0:
            os._exit(126)
        if os.getppid() == 1:
            os._exit(126)
    except OSError:
        pass

cmd = sys.argv[1:]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 600, 0, 0))
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 600, 0, 0))

proc = subprocess.Popen(
    cmd,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    preexec_fn=child_preexec,
    close_fds=True,
)
os.close(slave)

try:
    sys.stderr.write(f"@@T3_PTY_PGID={proc.pid}@@\\n")
    sys.stderr.flush()
except Exception:
    pass

def kill_child_group(sig):
    try:
        os.killpg(proc.pid, sig)
    except Exception:
        try:
            proc.send_signal(sig)
        except Exception:
            pass

def terminate_child_and_wait():
    # Always signal the entire child process group (even if direct child already exited, lingering sub-processes may remain!)
    kill_child_group(signal.SIGTERM)
    if proc.poll() is None:
        try:
            proc.wait(timeout=1.5)
        except Exception:
            pass
    kill_child_group(signal.SIGKILL)
    if proc.poll() is None:
        try:
            proc.wait(timeout=1.0)
        except Exception:
            pass

def handle_signal(signum, _frame):
    terminate_child_and_wait()
    try:
        os.close(master)
    except Exception:
        pass
    sys.exit(128 + signum)

signal.signal(signal.SIGTERM, handle_signal)
signal.signal(signal.SIGINT, handle_signal)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()

try:
    while True:
        try:
            ready, _, _ = select.select([master, stdin_fd], [], [], 0.25)
        except InterruptedError:
            continue
        if master in ready:
            try:
                data = os.read(master, 8192)
            except OSError:
                data = b""
            if not data:
                break
            try:
                write_all(stdout_fd, data)
            except OSError:
                terminate_child_and_wait()
                break
        if stdin_fd in ready:
            try:
                in_data = os.read(stdin_fd, 4096)
            except OSError:
                in_data = b""
            if not in_data:
                # Stdin closed (parent gone or explicitly closed): cleanly terminate child group!
                terminate_child_and_wait()
                break
            try:
                write_all(master, in_data)
            except OSError:
                break
        if proc.poll() is not None:
            while True:
                try:
                    r2, _, _ = select.select([master], [], [], 0.05)
                except InterruptedError:
                    continue
                if not r2:
                    break
                try:
                    tail = os.read(master, 8192)
                except OSError:
                    break
                if not tail:
                    break
                try:
                    write_all(stdout_fd, tail)
                except OSError:
                    break
            break
finally:
    try:
        os.close(master)
    except Exception:
        pass
    terminate_child_and_wait()

rc = proc.wait()
sys.exit(rc if rc is not None else 1)
`.trim();

function stripTerminalEscapes(raw: string): string {
  const s = new StatefulAnsiStripper();
  return s.feed(raw);
}

const CLAUDE_OFFICIAL_AUTH_HOSTS = new Set([
  "claude.ai",
  "platform.claude.com",
  "console.anthropic.com",
]);

function isLoopbackHost(hostname: string): boolean {
  const h = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "::" || h === "0.0.0.0" || h === "0") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^::ffff:127\./i.test(h)) return true;
  return false;
}

const SENSITIVE_URL_PARAM_RE =
  /^(?:access_token|refresh_token|id_token|token|api_key|client_secret|oauth_token)$/i;
const SECRET_VALUE_IN_URL_RE =
  /\b(?:sk-ant-|sk-[A-Za-z0-9_-]{16,}|rt\.[A-Za-z0-9._-]{12,}|Bearer\s+)/i;

function isAcceptableAuthUrl(
  engine: AgentEngineKind,
  url: string,
  mode: HeadlessLoginMode = "oauth",
): boolean {
  const clean = url.replace(/[),.;]+$/, "");
  // P2-R3-01: Reject raw OR URL-encoded secret material before accepting any auth URL
  if (clean.includes(SETUP_TOKEN_PREFIX) || SECRET_VALUE_IN_URL_RE.test(clean)) return false;
  try {
    const decodedFull = decodeURIComponent(clean);
    if (decodedFull.includes(SETUP_TOKEN_PREFIX) || SECRET_VALUE_IN_URL_RE.test(decodedFull))
      return false;
  } catch {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (isLoopbackHost(parsed.hostname)) return false;

  // Reject sensitive token parameter names OR encoded secret values in ANY query param (Fixes P2-R3-01!)
  for (const [k, v] of parsed.searchParams.entries()) {
    if (SENSITIVE_URL_PARAM_RE.test(k)) return false;
    if (v.includes(SETUP_TOKEN_PREFIX) || SECRET_VALUE_IN_URL_RE.test(v)) return false;
    try {
      const dv = decodeURIComponent(v);
      if (dv.includes(SETUP_TOKEN_PREFIX) || SECRET_VALUE_IN_URL_RE.test(dv)) return false;
    } catch {
      // ignore invalid secondary percent encoding
    }
  }

  if (engine === "claude") {
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (!CLAUDE_OFFICIAL_AUTH_HOSTS.has(host)) return false;
    // Exact authorization path only (Fixes P2-R2-01!)
    if (parsed.pathname !== "/oauth/authorize") return false;
    if (parsed.search.length <= 2) return false;
    // Reject ANY redirect_uri that is unparseable, non-HTTPS, loopback, or outside official manual callback path
    const redirectUris = parsed.searchParams.getAll("redirect_uri");
    for (const redir of redirectUris) {
      let decoded = redir;
      try {
        decoded = decodeURIComponent(redir);
      } catch {
        return false;
      }
      if (decoded.includes(SETUP_TOKEN_PREFIX) || SECRET_VALUE_IN_URL_RE.test(decoded))
        return false;
      let rUrl: URL;
      try {
        rUrl = new URL(decoded);
      } catch {
        return false;
      }
      if (isLoopbackHost(rUrl.hostname)) return false;
      if (rUrl.protocol !== "https:") return false;
      const rHost = rUrl.hostname.toLowerCase().replace(/\.+$/, "");
      if (mode === "setup-token") {
        if (!CLAUDE_OFFICIAL_AUTH_HOSTS.has(rHost)) return false;
        if (rUrl.pathname !== "/oauth/code/callback") return false;
      } else if (CLAUDE_OFFICIAL_AUTH_HOSTS.has(rHost)) {
        if (rUrl.pathname !== "/oauth/code/callback") return false;
      }
    }
    return true;
  }
  return true;
}

function extractOsc8AuthUrl(
  engine: AgentEngineKind,
  rawChunk: string,
  mode: HeadlessLoginMode,
): string | null {
  OSC8_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = OSC8_URL_RE.exec(rawChunk)) !== null) {
    const candidate = m[1]!.replace(/[),.;]+$/, "");
    if (isAcceptableAuthUrl(engine, candidate, mode)) return candidate;
  }
  return null;
}

function extractAuthUrlFromCompleteLine(
  engine: AgentEngineKind,
  rawLine: string,
  mode: HeadlessLoginMode,
): string | null {
  const osc = extractOsc8AuthUrl(engine, rawLine, mode);
  if (osc) return osc;
  const plain = stripTerminalEscapes(rawLine);
  const plainMatch = URL_RE.exec(plain);
  if (plainMatch) {
    const candidate = plainMatch[0].replace(/[),.;]+$/, "");
    if (isAcceptableAuthUrl(engine, candidate, mode)) return candidate;
  }
  return null;
}

/**
 * Extracts a single unambiguous `sk-ant-oat01-...` setup-token from the COMPLETE stripped output
 * of a `claude setup-token` process that exited with code 0.
 *
 * Safety invariants (Fixes P0-01):
 *  - Operates ONCE on the complete single-pass output (never double-scanned across chunks/lines).
 *  - Rejects hard-wrapped tokens (detected when the token reaches the end of a line and the very
 *    next non-empty line is a bare base64url continuation without spaces/punctuation) rather than
 *    saving a truncated prefix!
 *  - Rejects ambiguous output containing multiple distinct `sk-ant-oat01-...` values.
 *  - Rejects tokens that run directly into unexpected trailing non-whitespace characters.
 */
export function extractSetupTokenFromCompletedOutput(
  fullStrippedOutput: string,
  options?: { overflowed?: boolean },
):
  | {
      ok: true;
      token: string;
    }
  | {
      ok: false;
      reason: string;
    } {
  if (options?.overflowed) {
    return {
      ok: false,
      reason:
        "CLI output exceeded safe buffer limit; refusing to persist potentially truncated token",
    };
  }
  if (!fullStrippedOutput || !fullStrippedOutput.includes(SETUP_TOKEN_PREFIX)) {
    return { ok: false, reason: "CLI exited cleanly without emitting a sk-ant-oat01-... token" };
  }

  // Split on CRLF, LF, AND standalone CR so terminal carriage-return redraws never look like valid trailing space (Fixes P0-R2-01!)
  const lines = fullStrippedOutput.split(/\r\n|\r|\n/);
  const candidates = new Set<string>();
  let sawHardWrap = false;
  let sawMalformed = false;

  const findNextNonEmptyLine = (startIdx: number): string => {
    for (let j = startIdx + 1; j < lines.length; j++) {
      const trimmed = lines[j]!.trim();
      if (trimmed.length > 0) return trimmed;
    }
    return "";
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.includes(SETUP_TOKEN_PREFIX)) continue;

    const nextNonEmpty = findNextNonEmptyLine(i);
    // Strip optional single trailing closing quote/backtick before checking continuation so `"part1\r\npart2"` is caught! (Fixes P0-R3-01!)
    const nextStripped = nextNonEmpty.replace(/["'`]+$/, "");
    const nextLooksLikeTokenCont =
      nextStripped.length > 0 &&
      /^[A-Za-z0-9_-]+$/.test(nextStripped) &&
      !nextStripped.startsWith(SETUP_TOKEN_PREFIX);

    // Inspect EVERY occurrence of `sk-ant-oat01-` on this line so a valid token NEVER masks a malformed one on the same line! (Fixes P0-R3-01!)
    let searchFrom = 0;
    while (searchFrom < line.length) {
      const pos = line.indexOf(SETUP_TOKEN_PREFIX, searchFrom);
      if (pos === -1) break;
      searchFrom = pos + SETUP_TOKEN_PREFIX.length;

      // Read full maximal token-charset span starting at `pos`
      const sliceFromPos = line.slice(pos);
      const spanMatch = /^sk-ant-oat01-[A-Za-z0-9_-]*/.exec(sliceFromPos);
      const tok = spanMatch ? spanMatch[0] : SETUP_TOKEN_PREFIX;
      const endPos = pos + tok.length;
      const beforeCh = pos > 0 ? line[pos - 1]! : " ";
      const afterCh = endPos < line.length ? line[endPos]! : "";

      const validLeft = /[\s"'`<=:]/.test(beforeCh);
      const validRight = afterCh === "" || /[\s"'`>,.;)]/.test(afterCh);
      if (!validLeft || !validRight) {
        sawMalformed = true;
        continue;
      }

      // Opening quote MUST have matching closing quote on the SAME line (catches `"T1\r\nT2"` wraps!)
      const isOpeningQuote = beforeCh === '"' || beforeCh === "'" || beforeCh === "`";
      if (isOpeningQuote && afterCh !== beforeCh) {
        sawHardWrap = true;
        continue;
      }

      // Check trailing text on the same line after token (+ optional matching closing quote)
      const afterQuotePos = isOpeningQuote ? endPos + 1 : endPos;
      const trailingAfterTok = line.slice(afterQuotePos).trim();
      // Reject same-line space-separated continuation (even a single char like `T.slice(0,-1) + " " + T.slice(-1)`)! (Fixes P0-R4-01!)
      if (trailingAfterTok.length > 0 && !/^[,.;)>]+$/.test(trailingAfterTok)) {
        sawHardWrap = true;
        continue;
      }

      // If token reaches end of line (ignoring whitespace) and next non-empty line is a bare token-charset word, reject wrap!
      if (trailingAfterTok === "" && nextLooksLikeTokenCont) {
        sawHardWrap = true;
        continue;
      }

      if (isValidClaudeSetupToken(tok)) {
        candidates.add(tok);
      } else {
        sawMalformed = true;
      }
    }
  }

  // Reject malformed / wrapped output with HIGHEST priority before accepting any candidate (Fixes P0-R2-01!)
  if (sawHardWrap) {
    return {
      ok: false,
      reason: "Detected line-wrapped setup-token output; refusing to persist truncated token",
    };
  }
  if (sawMalformed) {
    return { ok: false, reason: "Detected malformed setup-token boundary; refusing to persist" };
  }
  if (candidates.size > 1) {
    return {
      ok: false,
      reason: "Detected multiple distinct setup-token candidates; refusing ambiguous save",
    };
  }
  if (candidates.size === 1) {
    return { ok: true, token: [...candidates][0]! };
  }
  return { ok: false, reason: "No valid sk-ant-oat01-... token found in CLI output" };
}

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

function killJobProcessTree(job: InternalLoginJob, sig: NodeJS.Signals): void {
  const child = job.child;
  if (process.platform !== "win32") {
    // 1. Kill inner PTY Claude process group directly when known (Fixes P0-06!)
    if (job.ptyChildPgid && job.ptyChildPgid > 0) {
      try {
        process.kill(-job.ptyChildPgid, sig);
      } catch {
        try {
          process.kill(job.ptyChildPgid, sig);
        } catch {
          // already exited
        }
      }
    }
    // 2. Kill wrapper / direct child process group
    if (child?.pid && child.pid > 0) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {
        // fallback below
      }
    }
  }
  if (child) {
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
  }
}

/** Publish a verified login under the account lock. Roll back only paths mutated by this job. */
function publishLoginFiles(
  targetAuthDir: string,
  stagedBuffers: ReadonlyMap<string, Buffer>,
  remove: readonly string[],
  verify: () => void,
): void {
  fs.mkdirSync(targetAuthDir, { recursive: true, mode: 0o700 });
  const backupTargets = new Set([...stagedBuffers.keys(), ...remove]);
  const originalBackups = new Map<string, Buffer | null>();
  // P1-R5-02 + P1-R6-02: ONLY explicit ENOENT may be recorded as null (absent); symlinks,
  // non-regular files, and ANY non-ENOENT lstat/read error abort BEFORE disk mutation!
  for (const rel of backupTargets) {
    const dstFile = path.join(targetAuthDir, rel);
    try {
      const st = fs.lstatSync(dstFile);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Unsafe OAuth credential target: ${rel}`);
      }
      originalBackups.set(rel, fs.readFileSync(dstFile));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        originalBackups.set(rel, null);
      } else {
        throw err;
      }
    }
  }

  const atomicWriteWithCleanup = (dstPath: string, data: Buffer) => {
    const tmpFile = `${dstPath}.login.${crypto.randomBytes(6).toString("hex")}.tmp`;
    let ren = false;
    try {
      fs.writeFileSync(tmpFile, data, { mode: 0o600, flag: "wx" });
      fs.renameSync(tmpFile, dstPath);
      ren = true;
      try {
        fs.chmodSync(dstPath, 0o600);
      } catch {
        // ignore on Windows
      }
    } finally {
      if (!ren) {
        try {
          if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
        } catch {
          // ignore
        }
      }
    }
  };

  const unlinkStrictUnlessEnoent = (dstPath: string): boolean => {
    try {
      fs.unlinkSync(dstPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return false;
      }
      throw err;
    }
  };
  const mutated = new Set<string>();
  try {
    for (const [rel, data] of stagedBuffers) {
      atomicWriteWithCleanup(path.join(targetAuthDir, rel), data);
      mutated.add(rel);
    }
    for (const rel of remove) {
      if (
        !stagedBuffers.has(rel) &&
        originalBackups.get(rel) !== null &&
        unlinkStrictUnlessEnoent(path.join(targetAuthDir, rel))
      )
        mutated.add(rel);
    }
    verify();
  } catch (error) {
    const failures: unknown[] = [error];
    for (const rel of [...mutated].reverse()) {
      const original = originalBackups.get(rel)!;
      const file = path.join(targetAuthDir, rel);
      try {
        if (original === null) unlinkStrictUnlessEnoent(file);
        else atomicWriteWithCleanup(file, original);
      } catch (rollbackError) {
        failures.push(rollbackError);
      }
    }
    if (failures.length > 1)
      throw new AggregateError(failures, "OAuth publication and rollback failed");
    throw error;
  }
}

function agyLoginVersion(dir: string): string | null {
  const active = resolveActiveAgyCredential(dir);
  if (!active) return null;
  return JSON.stringify([
    active.srcTokenPath,
    active.hasSourceUnifiedMarker,
    crypto.createHash("sha256").update(fs.readFileSync(active.srcTokenPath)).digest("hex"),
  ]);
}

function publishAgyLogin(staging: string, target: string): void {
  const active = resolveActiveAgyCredential(staging);
  const invalid =
    "Agy login exited successfully but no valid OAuth credential was found in the account directory.";
  if (!active) throw new Error(invalid);
  const token = fs.readFileSync(active.srcTokenPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(token.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(invalid);
    throw error;
  }
  if (!isValidAgyCredentialPayload(parsed)) throw new Error(invalid);

  // Use the native ACP directory even when a CLI emits its token at the profile root.
  const acp = path.join(target, "antigravity-acp");
  fs.mkdirSync(acp, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(acp).isDirectory()) throw new Error("Unsafe Agy login destination");
  const files = new Map([[active.tokenName, token]]);
  // Switch the native selector without removing inactive credentials.
  const useUnified = active.needsShadowUnifiedMarker;
  const priority = agyTokenPriority(useUnified);
  const superseded = priority.slice(0, priority.indexOf(active.tokenName));
  if (useUnified) files.set(AGY_UNIFIED_MARKER, Buffer.alloc(0));
  else superseded.push(AGY_UNIFIED_MARKER);
  publishLoginFiles(acp, files, superseded, () => {
    const selected = resolveActiveAgyCredential(target);
    if (
      selected?.srcTokenPath !== path.join(acp, active.tokenName) ||
      !fs.readFileSync(selected.srcTokenPath).equals(token)
    ) {
      throw new Error("Published Agy OAuth identity mismatch");
    }
  });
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
    const inspected = inspectAccountTokenState(engine, authDir);
    return {
      engine,
      accountId,
      authDir,
      authMode: inspected.authMode,
      authenticated: inspected.authenticated,
      hasRefreshToken: inspected.hasRefreshToken,
      expiresAt: inspected.expiresAt,
      lastRefreshedAt: inspected.lastRefreshedAt,
      ...(inspected.tokenPreview ? { tokenPreview: inspected.tokenPreview } : {}),
      detail: inspected.detail,
      updatedAt: inspected.lastRefreshedAt,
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
   * Supports `mode: "setup-token"` for Claude:
   *  - Runs `claude setup-token` inside a wide 600-col PTY (`PR_SET_PDEATHSIG` + tracked PGID).
   *  - Extracts validated official OSC-8 manual-code URL (rejects all localhost/loopback callbacks).
   *  - Submits pasted authorization code with `\r`.
   *  - Uses allowlist-only status lines in `outputTail` (ZERO raw PTY echo/token exposure!).
   *  - Extracts `sk-ant-oat01-...` ONCE at clean exit (`code === 0`, non-cancelled, non-wrapped)
   *    and commits atomically under `withAccountAuthLock` with lock-internal cancellation guard.
   */
  async startHeadlessLogin(input: {
    engine: AgentEngineKind;
    accountId?: string;
    mode?: HeadlessLoginMode;
    executable: string | undefined;
    authDir: string | undefined;
    egressGuard: EgressGuard | undefined;
    allowDirectEgress?: boolean;
  }): Promise<HeadlessLoginJob> {
    const accountId = input.accountId?.trim().toLowerCase() || "default";
    const mode: HeadlessLoginMode =
      input.engine === "claude" && input.mode === "setup-token" ? "setup-token" : "oauth";
    if (input.mode === "setup-token" && input.engine !== "claude") {
      throw new Error("setup-token mode is supported for Claude only");
    }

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
        if (
          existing.engine === input.engine &&
          existing.accountId === accountId &&
          !existing.exited
        ) {
          await this.cancelJob(existing.jobId);
          if (!existing.exited) {
            throw new Error(
              `Previous ${input.engine}/${accountId} login process did not exit cleanly; refusing concurrent login`,
            );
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
      let ephemeralConfigDir: string | undefined;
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
            throw new Error(
              `Headless ${input.engine} login aborted: account or egress invalidated during verification`,
            );
          }
        }

        // P0-R2-02 + P1-02: Re-check stopGeneration, cancelEpoch, authEpoch AND live strict egress state RIGHT BEFORE mkdir/spawn!
        if (
          getAccountCancelEpoch(input.engine, accountId) !== startCancelEpoch ||
          getAccountAuthEpoch(input.engine, accountId) !== startEpoch
        ) {
          throw new Error(
            `Headless ${input.engine} login aborted: account was modified or deleted before spawn`,
          );
        }
        let proxyEnv: Record<string, string> = {};
        if (allowDirect) {
          if (this.stopGeneration !== startGen) {
            throw new Error(
              `Headless ${input.engine} login aborted: stopAll occurred before spawn`,
            );
          }
        } else {
          if (
            this.stopGeneration !== startGen ||
            !input.egressGuard?.isStrict ||
            !input.egressGuard.getStatus().verified
          ) {
            throw new Error(
              `Headless ${input.engine} login aborted: egress violation or stopAll occurred before spawn`,
            );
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
        const agyVersion = input.engine === "agy" ? agyLoginVersion(input.authDir) : null;
        if (input.engine === "agy")
          ephemeralConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-agy-login-"));
        const env = ephemeralConfigDir
          ? buildAgyRuntimeProfile(ephemeralConfigDir, proxyEnv)
          : buildMinimalLoginEnv(proxyEnv);
        const isJsScript = /\.m?js$/i.test(input.executable);
        let cmd = input.executable;
        let args: string[];
        let usesPty = false;

        if (input.engine === "agy") {
          env.BROWSER = "echo";
          args = [
            "acp",
            "--login",
            "--gemini-dir",
            env.GEMINI_HOME!,
            "--app-data-dir",
            "antigravity-acp",
          ];
        } else if (input.engine === "codex") {
          env.CODEX_HOME = input.authDir;
          env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "T3 Code";
          args = ["login", "--device-auth"];
        } else if (mode === "setup-token") {
          ephemeralConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-claude-setup-token-"));
          delete env.CLAUDE_CODE_OAUTH_TOKEN;
          delete env.ANTHROPIC_API_KEY;
          env.HOME = ephemeralConfigDir;
          env.USERPROFILE = ephemeralConfigDir;
          env.CLAUDE_CONFIG_DIR = path.join(ephemeralConfigDir, "claude");
          fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true, mode: 0o700 });
          env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
          env.DISABLE_AUTOUPDATER = "1";
          env.BROWSER = "true";
          env.TERM = "xterm-256color";
          env.COLUMNS = "600";
          env.LINES = "40";
          args = ["setup-token"];
          usesPty = true;
        } else {
          // P1-R3-03: Run standard Claude OAuth login in an isolated staging dir too so a cancelled login
          // NEVER leaves stale `.credentials.json` inside `targetAuthDir`!
          ephemeralConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-claude-oauth-login-"));
          delete env.CLAUDE_CODE_OAUTH_TOKEN;
          delete env.ANTHROPIC_API_KEY;
          env.HOME = ephemeralConfigDir;
          env.USERPROFILE = ephemeralConfigDir;
          env.CLAUDE_CONFIG_DIR = path.join(ephemeralConfigDir, "claude");
          fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true, mode: 0o700 });
          env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
          env.DISABLE_AUTOUPDATER = "1";
          env.BROWSER = "true";
          args = ["auth", "login"];
        }

        if (isJsScript) {
          args = [cmd, ...args];
          cmd = process.execPath;
        }

        // On Unix, real `claude setup-token` binary requires a wide PTY (plain pipes produce 0 bytes!).
        if (usesPty && process.platform !== "win32" && !isJsScript) {
          args = ["-u", "-c", PYTHON_PTY_BRIDGE, cmd, ...args];
          cmd = "python3";
        }

        const child = spawn(cmd, args, {
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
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
          mode,
          status: "starting",
          authUrl: null,
          outputTail:
            mode === "setup-token"
              ? ["[setup-token] Started official claude setup-token session via verified egress"]
              : [],
          startedAt: new Date().toISOString(),
          finishedAt: null,
          error: null,
          child,
          ptyChildPgid: null,
          exited: false,
          exitPromise,
          stdoutRemainder: "",
          stderrRemainder: "",
          usesPty,
          ...(ephemeralConfigDir !== undefined ? { ephemeralConfigDir } : {}),
          timedOut: false,
          finalizing: false,
          committed: false,
        };

        const targetAuthDir = input.authDir;
        const stdoutAnsiStripper = new StatefulAnsiStripper();
        const stderrAnsiStripper = new StatefulAnsiStripper();
        // Single-pass stripped output buffers (kept private to closure & cleared on finalize — NEVER exposed in outputTail!)
        let setupTokenStdoutAccum = "";
        let setupTokenStderrAccum = "";
        let setupTokenOverflowed = false;
        let pgidControlCarry = "";

        const appendSafeStatus = (msg: string) => {
          job.outputTail.push(redactSecrets(msg).slice(0, 1024));
          if (job.outputTail.length > 40) job.outputTail.shift();
        };

        const consumeStandardLine = (rawLine: string) => {
          if (!job.authUrl) {
            const url = extractAuthUrlFromCompleteLine(input.engine, rawLine, mode);
            if (url) {
              job.authUrl = url;
              if (job.status === "starting") job.status = "awaiting_code";
            }
          }
          const stripped = stripTerminalEscapes(rawLine).trim();
          if (!stripped) return;
          appendSafeStatus(stripped);
        };

        const pushChunk = (stream: "stdout" | "stderr", chunk: string) => {
          // Parse internal PGID control marker across chunk boundaries (Fixes P1-R2-07!)
          if (stream === "stderr" && job.usesPty && job.ptyChildPgid === null) {
            const combinedCtrl = pgidControlCarry + chunk;
            const pgidMatch = /@@T3_PTY_PGID=(\d+)@@\r?\n?/.exec(combinedCtrl);
            if (pgidMatch) {
              const parsedPgid = Number.parseInt(pgidMatch[1]!, 10);
              if (Number.isFinite(parsedPgid) && parsedPgid > 0) {
                job.ptyChildPgid = parsedPgid;
              }
              chunk = combinedCtrl.replace(/@@T3_PTY_PGID=\d+@@\r?\n?/g, "");
              pgidControlCarry = "";
              if (!chunk) return;
            } else if (combinedCtrl.length < 64 && combinedCtrl.includes("@")) {
              pgidControlCarry = combinedCtrl;
              return;
            } else {
              chunk = combinedCtrl;
              pgidControlCarry = "";
            }
          }

          if (job.mode === "setup-token") {
            const stripped =
              stream === "stdout" ? stdoutAnsiStripper.feed(chunk) : stderrAnsiStripper.feed(chunk);
            if (stream === "stdout") {
              if (setupTokenStdoutAccum.length + stripped.length > MAX_SETUP_TOKEN_BUFFER_CHARS) {
                setupTokenOverflowed = true;
              } else {
                setupTokenStdoutAccum += stripped;
              }
            } else {
              if (setupTokenStderrAccum.length + stripped.length > MAX_SETUP_TOKEN_BUFFER_CHARS) {
                setupTokenOverflowed = true;
              } else {
                setupTokenStderrAccum += stripped;
              }
            }

            // Keep raw line buffer ONLY for OSC-8 / URL extraction (never pushed to public outputTail — Fixes P0-02!)
            const prev = stream === "stdout" ? job.stdoutRemainder : job.stderrRemainder;
            const combined = prev + chunk;
            if (!job.authUrl) {
              const oscUrl = extractOsc8AuthUrl(input.engine, combined, mode);
              if (oscUrl) {
                job.authUrl = oscUrl;
                if (job.status === "starting") {
                  job.status = "awaiting_code";
                  appendSafeStatus(
                    "[setup-token] Authorization URL ready — open the link and submit the code",
                  );
                }
              }
            }
            const lines = combined.split(/\r?\n/);
            const remainder = lines.pop() ?? "";
            if (stream === "stdout") job.stdoutRemainder = remainder.slice(-4096);
            else job.stderrRemainder = remainder.slice(-4096);
            if (!job.authUrl) {
              for (const l of lines) {
                const url = extractAuthUrlFromCompleteLine(input.engine, l, mode);
                if (url) {
                  job.authUrl = url;
                  if (job.status === "starting") {
                    job.status = "awaiting_code";
                    appendSafeStatus(
                      "[setup-token] Authorization URL ready — open the link and submit the code",
                    );
                  }
                  break;
                }
              }
            }
            return;
          }

          // Standard OAuth / Device-Auth path
          const prev = stream === "stdout" ? job.stdoutRemainder : job.stderrRemainder;
          const combined = prev + chunk;
          if (!job.authUrl) {
            const oscUrl = extractOsc8AuthUrl(input.engine, combined, mode);
            if (oscUrl) {
              job.authUrl = oscUrl;
              if (job.status === "starting") job.status = "awaiting_code";
            }
          }
          const lines = combined.split(/\r?\n/);
          const remainder = lines.pop() ?? "";
          if (stream === "stdout") job.stdoutRemainder = remainder.slice(0, 4096);
          else job.stderrRemainder = remainder.slice(0, 4096);
          for (const l of lines) consumeStandardLine(l);
          const strippedRem = stripTerminalEscapes(remainder);
          const delimitedUrl = /(https:\/\/[^\s"'<>]+)\s/.exec(strippedRem);
          if (delimitedUrl && !job.authUrl) {
            const candidate = delimitedUrl[1]!.replace(/[),.;]+$/, "");
            if (isAcceptableAuthUrl(input.engine, candidate, mode)) {
              job.authUrl = candidate;
              if (job.status === "starting") job.status = "awaiting_code";
            }
          }
        };

        child.stdin?.on("error", () => {
          // Prevent EPIPE on closed stdin from crashing Host
        });
        child.stdout?.on("data", (buf: Buffer) => pushChunk("stdout", buf.toString("utf8")));
        child.stderr?.on("data", (buf: Buffer) => pushChunk("stderr", buf.toString("utf8")));

        const finalizeJob = async (exitCode: number | null, error: string | null) => {
          if (job.finalizing || job.exited) return;
          job.finalizing = true;

          if (job.mode !== "setup-token") {
            if (job.stdoutRemainder) consumeStandardLine(job.stdoutRemainder);
            if (job.stderrRemainder) consumeStandardLine(job.stderrRemainder);
          }
          job.stdoutRemainder = "";
          job.stderrRemainder = "";
          if (job.timer) clearTimeout(job.timer);
          if (job.killEscalationTimer) clearTimeout(job.killEscalationTimer);
          job.child = null;

          const isCancelledOrInvalid = () =>
            job.status === "cancelled" ||
            job.timedOut ||
            this.stopGeneration !== startGen ||
            getAccountCancelEpoch(input.engine, accountId) !== startCancelEpoch ||
            getAccountAuthEpoch(input.engine, accountId) !== startEpoch;

          let finalStatus: HeadlessLoginJob["status"] =
            exitCode === 0 && !error && !job.timedOut ? "completed" : "failed";
          let finalError = error ? redactSecrets(error) : null;
          let alreadyBumpedEpoch = false;

          if (input.engine === "agy" && finalStatus === "completed") {
            try {
              await withAccountAuthLock("agy", accountId, () => {
                if (isCancelledOrInvalid()) {
                  finalStatus = "cancelled";
                  return;
                }
                if (agyLoginVersion(targetAuthDir) !== agyVersion)
                  throw new Error("Agy account changed during login");
                publishAgyLogin(job.ephemeralConfigDir!, targetAuthDir);
                bumpAccountAuthEpoch("agy", accountId);
                job.committed = true;
                alreadyBumpedEpoch = true;
              });
            } catch (err) {
              finalStatus = "failed";
              finalError = redactSecrets(err instanceof Error ? err.message : String(err));
              appendSafeStatus(finalError);
            }
          } else if (job.mode === "setup-token") {
            const combinedClean =
              setupTokenStdoutAccum + (setupTokenStderrAccum ? `\n${setupTokenStderrAccum}` : "");
            // Immediately drop private accumulators from memory so raw token is never retained!
            setupTokenStdoutAccum = "";
            setupTokenStderrAccum = "";

            if (isCancelledOrInvalid()) {
              finalStatus = job.timedOut ? "failed" : "cancelled";
              finalError = job.timedOut ? "Login timed out after 5 minutes" : finalError;
              // Best-effort final sweep of any lingering PTY process group
              killJobProcessTree(job, "SIGKILL");
            } else if (exitCode !== 0) {
              finalStatus = "failed";
              finalError = finalError || `claude setup-token exited with code ${exitCode}`;
              appendSafeStatus(`[setup-token] Failed: ${finalError}`);
            } else {
              const extracted = extractSetupTokenFromCompletedOutput(combinedClean, {
                overflowed: setupTokenOverflowed,
              });
              if (!extracted.ok) {
                finalStatus = "failed";
                finalError = extracted.reason;
                appendSafeStatus(`[setup-token] Failed: ${extracted.reason}`);
              } else {
                try {
                  const persisted = await writeClaudeSetupToken({
                    authDir: targetAuthDir,
                    accountId,
                    token: extracted.token,
                    source: "setup-token",
                    clearStandardOAuth: true,
                    guard: () => !isCancelledOrInvalid(),
                  });
                  if (!persisted) {
                    finalStatus = job.timedOut ? "failed" : "cancelled";
                    finalError = job.timedOut
                      ? "Login timed out before commit"
                      : "Cancelled before commit";
                  } else {
                    // Mark committed BEFORE cleanup so post-commit cancelJob() cannot flip status to cancelled (Fixes P1-R2-03!).
                    // Keep job.status non-terminal until ephemeralConfigDir cleanup & releaseAccountLogin() finish.
                    job.committed = true;
                    alreadyBumpedEpoch = true;
                    finalStatus = "completed";
                    finalError = null;
                    appendSafeStatus(
                      `[setup-token] Saved 1-year token (${maskSecretToken(persisted.token)}, 0600); stale OAuth credentials cleared`,
                    );
                  }
                } catch (err) {
                  finalStatus = "failed";
                  finalError = redactSecrets(
                    `Failed to persist setup-token: ${err instanceof Error ? err.message : String(err)}`,
                  );
                  appendSafeStatus(`[setup-token] Failed: ${finalError}`);
                }
              }
            }
          } else if (
            input.engine === "claude" &&
            finalStatus === "completed" &&
            !isCancelledOrInvalid()
          ) {
            // P1-R3-03 + P1-R4-01: Validate staged OAuth credentials BEFORE touching targetAuthDir, then
            // publish all staged files + remove stale setup-token transactionally with full rollback on error!
            try {
              const stagedClaudeDir = job.ephemeralConfigDir
                ? path.join(job.ephemeralConfigDir, "claude")
                : null;
              const commitOutcome = await withAccountAuthLock("claude", accountId, () => {
                if (isCancelledOrInvalid()) {
                  return { committed: false as const, error: null as string | null };
                }
                if (!stagedClaudeDir || !fs.existsSync(stagedClaudeDir)) {
                  return {
                    committed: false as const,
                    error:
                      "Standard OAuth exited cleanly without producing a valid credential file",
                  };
                }
                const oauthCredFiles = [".credentials.json", "credentials.json"] as const;
                const filesToCopy = [
                  ".credentials.json",
                  "credentials.json",
                  ".claude.json",
                ] as const;
                const stagedBuffers = new Map<string, Buffer>();
                const stagedAccessTokens = new Map<string, string>();
                for (const rel of filesToCopy) {
                  const srcFile = path.join(stagedClaudeDir, rel);
                  let st: fs.Stats | null = null;
                  try {
                    st = fs.lstatSync(srcFile);
                  } catch (err) {
                    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
                      throw err;
                    }
                    st = null;
                  }
                  if (!st || st.isSymbolicLink() || !st.isFile()) continue;
                  const buf = fs.readFileSync(srcFile);
                  if ((oauthCredFiles as readonly string[]).includes(rel)) {
                    // P1-R5-03: EVERY present OAuth credential file in staged dir MUST parse cleanly with a non-empty accessToken!
                    if (buf.length === 0) {
                      return {
                        committed: false as const,
                        error: `Standard OAuth produced empty credential file ${rel}; existing credentials preserved`,
                      };
                    }
                    let at = "";
                    try {
                      const parsed = JSON.parse(buf.toString("utf8")) as unknown;
                      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                        const rec = parsed as Record<string, unknown>;
                        const oauth =
                          (rec.claudeAiOauth &&
                          typeof rec.claudeAiOauth === "object" &&
                          !Array.isArray(rec.claudeAiOauth)
                            ? (rec.claudeAiOauth as Record<string, unknown>)
                            : null) ??
                          (rec.oauth && typeof rec.oauth === "object" && !Array.isArray(rec.oauth)
                            ? (rec.oauth as Record<string, unknown>)
                            : null) ??
                          rec;
                        at =
                          (typeof oauth.accessToken === "string" ? oauth.accessToken.trim() : "") ||
                          (typeof oauth.access_token === "string" ? oauth.access_token.trim() : "");
                      }
                    } catch {
                      at = "";
                    }
                    if (!at) {
                      return {
                        committed: false as const,
                        error: `Standard OAuth produced invalid/incomplete credential file ${rel}; existing credentials preserved`,
                      };
                    }
                    stagedAccessTokens.set(rel, at);
                  }
                  if (buf.length > 0) {
                    stagedBuffers.set(rel, buf);
                  }
                }
                if (stagedAccessTokens.size === 0) {
                  return {
                    committed: false as const,
                    error:
                      "Standard OAuth exited cleanly without valid OAuth accessToken; existing credentials preserved",
                  };
                }
                const distinctStagedTokens = new Set(stagedAccessTokens.values());
                if (distinctStagedTokens.size > 1) {
                  return {
                    committed: false as const,
                    error:
                      "Standard OAuth produced conflicting credential files; existing credentials preserved",
                  };
                }

                const extractAccessTokenFromBuf = (buf: Buffer): string => {
                  try {
                    const parsed = JSON.parse(buf.toString("utf8")) as unknown;
                    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
                    const rec = parsed as Record<string, unknown>;
                    const oauth =
                      (rec.claudeAiOauth &&
                      typeof rec.claudeAiOauth === "object" &&
                      !Array.isArray(rec.claudeAiOauth)
                        ? (rec.claudeAiOauth as Record<string, unknown>)
                        : null) ??
                      (rec.oauth && typeof rec.oauth === "object" && !Array.isArray(rec.oauth)
                        ? (rec.oauth as Record<string, unknown>)
                        : null) ??
                      rec;
                    return (
                      (typeof oauth.accessToken === "string" ? oauth.accessToken.trim() : "") ||
                      (typeof oauth.access_token === "string" ? oauth.access_token.trim() : "")
                    );
                  } catch {
                    return "";
                  }
                };

                const expectedAccessToken = [...distinctStagedTokens][0]!;
                publishLoginFiles(
                  targetAuthDir,
                  stagedBuffers,
                  [...oauthCredFiles, CLAUDE_SETUP_TOKEN_FILE],
                  () => {
                    // P1-R6-03: Verify Host selects the exact newly published OAuth identity (accessToken match!)
                    const postState = inspectAccountTokenState("claude", targetAuthDir);
                    if (!postState.authenticated || postState.authMode !== "oauth") {
                      throw new Error(
                        "Published Claude OAuth credentials failed post-commit verification",
                      );
                    }
                    let activeToken = "";
                    for (const credRel of oauthCredFiles) {
                      const p = path.join(targetAuthDir, credRel);
                      try {
                        const st = fs.lstatSync(p);
                        if (!st.isSymbolicLink() && st.isFile()) {
                          activeToken = extractAccessTokenFromBuf(fs.readFileSync(p));
                          break;
                        }
                      } catch (err) {
                        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
                      }
                    }
                    if (activeToken !== expectedAccessToken) {
                      throw new Error("Published Claude OAuth identity mismatch after commit");
                    }
                  },
                );
                bumpAccountAuthEpoch("claude", accountId);
                return { committed: true as const, error: null as string | null };
              });
              if (!commitOutcome.committed) {
                if (commitOutcome.error) {
                  finalStatus = "failed";
                  finalError = commitOutcome.error;
                } else {
                  finalStatus = job.timedOut ? "failed" : "cancelled";
                }
              } else {
                job.committed = true;
                alreadyBumpedEpoch = true;
              }
            } catch (err) {
              finalStatus = "failed";
              finalError = redactSecrets(
                `Standard OAuth succeeded but failed to publish credentials: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }

          if (job.ephemeralConfigDir) {
            await fs.promises
              .rm(job.ephemeralConfigDir, { recursive: true, force: true })
              .catch(() => {});
            delete job.ephemeralConfigDir;
          }

          job.exited = true;
          job.finishedAt = new Date().toISOString();
          if (job.committed || job.status !== "cancelled") {
            job.status = finalStatus;
            job.error = finalError;
          }
          if (!alreadyBumpedEpoch) {
            bumpAccountAuthEpoch(input.engine, accountId);
          }
          releaseAccountLogin(input.engine, accountId, loginOwnerTag);
          resolveExit();
          this.pruneOldJobs();
        };

        child.on("error", (err) => {
          // P1-04: Only treat `error` as terminal exit when the child NEVER spawned (`pid === undefined`)!
          if (child.pid === undefined) {
            void finalizeJob(-1, err.message);
          } else {
            job.error = job.error || redactSecrets(err.message);
          }
        });

        child.on("close", (code) => {
          if (code === 0) {
            void finalizeJob(0, null);
          } else {
            void finalizeJob(code, job.error || `Login process exited with code ${code}`);
          }
        });

        job.timer = setTimeout(
          () => {
            if (!job.exited && job.child) {
              job.timedOut = true;
              job.error = "Login timed out after 5 minutes";
              killJobProcessTree(job, "SIGTERM");
              job.killEscalationTimer = setTimeout(() => {
                if (!job.exited && job.child) {
                  killJobProcessTree(job, "SIGKILL");
                }
              }, 1500);
              job.killEscalationTimer.unref?.();
            }
          },
          5 * 60 * 1000,
        );
        job.timer.unref?.();

        this.jobs.set(jobId, job);
        this.pruneOldJobs();
        // Give CLI up to 2.5s (early-exit as soon as authUrl appears or process exits) to emit OAuth URL
        const waitDeadline = Date.now() + 2500;
        while (!job.exited && !job.authUrl && Date.now() < waitDeadline) {
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 100))]);
        }
        return this.toPublicJob(job);
      } finally {
        if (!childSpawned) {
          if (ephemeralConfigDir) {
            await fs.promises
              .rm(ephemeralConfigDir, { recursive: true, force: true })
              .catch(() => {});
          }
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
    if (
      job.exited ||
      job.finalizing ||
      !job.child ||
      !job.child.stdin ||
      job.child.stdin.destroyed
    ) {
      throw new Error("Login process is no longer waiting for input");
    }
    const clean = code.replace(/[\r\n]/g, "").trim();
    if (!clean) throw new Error("Authorization code cannot be empty");
    if (job.mode === "setup-token") {
      job.outputTail.push(
        "[setup-token] Authorization code submitted — waiting for Claude CLI to mint 1-year token",
      );
      if (job.outputTail.length > 40) job.outputTail.shift();
    }
    // Ink TUI on a raw PTY expects carriage return `\r` for Enter
    const terminator = job.usesPty ? "\r" : "\n";
    job.child.stdin.write(`${clean}${terminator}`, "utf8");
    return this.toPublicJob(job);
  }

  async cancelJob(jobId: string): Promise<HeadlessLoginJob | null> {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (!job.exited && !job.committed) {
      job.status = "cancelled";
    }
    if (!job.exited && !job.committed && job.child) {
      killJobProcessTree(job, "SIGTERM");
      job.killEscalationTimer = setTimeout(() => {
        if (!job.exited && job.child) {
          killJobProcessTree(job, "SIGKILL");
        }
      }, 1500);
      job.killEscalationTimer.unref?.();
    }
    // Wait for exitPromise even when child already closed and finalizeJob is awaiting auth lock/cleanup (Fixes P1-R2-03!)
    if (!job.exited) {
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
      if (!job.exited && !job.committed) {
        job.status = "cancelled";
        job.error = redactSecrets(reason);
        if (job.child) {
          killJobProcessTree(job, "SIGTERM");
          killJobProcessTree(job, "SIGKILL");
        }
      }
      // Note: ephemeralConfigDir is cleaned up by finalizeJob on child close; if child is already null, clean now
      if (!job.child && job.ephemeralConfigDir) {
        try {
          fs.rmSync(job.ephemeralConfigDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
        delete job.ephemeralConfigDir;
      }
    }
    this.jobs.clear();
  }

  private toPublicJob(job: InternalLoginJob): HeadlessLoginJob {
    return {
      jobId: job.jobId,
      engine: job.engine,
      accountId: job.accountId,
      mode: job.mode,
      status: job.status,
      authUrl: job.authUrl,
      outputTail: job.outputTail.map((l) => redactSecrets(l)),
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error ? redactSecrets(job.error) : null,
    };
  }
}
