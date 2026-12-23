import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import type { ClientCapabilities, ShellKind } from "../protocol/types.ts";
import { truncateUtf8Safe } from "./fileOps.ts";
import type { WorkspacePathMapper } from "./pathMapper.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 60_000;
// Keep foreground sync exec strictly below 300s MCP/RPC timeout (fixes P0-I); use background=true for longer jobs!
const MAX_TIMEOUT_MS = 240_000;
const DEFAULT_INLINE_OUTPUT_BYTES = 32 * 1024;
const MAX_LOCAL_LOG_FILE_BYTES = 64 * 1024 * 1024; // 64 MiB disk log per task on Client A!
const MAX_RETAINED_FINISHED_TASKS = 100;

export class LocalExecError extends Error {
  readonly code: "SHELL_UNAVAILABLE" | "NOT_FOUND" | "EXEC_CANCELLED" | "INTERNAL_ERROR";
  constructor(code: LocalExecError["code"], message: string) {
    super(message);
    this.name = "LocalExecError";
    this.code = code;
  }
}

interface ResolvedShell {
  kind: Exclude<ShellKind, "auto">;
  executable: string;
  buildArgs: (command: string) => string[];
}

function findExecutableOnPath(names: string[]): string | null {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    if (path.isAbsolute(name) && fs.existsSync(name)) return name;
    for (const dir of dirs) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function discoverWindowsGitBash(): string | null {
  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  // Dynamically discover custom Git installation via `git --exec-path`
  const gitExe = findExecutableOnPath(["git.exe"]);
  if (gitExe) {
    try {
      const execPath = execFileSync(gitExe, ["--exec-path"], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
      }).trim();
      const gitRoot = path.resolve(execPath, "..", "..", "..");
      for (const rel of [path.join("bin", "bash.exe"), path.join("usr", "bin", "bash.exe")]) {
        const candidate = path.join(gitRoot, rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function discoverWindowsRipgrep(): string | null {
  const fromPath = findExecutableOnPath(["rg.exe"]);
  if (fromPath) return fromPath;
  const home = os.homedir();
  const staticCandidates = [
    path.join(home, ".local", "bin", "rg.exe"),
    path.join(home, "scoop", "shims", "rg.exe"),
    "C:\\ProgramData\\chocolatey\\bin\\rg.exe",
    "C:\\Program Files\\Git\\usr\\bin\\rg.exe",
  ];
  for (const c of staticCandidates) {
    if (fs.existsSync(c)) return c;
  }
  // Check bundled ripgrep inside local Codex / LM Studio / VS Code installs
  try {
    const codexReleases = path.join(home, ".codex", "packages", "app-server-daemon", "releases");
    if (fs.existsSync(codexReleases)) {
      const dirs = fs.readdirSync(codexReleases).sort().reverse();
      for (const d of dirs) {
        const candidate = path.join(codexReleases, d, "codex-path", "rg.exe");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {
    // ignore
  }
  try {
    const vscodeExt = path.join(home, ".vscode", "extensions");
    if (fs.existsSync(vscodeExt)) {
      for (const d of fs.readdirSync(vscodeExt)) {
        const candidate = path.join(vscodeExt, d, "bin", "windows-x86_64", "rg.exe");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {
    // ignore
  }
  const lmRg = path.join(home, ".lmstudio", "apps", "bionic", ".internal", "utils", "rg.exe");
  if (fs.existsSync(lmRg)) return lmRg;
  return null;
}

/**
 * Strips PowerShell `#< CLIXML` stderr noise and ANSI CSI escape sequences so Agent error logs stay clean and token-efficient.
 */
export function cleanTerminalOutputNoise(raw: string): string {
  let text = raw;
  if (text.includes("#< CLIXML") || text.includes("<Objs Version=")) {
    // Extract readable text lines from CLIXML <S S="...">...</S> tags when present
    text = text.replace(/#<\s*CLIXML\r?\n?/g, "");
    text = text.replace(/<Objs\b[^>]*>[\s\S]*?<\/Objs>/g, (block) => {
      const lines: string[] = [];
      const re = /<S\b[^>]*>([\s\S]*?)<\/S>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(block)) !== null) {
        const decoded = m[1]!
          .replace(/_x000D__x000A_/g, "\n")
          .replace(/_x000A_/g, "\n")
          .replace(/_x000D_/g, "")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&amp;/g, "&")
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'");
        if (decoded.trim()) lines.push(decoded);
      }
      return lines.join("");
    });
  }
  // Strip ANSI CSI / OSC escape sequences (color codes, cursor movement, window title)
  text = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  return text;
}

/**
 * Wraps a PowerShell command using EncodedCommand (UTF-16LE base64) so arbitrary quotes/newlines
 * NEVER get mangled, disables CLIXML & ANSI color noise via -OutputFormat Text + PlainText rendering,
 * flushes deferred Format-Table/Select-Object output via `| Out-Default` (preventing silent output loss on `exit 0`),
 * AND preserves real native $LASTEXITCODE and PowerShell $? failures!
 */
function buildPowerShellEncodedArgs(command: string): string[] {
  const script = [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$ProgressPreference = 'SilentlyContinue'",
    "if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }",
    "$global:LASTEXITCODE = 0",
    "$script:__t3_ok = $true",
    "$script:__t3_code = 0",
    "& {",
    command,
    "$script:__t3_ok = $?",
    "$script:__t3_code = $global:LASTEXITCODE",
    "} | Out-Default",
    "if ($null -ne $script:__t3_code -and $script:__t3_code -ne 0) { exit $script:__t3_code }",
    "if (-not $script:__t3_ok) { exit 1 }",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded];
}

export function detectLocalShells(): {
  shells: Map<Exclude<ShellKind, "auto">, ResolvedShell>;
  defaultShell: Exclude<ShellKind, "auto">;
  rgPath: string | null;
  hasGit: boolean;
  hasPython: boolean;
} {
  const shells = new Map<Exclude<ShellKind, "auto">, ResolvedShell>();

  if (process.platform === "win32") {
    const pwsh = findExecutableOnPath([
      "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      "pwsh.exe",
    ]);
    if (pwsh) {
      shells.set("pwsh", {
        kind: "pwsh",
        executable: pwsh,
        buildArgs: buildPowerShellEncodedArgs,
      });
    }

    const powershell = findExecutableOnPath([
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "powershell.exe",
    ]);
    if (powershell) {
      shells.set("powershell", {
        kind: "powershell",
        executable: powershell,
        buildArgs: buildPowerShellEncodedArgs,
      });
    }

    const gitBash = discoverWindowsGitBash();
    if (gitBash) {
      shells.set("bash", {
        kind: "bash",
        executable: gitBash,
        buildArgs: (cmd) => ["-lc", cmd],
      });
    }

    const cmdExe = findExecutableOnPath([
      process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
      "cmd.exe",
    ]);
    if (cmdExe) {
      shells.set("cmd", {
        kind: "cmd",
        executable: cmdExe,
        // P2-02: Avoid wrapping user cmd in (...) so commands containing ')' don't break cmd.exe parsing!
        buildArgs: (cmd) => ["/d", "/s", "/c", `chcp 65001 >nul & ${cmd}`],
      });
    }
  } else {
    const bash = findExecutableOnPath(["/bin/bash", "/usr/bin/bash", "bash", "/bin/sh"]);
    if (bash) {
      shells.set("bash", {
        kind: "bash",
        executable: bash,
        buildArgs: (cmd) => ["-lc", cmd],
      });
    }
  }

  const defaultShell: Exclude<ShellKind, "auto"> =
    process.platform === "win32"
      ? shells.has("pwsh")
        ? "pwsh"
        : shells.has("powershell")
          ? "powershell"
          : shells.has("cmd")
            ? "cmd"
            : "bash"
      : "bash";

  const rgPath =
    process.platform === "win32" ? discoverWindowsRipgrep() : findExecutableOnPath(["rg"]);
  const hasGit = Boolean(findExecutableOnPath(process.platform === "win32" ? ["git.exe"] : ["git"]));
  const hasPython = Boolean(
    findExecutableOnPath(
      process.platform === "win32" ? ["python.exe", "python3.exe"] : ["python3", "python"],
    ),
  );

  return { shells, defaultShell, rgPath, hasGit, hasPython };
}

export function probeClientCapabilities(): ClientCapabilities {
  const detected = detectLocalShells();
  return {
    platform:
      process.platform === "win32"
        ? "win32"
        : process.platform === "darwin"
          ? "darwin"
          : "linux",
    arch: process.arch,
    shells: [...detected.shells.keys()],
    defaultShell: detected.defaultShell,
    hasRipgrep: detected.rgPath !== null,
    hasGit: detected.hasGit,
    hasPython: detected.hasPython,
    caseInsensitiveFs: process.platform === "win32" || process.platform === "darwin",
    supportsCompression: true,
  };
}

export interface ManagedTaskRecord {
  taskId: string;
  leaseId: string;
  workspaceId: string;
  /** Stable canonical key of primary workspace root so background training tasks survive session/lease restarts! (Fixes P0-R5!) */
  workspaceRootKey: string;
  /** Trust domain scoping (deviceId + serverUrl hash) prevents cross-provider/cross-host task hijacking (Fixes P0-08!) */
  trustDomainKey?: string;
  threadId: string;
  subagentThreadId?: string;
  command: string;
  shell: Exclude<ShellKind, "auto"> | "direct";
  cwdVirtual: string;
  cwdNative: string;
  background: boolean;
  pid?: number;
  /** Exact OS process creation fingerprint (Windows 100ns FileTimeUtc / Linux boot_id+starttime ticks) — eliminates 15s PID-reuse window! (Fixes P0-04!) */
  processIdentity?: string;
  status:
    | "running"
    | "orphaned"
    | "cancelling"
    | "completed"
    | "failed"
    | "cancelled"
    | "cancellation-failed"
    | "timed_out";
  exitCode: number | null;
  startedAtMs: number;
  finishedAtMs?: number;
  /** Retained head log (startup context) + two fixed rolling tail slots (zero Windows rename! Fixes P0-11) */
  headFilePath: string;
  tailSlotPaths: [string, string];
  activeTailSlot: 0 | 1;
  tailPrevPath: string;
  tailCurPath: string;
  headFd: number | null;
  tailCurFd: number | null;
  headBytes: number;
  tailPrevBytes: number;
  tailCurBytes: number;
  droppedPrefixBytes: number;
  totalOutputBytes: number;
  diskLogCapped: boolean;
  logDegraded?: string;
  child: ChildProcess | null;
  donePromise: Promise<void>;
}

/**
 * Asynchronous process-tree termination (never blocks event loop; waits for real exit).
 * Always attempts process-tree sweep when PID is known (even if parent already exited,
 * so Python multiprocessing / CUDA workers are not left orphaned — Fixes P0-08!).
 */
async function killProcessTreeAsync(
  child: ChildProcess | null,
  donePromise: Promise<void>,
  fallbackPid?: number,
): Promise<{ exited: boolean; diagnostic?: string }> {
  const pid = child?.pid ?? fallbackPid;
  if (!pid) return { exited: true };
  let diagnostic: string | undefined;
  try {
    if (process.platform === "win32") {
      try {
        await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
          timeout: 10_000,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/not found|没有找到|128/i.test(msg)) {
          diagnostic = msg.slice(0, 300);
        }
      }
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          child?.kill("SIGKILL");
        } catch {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already exited
          }
        }
      }
    }
  } catch (err: unknown) {
    diagnostic = err instanceof Error ? err.message : String(err);
  }
  if (!child || child.exitCode !== null) {
    // For persisted/restarted records (child === null), NEVER report exited=true when kill errored or PID is still alive! (Fixes P0-R6-01!)
    if (!child) {
      if (diagnostic) {
        return { exited: false, diagnostic };
      }
      // Give OS a brief moment then verify PID is actually gone
      await new Promise((r) => setTimeout(r, 80));
      const stillAlive = isPidAliveLocal(pid);
      return {
        exited: !stillAlive,
        ...(stillAlive ? { diagnostic: `PID ${pid} is still alive after termination attempt` } : {}),
      };
    }
    return { exited: true, ...(diagnostic ? { diagnostic } : {}) };
  }
  const exited = await Promise.race([
    donePromise.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(child.exitCode !== null), 5000)),
  ]);
  return { exited, ...(diagnostic ? { diagnostic } : {}) };
}

function computeGb18030SafeEnd(buf: Buffer): number {
  let i = 0;
  const len = buf.length;
  while (i < len) {
    const b1 = buf[i]!;
    if (b1 < 0x80) {
      i += 1;
      continue;
    }
    if (b1 >= 0x81 && b1 <= 0xfe) {
      if (i + 1 >= len) return i; // incomplete 2-byte/4-byte lead
      const b2 = buf[i + 1]!;
      if (b2 >= 0x40 && b2 <= 0xfe && b2 !== 0x7f) {
        i += 2;
        continue;
      }
      if (b2 >= 0x30 && b2 <= 0x39) {
        if (i + 3 >= len) return i; // incomplete 4-byte GB18030 sequence
        i += 4;
        continue;
      }
    }
    i += 1;
  }
  return len;
}

function computeUtf8SafeEnd(buf: Buffer, start = 0): number {
  let end = buf.length;
  if (end <= start) return start;
  let probe = end - 1;
  let contCount = 0;
  while (probe >= start && (buf[probe]! & 0xc0) === 0x80) {
    contCount++;
    probe--;
  }
  if (probe >= start) {
    const lead = buf[probe]!;
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (contCount + 1 < expectedLen) {
      end = probe;
    }
  }
  return end;
}

/**
 * Safely decodes a UTF-8 (or Windows GB18030) byte slice and reports the exact consumed byte range [start, end),
 * so paged output cursors NEVER drop or split multi-byte Chinese characters across chunk boundaries!
 */
function decodeUtf8SliceClean(buf: Buffer): { text: string; start: number; end: number } {
  if (buf.length === 0) return { text: "", start: 0, end: 0 };

  if (process.platform === "win32") {
    // P1-16: Test strict UTF-8 on RAW buffer starting at 0 FIRST (do NOT strip leading 0x80..0xBF bytes first,
    // because GB18030 lead bytes 0x81..0xBF share the 0x80..0xBF bit pattern with UTF-8 continuation bytes!).
    const rawUtf8End = computeUtf8SafeEnd(buf, 0);
    if (rawUtf8End > 0) {
      try {
        const strictText = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, rawUtf8End));
        return { text: strictText, start: 0, end: rawUtf8End };
      } catch {
        // Not valid UTF-8 from byte 0 — decode as GB18030 from byte 0 with exact 2/4-byte boundary preservation
      }
    }
    try {
      const gbEnd = computeGb18030SafeEnd(buf);
      if (gbEnd > 0) {
        const gbSlice = buf.subarray(0, gbEnd);
        return { text: new TextDecoder("gb18030", { fatal: false }).decode(gbSlice), start: 0, end: gbEnd };
      }
      // Single trailing incomplete GB18030 lead byte (e.g. 1-byte slice): wait for next read if caller buffers,
      // or decode as replacement if at EOF
      return { text: "", start: 0, end: 0 };
    } catch {
      // fall through to UTF-8 fallback
    }
  }

  let start = 0;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  const end = computeUtf8SafeEnd(buf, start);
  const slice = buf.subarray(start, end);
  return { text: slice.toString("utf8"), start, end };
}

function readRollingTailRange(
  rec: Pick<ManagedTaskRecord, "tailPrevPath" | "tailCurPath" | "tailPrevBytes" | "tailCurBytes" | "droppedPrefixBytes">,
  logicalStart: number,
  length: number,
): Buffer {
  const retainedTotal = rec.tailPrevBytes + rec.tailCurBytes;
  if (length <= 0 || retainedTotal <= 0) return Buffer.alloc(0);
  const relStart = Math.max(0, logicalStart - rec.droppedPrefixBytes);
  if (relStart >= retainedTotal) return Buffer.alloc(0);
  const actualLen = Math.min(length, retainedTotal - relStart);
  const out = Buffer.alloc(actualLen);
  let written = 0;

  if (relStart < rec.tailPrevBytes && fs.existsSync(rec.tailPrevPath)) {
    const prevTake = Math.min(actualLen, rec.tailPrevBytes - relStart);
    const fd = fs.openSync(rec.tailPrevPath, "r");
    try {
      written += fs.readSync(fd, out, 0, prevTake, relStart);
    } finally {
      fs.closeSync(fd);
    }
  }

  const remaining = actualLen - written;
  if (remaining > 0 && fs.existsSync(rec.tailCurPath)) {
    const curStart = Math.max(0, relStart + written - rec.tailPrevBytes);
    const fd = fs.openSync(rec.tailCurPath, "r");
    try {
      written += fs.readSync(fd, out, written, remaining, curStart);
    } finally {
      fs.closeSync(fd);
    }
  }

  return out.subarray(0, written);
}

function readLogHeadTail(
  rec: Pick<
    ManagedTaskRecord,
    | "headFilePath"
    | "headBytes"
    | "tailPrevPath"
    | "tailCurPath"
    | "tailPrevBytes"
    | "tailCurBytes"
    | "droppedPrefixBytes"
    | "totalOutputBytes"
  >,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (rec.totalOutputBytes === 0) {
    return { text: "", truncated: false };
  }
  const retainedTailTotal = rec.tailPrevBytes + rec.tailCurBytes;
  if (rec.droppedPrefixBytes === 0 && retainedTailTotal <= maxBytes) {
    const raw = readRollingTailRange(rec, 0, retainedTailTotal);
    return { text: decodeUtf8SliceClean(raw).text, truncated: false };
  }
  const headBudget = Math.floor(maxBytes * 0.4);
  const tailBudget = Math.floor(maxBytes * 0.5);
  let headBuf = Buffer.alloc(0);
  if (rec.headBytes > 0 && fs.existsSync(rec.headFilePath)) {
    const hLen = Math.min(headBudget, rec.headBytes);
    headBuf = Buffer.alloc(hLen);
    const fd = fs.openSync(rec.headFilePath, "r");
    try {
      const hRead = fs.readSync(fd, headBuf, 0, hLen, 0);
      headBuf = headBuf.subarray(0, hRead);
    } finally {
      fs.closeSync(fd);
    }
  }
  const tailStart = Math.max(rec.droppedPrefixBytes, rec.totalOutputBytes - tailBudget);
  const tailBuf = readRollingTailRange(rec, tailStart, tailBudget);
  const omitted = Math.max(0, rec.totalOutputBytes - headBuf.length - tailBuf.length);
  return {
    text: `${decodeUtf8SliceClean(headBuf).text}\n\n... [${omitted} bytes omitted on wire; rolling tail retained locally — use workspace_task_control(action="tail"|"output") to inspect] ...\n\n${decodeUtf8SliceClean(tailBuf).text}`,
    truncated: true,
  };
}

export interface ExecCommandInput {
  leaseId: string;
  workspaceId: string;
  trustDomainKey?: string;
  threadId: string;
  subagentThreadId?: string;
  command: string;
  /** Optional direct executable + argv mode (bypasses shell quoting pitfalls!) */
  argv?: string[];
  cwd?: string;
  shell?: ShellKind;
  timeoutMs?: number;
  background?: boolean;
  maxOutputBytes?: number;
  /** Optional cancellation signal (e.g. MCP notifications/cancelled or lease freeze) */
  signal?: AbortSignal;
}

export interface ExecCommandResult {
  taskId: string;
  status: ManagedTaskRecord["status"];
  shell: Exclude<ShellKind, "auto"> | "direct";
  cwd: string;
  clientCwd: string;
  exitCode: number | null;
  durationMs: number;
  output: string;
  outputTruncated: boolean;
  totalOutputBytes: number;
}

interface PersistedBgTaskEntry {
  taskId: string;
  leaseId: string;
  workspaceId: string;
  workspaceRootKey: string;
  trustDomainKey?: string;
  threadId: string;
  subagentThreadId?: string;
  command: string;
  shell: Exclude<ShellKind, "auto"> | "direct";
  cwdVirtual: string;
  cwdNative: string;
  pid: number;
  processIdentity?: string;
  startedAtMs: number;
  finishedAtMs?: number;
  status: ManagedTaskRecord["status"];
  exitCode: number | null;
  headFilePath: string;
  tailSlotPaths: [string, string];
  activeTailSlot: 0 | 1;
}

function isPidAliveLocal(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Captures an exact, OS-level immutable process identity fingerprint:
 *  - Windows: exact 100ns `StartTime.ToFileTimeUtc()` (unique per process creation)
 *  - Linux: `/proc/sys/kernel/random/boot_id` + exact field 22 `starttime` ticks from `/proc/<pid>/stat`
 * Eliminates heuristic time-window PID-reuse ambiguity completely! (Fixes P0-04!)
 */
function captureProcessIdentitySync(pid: number): string | null {
  if (!isPidAliveLocal(pid)) return null;
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToFileTimeUtc().ToString() }`,
        ],
        { encoding: "utf8", timeout: 2500, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      return /^\d{15,}$/.test(out) ? `win:${pid}:${out}` : null;
    }
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen < 0) return null;
      const fields = stat.slice(rparen + 2).split(" ");
      const startTicks = fields[19];
      const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (!startTicks || !/^\d+$/.test(startTicks) || !bootId) return null;
      return `linux:${bootId}:${pid}:${startTicks}`;
    }
  } catch {
    return null;
  }
  return null;
}

function verifyProcessIdentitySync(pid: number, expectedIdentity: string | undefined): boolean {
  // Records without an exact captured OS process identity are NEVER eligible for automatic cross-restart kill! (Fixes P0-04!)
  if (!expectedIdentity) return false;
  const current = captureProcessIdentitySync(pid);
  return current !== null && current === expectedIdentity;
}

export class LocalExecManager {
  private readonly detected = detectLocalShells();
  private readonly tasks = new Map<string, ManagedTaskRecord>();
  private readonly logDir: string;
  private readonly indexPath: string;
  private readonly headLimitBytes: number;
  private readonly tailSegmentBytes: number;

  constructor(
    logDir?: string,
    opts?: { headLimitBytes?: number; tailSegmentBytes?: number },
  ) {
    // Stable cross-restart directory (NOT process.pid!) so background CUDA/Python tasks survive T3 Server restarts! (Fixes P0-08!)
    this.logDir = logDir ?? path.join(os.homedir(), ".t3-rw-tasks");
    this.indexPath = path.join(this.logDir, "bg-tasks.json");
    this.headLimitBytes = opts?.headLimitBytes ?? 1024 * 1024;
    this.tailSegmentBytes = opts?.tailSegmentBytes ?? Math.floor(MAX_LOCAL_LOG_FILE_BYTES / 2);
    fs.mkdirSync(this.logDir, { recursive: true });
    this.loadPersistedBackgroundTasks();
  }

  private loadPersistedBackgroundTasks(): void {
    if (!fs.existsSync(this.indexPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, "utf8")) as {
        tasks?: PersistedBgTaskEntry[];
      };
      const now = Date.now();
      let dirty = false;
      for (const entry of parsed.tasks ?? []) {
        if (!entry.taskId || !entry.pid || !entry.workspaceRootKey) continue;
        // CRITICAL (Fixes P0-R6-01!): NEVER resurrect an already-terminal task into "running" on PID reuse!
        const wasRunning = entry.status === "running" || entry.status === "cancelling";
        const alive = wasRunning ? isPidAliveLocal(entry.pid) : false;
        const identityVerified = alive
          ? verifyProcessIdentitySync(entry.pid, entry.processIdentity)
          : false;
        // Drop finished/dead tasks older than 24h
        if (!identityVerified && now - (entry.finishedAtMs ?? entry.startedAtMs) > 24 * 60 * 60 * 1000) {
          dirty = true;
          continue;
        }
        const headBytes = fs.existsSync(entry.headFilePath)
          ? fs.statSync(entry.headFilePath).size
          : 0;
        const curPath = entry.tailSlotPaths[entry.activeTailSlot];
        const prevPath = entry.tailSlotPaths[entry.activeTailSlot === 0 ? 1 : 0];
        const curBytes = fs.existsSync(curPath) ? fs.statSync(curPath).size : 0;
        const prevBytes = fs.existsSync(prevPath) ? fs.statSync(prevPath).size : 0;
        let status: ManagedTaskRecord["status"];
        if (!wasRunning) {
          status = entry.status;
        } else if (identityVerified) {
          status = "running";
        } else if (alive) {
          // PID exists but creation time does NOT match -> OS reused PID! Mark orphaned & NEVER kill!
          status = "orphaned";
        } else {
          status = "completed";
        }
        if (status !== entry.status) dirty = true;
        this.tasks.set(entry.taskId, {
          taskId: entry.taskId,
          leaseId: entry.leaseId,
          workspaceId: entry.workspaceId,
          workspaceRootKey: entry.workspaceRootKey,
          ...(entry.trustDomainKey ? { trustDomainKey: entry.trustDomainKey } : {}),
          threadId: entry.threadId,
          ...(entry.subagentThreadId ? { subagentThreadId: entry.subagentThreadId } : {}),
          command: entry.command,
          shell: entry.shell,
          cwdVirtual: entry.cwdVirtual,
          cwdNative: entry.cwdNative,
          background: true,
          pid: entry.pid,
          ...(entry.processIdentity ? { processIdentity: entry.processIdentity } : {}),
          status,
          exitCode: entry.exitCode,
          startedAtMs: entry.startedAtMs,
          ...(!alive ? { finishedAtMs: entry.finishedAtMs ?? now } : {}),
          headFilePath: entry.headFilePath,
          tailSlotPaths: entry.tailSlotPaths,
          activeTailSlot: entry.activeTailSlot,
          tailPrevPath: prevPath,
          tailCurPath: curPath,
          headFd: null,
          tailCurFd: null,
          headBytes,
          tailPrevBytes: prevBytes,
          tailCurBytes: curBytes,
          droppedPrefixBytes: 0,
          totalOutputBytes: Math.max(headBytes, prevBytes + curBytes),
          diskLogCapped: false,
          child: null,
          donePromise: Promise.resolve(),
        });
      }
      if (dirty) this.persistBackgroundTasks();
    } catch {
      // ignore corrupted index
    }
  }

  private persistBackgroundTasks(): void {
    try {
      const list: PersistedBgTaskEntry[] = [];
      for (const t of this.tasks.values()) {
        if (!t.background || !t.pid) continue;
        list.push({
          taskId: t.taskId,
          leaseId: t.leaseId,
          workspaceId: t.workspaceId,
          workspaceRootKey: t.workspaceRootKey,
          ...(t.trustDomainKey ? { trustDomainKey: t.trustDomainKey } : {}),
          threadId: t.threadId,
          ...(t.subagentThreadId ? { subagentThreadId: t.subagentThreadId } : {}),
          command: t.command,
          shell: t.shell,
          cwdVirtual: t.cwdVirtual,
          cwdNative: t.cwdNative,
          pid: t.pid,
          ...(t.processIdentity ? { processIdentity: t.processIdentity } : {}),
          startedAtMs: t.startedAtMs,
          ...(t.finishedAtMs !== undefined ? { finishedAtMs: t.finishedAtMs } : {}),
          status: t.status,
          exitCode: t.exitCode,
          headFilePath: t.headFilePath,
          tailSlotPaths: t.tailSlotPaths,
          activeTailSlot: t.activeTailSlot,
        });
      }
      const tmp = `${this.indexPath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ tasks: list }, null, 2), "utf8");
      fs.renameSync(tmp, this.indexPath);
    } catch {
      // best-effort persistence
    }
  }

  get rgPath(): string | null {
    return this.detected.rgPath;
  }

  private resolveShell(requested?: ShellKind): ResolvedShell {
    if (requested && requested !== "auto") {
      const explicit = this.detected.shells.get(requested);
      if (!explicit) {
        // NEVER silently switch to a different shell interpreter when caller explicitly picked one!
        throw new LocalExecError(
          "SHELL_UNAVAILABLE",
          `Requested shell "${requested}" is not installed on this client. Available shells: [${[...this.detected.shells.keys()].join(", ")}]`,
        );
      }
      return explicit;
    }
    const fallback = this.detected.shells.get(this.detected.defaultShell);
    if (!fallback) {
      throw new LocalExecError(
        "SHELL_UNAVAILABLE",
        `No usable shell available on client (${process.platform})`,
      );
    }
    return fallback;
  }

  private buildSafeEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    env.PYTHONIOENCODING = "utf-8";
    env.LANG = env.LANG ?? "C.UTF-8";
    delete env.T3_REMOTE_HOST_TOKEN;
    return env;
  }

  private pruneOldFinishedTasks(): void {
    const finished = [...this.tasks.values()]
      .filter((t) => t.status !== "running" && t.status !== "cancelling")
      .sort((a, b) => (a.finishedAtMs ?? 0) - (b.finishedAtMs ?? 0));
    while (finished.length > MAX_RETAINED_FINISHED_TASKS) {
      const oldest = finished.shift()!;
      this.tasks.delete(oldest.taskId);
      fs.promises.unlink(oldest.headFilePath).catch(() => {});
      fs.promises.unlink(oldest.tailPrevPath).catch(() => {});
      fs.promises.unlink(oldest.tailCurPath).catch(() => {});
    }
  }

  async exec(mapper: WorkspacePathMapper, input: ExecCommandInput): Promise<ExecCommandResult> {
    const resolvedCwd = mapper.resolve(input.cwd ?? ".");
    const useDirectArgv = Array.isArray(input.argv) && input.argv.length > 0;
    const shell = useDirectArgv ? null : this.resolveShell(input.shell);
    const taskId = `task_${crypto.randomBytes(6).toString("hex")}`;
    const timeoutMs = Math.min(
      Math.max(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1000),
      MAX_TIMEOUT_MS,
    );
    const maxOutputBytes = Math.min(
      Math.max(input.maxOutputBytes ?? DEFAULT_INLINE_OUTPUT_BYTES, 1024),
      256 * 1024,
    );

    if (input.signal?.aborted) {
      throw new LocalExecError("EXEC_CANCELLED", "Command cancelled before spawn");
    }

    const headFilePath = path.join(this.logDir, `${taskId}.head.log`);
    const slot0Path = path.join(this.logDir, `${taskId}.tail.0.log`);
    const slot1Path = path.join(this.logDir, `${taskId}.tail.1.log`);
    let headFd: number | null = null;
    let tailCurFd: number | null = null;
    let logDegraded: string | undefined;
    try {
      headFd = fs.openSync(headFilePath, "w");
      tailCurFd = fs.openSync(slot0Path, "w");
    } catch (err: unknown) {
      if (headFd !== null) {
        try {
          fs.closeSync(headFd);
        } catch {
          // ignore
        }
        headFd = null;
      }
      logDegraded = `Failed to initialize disk log: ${err instanceof Error ? err.message : String(err)}`;
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    const record: ManagedTaskRecord = {
      taskId,
      leaseId: input.leaseId,
      workspaceId: input.workspaceId,
      workspaceRootKey: mapper.resolve(".").canonicalKey,
      ...(input.trustDomainKey ? { trustDomainKey: input.trustDomainKey } : {}),
      threadId: input.threadId,
      subagentThreadId: input.subagentThreadId,
      command: useDirectArgv ? input.argv!.join(" ") : input.command,
      shell: useDirectArgv ? "direct" : shell!.kind,
      cwdVirtual: resolvedCwd.virtualPath,
      cwdNative: resolvedCwd.nativePath,
      background: Boolean(input.background),
      status: "running",
      exitCode: null,
      startedAtMs: Date.now(),
      headFilePath,
      tailSlotPaths: [slot0Path, slot1Path],
      activeTailSlot: 0,
      tailPrevPath: slot1Path,
      tailCurPath: slot0Path,
      headFd,
      tailCurFd,
      headBytes: 0,
      tailPrevBytes: 0,
      tailCurBytes: 0,
      droppedPrefixBytes: 0,
      totalOutputBytes: 0,
      diskLogCapped: false,
      ...(logDegraded ? { logDegraded } : {}),
      child: null,
      donePromise,
    };

    const closeLogFds = () => {
      if (record.headFd !== null) {
        try {
          fs.closeSync(record.headFd);
        } catch {
          // ignore
        }
        record.headFd = null;
      }
      if (record.tailCurFd !== null) {
        try {
          fs.closeSync(record.tailCurFd);
        } catch {
          // ignore
        }
        record.tailCurFd = null;
      }
    };

    const spawnCmd = useDirectArgv ? input.argv![0]! : shell!.executable;
    const spawnArgs = useDirectArgv ? input.argv!.slice(1) : shell!.buildArgs(input.command);

    let child: ChildProcess;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        cwd: resolvedCwd.nativePath,
        env: this.buildSafeEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (spawnErr: unknown) {
      // Roll back open FDs cleanly on synchronous spawn error (Fixes P0-11!)
      closeLogFds();
      throw new LocalExecError(
        "INTERNAL_ERROR",
        `Failed to spawn "${spawnCmd}": ${spawnErr instanceof Error ? spawnErr.message : String(spawnErr)}`,
      );
    }

    this.tasks.set(taskId, record);
    record.child = child;
    record.pid = child.pid;
    if (input.background && child.pid) {
      const exactId = captureProcessIdentitySync(child.pid);
      if (exactId) record.processIdentity = exactId;
    }

    /**
     * Rotates between TWO fixed slot files WITHOUT calling renameSync (immune to Windows AV/reader locks!).
     * Never throws out of stdout/stderr event handlers (Fixes P0-11!).
     */
    const rotateTailSegment = () => {
      try {
        const nextSlot: 0 | 1 = record.activeTailSlot === 0 ? 1 : 0;
        const nextPath = record.tailSlotPaths[nextSlot];
        // Open next slot BEFORE mutating state so if open fails, the previous segment stays completely intact!
        const nextFd = fs.openSync(nextPath, "w");
        if (record.tailCurFd !== null) {
          try {
            fs.closeSync(record.tailCurFd);
          } catch {
            // ignore
          }
        }
        if (record.tailPrevBytes > 0) {
          record.droppedPrefixBytes += record.tailPrevBytes;
          record.diskLogCapped = true;
        }
        record.tailPrevPath = record.tailCurPath;
        record.tailPrevBytes = record.tailCurBytes;
        record.activeTailSlot = nextSlot;
        record.tailCurPath = nextPath;
        record.tailCurBytes = 0;
        record.tailCurFd = nextFd;
      } catch (err: unknown) {
        record.diskLogCapped = true;
        record.logDegraded = `Tail log rotation failed: ${err instanceof Error ? err.message : String(err)}`;
        if (record.tailCurFd !== null) {
          try {
            fs.closeSync(record.tailCurFd);
          } catch {
            // ignore
          }
          record.tailCurFd = null;
        }
      }
    };

    const appendChunk = (chunk: Buffer) => {
      try {
        record.totalOutputBytes += chunk.length;

        // 1) Retain startup head up to headLimitBytes
        if (record.headFd !== null && record.headBytes < this.headLimitBytes) {
          const remainingHead = this.headLimitBytes - record.headBytes;
          const headSlice = chunk.length > remainingHead ? chunk.subarray(0, remainingHead) : chunk;
          try {
            const wrote = fs.writeSync(record.headFd, headSlice);
            record.headBytes += wrote;
          } catch (err: unknown) {
            record.logDegraded = `Head log write error: ${err instanceof Error ? err.message : String(err)}`;
            try {
              fs.closeSync(record.headFd);
            } catch {
              // ignore
            }
            record.headFd = null;
          }
          if (record.headFd !== null && record.headBytes >= this.headLimitBytes) {
            try {
              fs.closeSync(record.headFd);
            } catch {
              // ignore
            }
            record.headFd = null;
          }
        }

        // 2) Rolling two-slot tail (always retains most recent 1..2 segments without renameSync!)
        let offset = 0;
        while (offset < chunk.length && record.tailCurFd !== null) {
          if (record.tailCurBytes >= this.tailSegmentBytes) {
            rotateTailSegment();
            if (record.tailCurFd === null) break;
          }
          const avail = Math.max(1, this.tailSegmentBytes - record.tailCurBytes);
          const piece = chunk.subarray(offset, Math.min(chunk.length, offset + avail));
          try {
            const wrote = fs.writeSync(record.tailCurFd, piece);
            record.tailCurBytes += wrote;
            if (wrote <= 0) break;
            offset += wrote;
          } catch (err: unknown) {
            record.diskLogCapped = true;
            record.logDegraded = `Tail log write error: ${err instanceof Error ? err.message : String(err)}`;
            try {
              fs.closeSync(record.tailCurFd);
            } catch {
              // ignore
            }
            record.tailCurFd = null;
            break;
          }
        }
      } catch {
        // Hard barrier: NEVER let log I/O throw an uncaught exception from child process stream events!
      }
    };

    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);

    const finalizeLogStream = () => {
      closeLogFds();
      return Promise.resolve();
    };

    child.once("error", (err) => {
      appendChunk(Buffer.from(`\n[spawn error] ${err.message}\n`, "utf8"));
      if (record.status === "running" || record.status === "cancelling") {
        record.status = "failed";
        record.exitCode = -1;
        record.finishedAtMs = Date.now();
      }
      record.child = null;
      void finalizeLogStream().then(() => {
        resolveDone();
        this.pruneOldFinishedTasks();
      });
    });

    child.once("close", (code) => {
      if (record.status === "running") {
        record.exitCode = code;
        record.status = code === 0 ? "completed" : "failed";
        record.finishedAtMs = Date.now();
      } else if (record.status === "cancelling") {
        record.exitCode = code;
        record.status = "cancelled";
        record.finishedAtMs = Date.now();
      }
      record.child = null;
      if (record.background) this.persistBackgroundTasks();
      void finalizeLogStream().then(() => {
        resolveDone();
        this.pruneOldFinishedTasks();
      });
    });

    if (input.background) {
      this.persistBackgroundTasks();
      await Promise.race([donePromise, new Promise((r) => setTimeout(r, 400))]);
      const sliced = readLogHeadTail(record, maxOutputBytes);
      return {
        taskId,
        status: record.status,
        shell: record.shell,
        cwd: resolvedCwd.virtualPath,
        clientCwd: resolvedCwd.nativePath,
        exitCode: record.exitCode,
        durationMs: (record.finishedAtMs ?? Date.now()) - record.startedAtMs,
        output: sliced.text,
        outputTruncated: sliced.truncated,
        totalOutputBytes: record.totalOutputBytes,
      };
    }

    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    let cancelledBySignal = false;
    let resolveAbortRace: (() => void) | undefined;
    const onSignalAbort = () => {
      cancelledBySignal = true;
      resolveAbortRace?.();
    };
    const abortRace = new Promise<void>((resolve) => {
      resolveAbortRace = resolve;
      if (input.signal) {
        if (input.signal.aborted) {
          cancelledBySignal = true;
          resolve();
        } else {
          input.signal.addEventListener("abort", onSignalAbort, { once: true });
        }
      }
    });

    await Promise.race([
      donePromise,
      abortRace,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (input.signal) input.signal.removeEventListener("abort", onSignalAbort);

    if (cancelledBySignal && record.status === "running" && record.child) {
      record.status = "cancelling";
      const { exited: ok } = await killProcessTreeAsync(record.child, donePromise, record.pid);
      if (!ok && record.status === "cancelling") {
        record.status = "cancellation-failed";
      } else if (record.status === "cancelling") {
        record.status = "cancelled";
        record.finishedAtMs = Date.now();
      }
    } else if (timedOut && record.status === "running" && record.child) {
      record.status = "cancelling";
      const { exited: ok } = await killProcessTreeAsync(record.child, donePromise, record.pid);
      record.status = ok ? "timed_out" : "cancellation-failed";
      record.finishedAtMs = Date.now();
    }

    const sliced = readLogHeadTail(record, maxOutputBytes);
    const cleanedOutput =
      record.shell === "pwsh" || record.shell === "powershell"
        ? cleanTerminalOutputNoise(sliced.text)
        : sliced.text;
    return {
      taskId,
      status: record.status,
      shell: record.shell,
      cwd: resolvedCwd.virtualPath,
      clientCwd: resolvedCwd.nativePath,
      exitCode: record.exitCode,
      durationMs: (record.finishedAtMs ?? Date.now()) - record.startedAtMs,
      output: cleanedOutput,
      outputTruncated: sliced.truncated,
      totalOutputBytes: record.totalOutputBytes,
    };
  }

  getTaskCwdForScope(input: {
    leaseId: string;
    workspaceId: string;
    workspaceRootKey?: string;
    trustDomainKey?: string;
    threadId: string;
    taskId: string;
  }): string | undefined {
    const t = this.tasks.get(input.taskId);
    if (!t) return undefined;
    const belongs =
      (t.threadId === input.threadId &&
        t.workspaceId === input.workspaceId &&
        t.leaseId === input.leaseId) ||
      (t.background === true &&
        Boolean(input.workspaceRootKey) &&
        t.workspaceRootKey === input.workspaceRootKey &&
        (t.trustDomainKey ?? "") === (input.trustDomainKey ?? ""));
    return belongs ? t.cwdNative : undefined;
  }

  async controlTask(input: {
    leaseId: string;
    workspaceId: string;
    workspaceRootKey?: string;
    trustDomainKey?: string;
    threadId: string;
    action: "list" | "status" | "output" | "tail" | "kill";
    taskId?: string;
    offsetBytes?: number;
    maxBytes?: number;
    allowTaskCwd?: (cwdNative: string) => boolean;
  }): Promise<Record<string, unknown>> {
    // Same-lease tasks OR surviving background tasks belonging to BOTH the SAME canonical project root
    // AND the SAME Host/Device trust domain! (Fixes P0-R5 & P0-08!)
    const belongs = (t: ManagedTaskRecord) =>
      (t.threadId === input.threadId &&
        t.workspaceId === input.workspaceId &&
        t.leaseId === input.leaseId) ||
      (t.background === true &&
        Boolean(input.workspaceRootKey) &&
        t.workspaceRootKey === input.workspaceRootKey &&
        (t.trustDomainKey ?? "") === (input.trustDomainKey ?? ""));

    if (input.action === "list") {
      const items = [...this.tasks.values()]
        .filter((t) => belongs(t) && (!input.allowTaskCwd || input.allowTaskCwd(t.cwdNative)))
        .map((t) => ({
          taskId: t.taskId,
          command: t.command.slice(0, 120),
          shell: t.shell,
          cwd: t.cwdVirtual,
          background: t.background,
          subagentThreadId: t.subagentThreadId,
          status: t.status,
          exitCode: t.exitCode,
          totalOutputBytes: t.totalOutputBytes,
          durationMs: (t.finishedAtMs ?? Date.now()) - t.startedAtMs,
        }));
      return { tasks: items };
    }

    const rec = input.taskId ? this.tasks.get(input.taskId) : undefined;
    if (!rec || !belongs(rec)) {
      throw new LocalExecError(
        "NOT_FOUND",
        `Task not found in this workspace/lease: ${input.taskId ?? "(missing)"}`,
      );
    }

    if (input.action === "kill") {
      // NEVER terminate completed/failed/cancelled/orphaned tasks just because rec.pid is stored! (Fixes P0-R6-01!)
      if (rec.status === "orphaned") {
        throw new LocalExecError(
          "EXEC_CANCELLED",
          `Refusing to terminate task ${rec.taskId}: PID ${rec.pid} identity could not be verified (possible OS PID reuse).`,
        );
      }
      if (rec.status === "running") {
        // Re-verify exact OS process identity for adopted cross-restart tasks right before kill! (Fixes P0-04!)
        if (!rec.child && rec.pid && !verifyProcessIdentitySync(rec.pid, rec.processIdentity)) {
          rec.status = "orphaned";
          rec.finishedAtMs = Date.now();
          if (rec.background) this.persistBackgroundTasks();
          throw new LocalExecError(
            "EXEC_CANCELLED",
            `Refusing to terminate adopted task ${rec.taskId}: PID ${rec.pid} identity no longer matches original process.`,
          );
        }
        rec.status = "cancelling";
        const { exited, diagnostic } = await killProcessTreeAsync(rec.child, rec.donePromise, rec.pid);
        if (!exited && rec.status === "cancelling") {
          rec.status = "cancellation-failed";
        } else if (rec.status === "cancelling") {
          rec.status = "cancelled";
          rec.finishedAtMs = Date.now();
        }
        if (diagnostic) {
          rec.logDegraded = rec.logDegraded ? `${rec.logDegraded}; kill: ${diagnostic}` : `kill: ${diagnostic}`;
        }
        if (rec.background) this.persistBackgroundTasks();
      }
      return {
        taskId: rec.taskId,
        status: rec.status,
        exitCode: rec.exitCode,
        durationMs: (rec.finishedAtMs ?? Date.now()) - rec.startedAtMs,
      };
    }

    if (input.action === "status") {
      return {
        taskId: rec.taskId,
        command: rec.command,
        shell: rec.shell,
        cwd: rec.cwdVirtual,
        status: rec.status,
        exitCode: rec.exitCode,
        totalOutputBytes: rec.totalOutputBytes,
        storedLogBytes: rec.tailPrevBytes + rec.tailCurBytes,
        droppedPrefixBytes: rec.droppedPrefixBytes,
        diskLogCapped: rec.diskLogCapped,
        durationMs: (rec.finishedAtMs ?? Date.now()) - rec.startedAtMs,
      };
    }

    const maxBytes = Math.min(Math.max(input.maxBytes ?? 32 * 1024, 512), 128 * 1024);
    const availableEnd = rec.droppedPrefixBytes + rec.tailPrevBytes + rec.tailCurBytes;

    if (input.action === "tail") {
      const start = Math.max(rec.droppedPrefixBytes, availableEnd - maxBytes);
      const len = availableEnd - start;
      const buf = readRollingTailRange(rec, start, len);
      const decoded = decodeUtf8SliceClean(buf);
      return {
        taskId: rec.taskId,
        status: rec.status,
        exitCode: rec.exitCode,
        offsetBytes: start + decoded.start,
        nextOffsetBytes: start + decoded.end,
        droppedPrefixBytes: rec.droppedPrefixBytes,
        totalOutputBytes: rec.totalOutputBytes,
        output:
          rec.shell === "pwsh" || rec.shell === "powershell"
            ? cleanTerminalOutputNoise(decoded.text)
            : decoded.text,
      };
    }

    // action === "output": advance cursor strictly by actually decoded UTF-8 bytes!
    // When task is still running and trailing bytes form an incomplete multi-byte UTF-8 char (decoded.end === 0),
    // hold cursor at `offset` until remaining bytes arrive so Chinese characters are NEVER dropped! (Fixes P1-09!)
    const requestedOffset = Math.max(0, input.offsetBytes ?? 0);
    const offset = Math.max(rec.droppedPrefixBytes, Math.min(requestedOffset, availableEnd));
    const len = Math.min(maxBytes, Math.max(0, availableEnd - offset));
    const buf = readRollingTailRange(rec, offset, len);
    const decoded = decodeUtf8SliceClean(buf);
    const isStillActive = rec.status === "running" || rec.status === "cancelling";
    let nextOffset: number;
    let outputText = decoded.text;
    if (decoded.end > 0) {
      nextOffset = offset + decoded.end;
    } else if (len > 0 && isStillActive) {
      // Wait for trailing bytes of the incomplete multi-byte UTF-8 sequence
      nextOffset = offset;
      outputText = "";
    } else {
      // Task already ended with invalid/incomplete trailing bytes; flush them once so pagination terminates
      nextOffset = offset + len;
      outputText = len > 0 ? buf.toString("utf8") : "";
    }
    return {
      taskId: rec.taskId,
      status: rec.status,
      exitCode: rec.exitCode,
      offsetBytes: offset + (decoded.end > 0 ? decoded.start : 0),
      nextOffsetBytes: nextOffset,
      droppedPrefixBytes: rec.droppedPrefixBytes,
      totalOutputBytes: rec.totalOutputBytes,
      hasMore: nextOffset < availableEnd && nextOffset > offset,
      output:
        rec.shell === "pwsh" || rec.shell === "powershell"
          ? cleanTerminalOutputNoise(outputText)
          : outputText,
    };
  }

  async cancelForegroundForScope(opts: {
    threadId: string;
    leaseId?: string;
    subagentThreadId?: string;
  }): Promise<number> {
    const targets = [...this.tasks.values()].filter(
      (rec) =>
        rec.threadId === opts.threadId &&
        (!opts.leaseId || rec.leaseId === opts.leaseId) &&
        (!opts.subagentThreadId || rec.subagentThreadId === opts.subagentThreadId) &&
        !rec.background &&
        rec.status === "running" &&
        rec.child !== null,
    );
    let cancelledCount = 0;
    await Promise.all(
      targets.map(async (rec) => {
        rec.status = "cancelling";
        const { exited: ok } = await killProcessTreeAsync(rec.child!, rec.donePromise, rec.pid);
        if (!ok && rec.status === "cancelling") {
          rec.status = "cancellation-failed";
        } else {
          cancelledCount += 1;
        }
      }),
    );
    return cancelledCount;
  }

  async killAllForLease(threadId: string, leaseId: string): Promise<number> {
    const targets = [...this.tasks.values()].filter(
      (rec) => rec.threadId === threadId && rec.leaseId === leaseId && rec.status === "running" && rec.child !== null,
    );
    await Promise.all(
      targets.map(async (rec) => {
        rec.status = "cancelling";
        await killProcessTreeAsync(rec.child!, rec.donePromise, rec.pid);
      }),
    );
    return targets.length;
  }
}
