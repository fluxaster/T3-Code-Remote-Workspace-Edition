import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  confirmWindowsTreeGone,
  isWindowsProcessMissingError,
  terminateWindowsTree,
} from "../windowsProcessTree.ts";
import type { ClientCapabilities, ShellKind } from "../protocol/types.ts";
import { integer, pageBytes } from "../outputBudget.ts";
import { taskQueryWaitMs, type WorkspaceTaskQueryArgs } from "../protocol/taskQuery.ts";
import { TaskWaiters } from "./taskWaiters.ts";
import { guardChildPipes } from "../shared/childPipes.ts";
import { optionalFields } from "../optionalFields.ts";
import {
  belongsToScope,
  isActiveTaskStatus,
  type ManagedTaskRecord,
  type TaskScope,
} from "./taskStatus.ts";
import {
  captureProcessIdentitySync,
  isPidAliveLocal,
  verifyProcessIdentitySync,
} from "./taskProcess.ts";
import { TaskManifest, type TaskLogOptions } from "./taskManifest.ts";
import {
  closeTaskLog,
  createTaskLog,
  degrade,
  logHealth,
  openTaskLog,
  previewTaskLog,
  readTaskPage,
} from "./taskLog.ts";
import type { WorkspacePathMapper } from "./pathMapper.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
// Keep foreground sync exec strictly below 300s MCP/RPC timeout (fixes P0-I); use background=true for longer jobs!
const MAX_TIMEOUT_MS = 240_000;
export { cleanTerminalOutputNoise } from "./taskLog.ts";
export type { ManagedTaskRecord } from "./taskStatus.ts";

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
  buildArgs: (command: string, writeScript: (source: string) => string) => string[];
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
 * Wraps a PowerShell command using EncodedCommand (UTF-16LE base64) so arbitrary quotes/newlines
 * NEVER get mangled, disables CLIXML & ANSI color noise via -OutputFormat Text + PlainText rendering,
 * flushes deferred Format-Table/Select-Object output via `| Out-Default` (preventing silent output loss on `exit 0`),
 * AND preserves real native $LASTEXITCODE and PowerShell $? failures!
 */
function buildPowerShellArgs(
  this: ResolvedShell,
  command: string,
  writeScript: (source: string) => string,
): string[] {
  const args = ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text"];
  const fileArgs = [...args, "-ExecutionPolicy", "Bypass", "-File"];
  // CLM cannot set Console.OutputEncoding. Reuse the current launch argument after
  // chcp so the new process initializes with UTF-8, without embedding another script.
  const body = [
    "if ($env:T3_PS_UTF8_REEXEC -eq '1') {",
    "  Remove-Item Env:T3_PS_UTF8_REEXEC -ErrorAction Stop",
    "  if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') { $ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage' }",
    "} elseif ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage' -and [Console]::OutputEncoding.CodePage -ne 65001) {",
    "  try {",
    "    $ProgressPreference = 'SilentlyContinue'",
    '    & "$env:SystemRoot\\System32\\chcp.com" 65001 | Out-Null',
    "    if ($LASTEXITCODE -ne 0) { throw 'chcp 65001 failed' }",
    "    $__t3_self = (Get-Process -Id $PID -ErrorAction Stop).Path",
    "    if ($PSCommandPath) {",
    `      $__t3_args = '${fileArgs.join(" ")} "' + $PSCommandPath + '"'`,
    "    } elseif ([Environment]::CommandLine -match '-EncodedCommand\\s+([A-Za-z0-9+/=]+)\\s*$') {",
    `      $__t3_args = '${args.join(" ")} -EncodedCommand ' + $Matches[1]`,
    "    } else { throw 'Missing PowerShell launch argument' }",
    "    $env:T3_PS_UTF8_REEXEC = '1'",
    "    $__t3_proc = Start-Process -FilePath $__t3_self -ArgumentList $__t3_args -NoNewWindow -Wait -PassThru -ErrorAction Stop",
    "    if ($null -eq $__t3_proc -or $__t3_proc.ExitCode -isnot [int]) { throw 'Missing PowerShell exit code' }",
    "    exit $__t3_proc.ExitCode",
    '  } catch { Write-Output "PowerShell UTF-8 restart failed: $_"; exit 1 }',
    "}",
    "if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {",
    "  try {",
    "    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "    $OutputEncoding = [Console]::OutputEncoding",
    '  } catch { & "$env:SystemRoot\\System32\\chcp.com" 65001 2>$null | Out-Null }',
    "  if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }",
    "} else {",
    "  try { $OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}",
    '  & "$env:SystemRoot\\System32\\chcp.com" 65001 2>$null | Out-Null',
    "}",
    "$ProgressPreference = 'SilentlyContinue'",
    "$global:LASTEXITCODE = 0",
    "$script:__t3_ok = $true",
    "$script:__t3_code = 0",
    "& {",
    "try {",
    command,
    "$script:__t3_ok = $?",
    "} finally {",
    "$script:__t3_code = $global:LASTEXITCODE",
    "}",
    "} | Out-Default",
    "if ($null -ne $script:__t3_code -and $script:__t3_code -ne 0) { exit $script:__t3_code }",
    "if (-not $script:__t3_ok) { exit 1 }",
  ].join("\n");
  // Only argv[0] may need quotes. JS lengths count UTF-16 code units just like CreateProcessW.
  const encoded = [...args, "-EncodedCommand", Buffer.from(body, "utf16le").toString("base64")];
  const executable = /[ \t]/.test(this.executable) ? '"' + this.executable + '"' : this.executable;
  if ([executable, ...encoded].join(" ").length + 1 <= 24_000) return encoded;
  return [...fileArgs, writeScript(body)];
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
    const pwsh = findExecutableOnPath(["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "pwsh.exe"]);
    if (pwsh) {
      shells.set("pwsh", {
        kind: "pwsh",
        executable: pwsh,
        buildArgs: buildPowerShellArgs,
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
        buildArgs: buildPowerShellArgs,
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
  const hasGit = Boolean(
    findExecutableOnPath(process.platform === "win32" ? ["git.exe"] : ["git"]),
  );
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
      process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
    arch: process.arch,
    shells: [...detected.shells.keys()],
    defaultShell: detected.defaultShell,
    hasRipgrep: detected.rgPath !== null,
    hasGit: detected.hasGit,
    hasPython: detected.hasPython,
    caseInsensitiveFs: process.platform === "win32" || process.platform === "darwin",
    supportsCompression: true,
    supportsMediaTransfer: true,
    supportsHookBridge: true,
    supportsSilentRehydrate: true,
    supportsSilentTaskQuery: true,
    supportsTaskQueryWait: true,
  };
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
  expectedIdentity?: string,
): Promise<{ exited: boolean; diagnostic?: string }> {
  const pid = child?.pid ?? fallbackPid;
  if (!pid) {
    if (child && child.exitCode == null && child.signalCode == null) child.kill();
    return { exited: true };
  }
  let diagnostic: string | undefined;
  try {
    if (process.platform === "win32") {
      try {
        await terminateWindowsTree(pid, 10_000, expectedIdentity);
      } catch (err: unknown) {
        if (isWindowsProcessMissingError(err)) {
          // Parent already exited before taskkill ran; verify no descendants remain alive!
          try {
            await confirmWindowsTreeGone(pid, 5_000, true);
          } catch (confirmErr: unknown) {
            const cmsg = confirmErr instanceof Error ? confirmErr.message : String(confirmErr);
            diagnostic = `Parent exited while descendants may remain alive: ${cmsg}`.slice(0, 300);
          }
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          diagnostic = msg.slice(0, 300);
        }
      }
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        if (child) child.kill("SIGKILL");
        else if (verifyProcessIdentitySync(pid, expectedIdentity)) process.kill(pid, "SIGKILL");
      }
    }
  } catch (err: unknown) {
    diagnostic = err instanceof Error ? err.message : String(err);
  }
  if (!child) {
    if (diagnostic) return { exited: false, diagnostic };
    if (isPidAliveLocal(pid)) await new Promise((resolve) => setTimeout(resolve, 80));
    return isPidAliveLocal(pid)
      ? { exited: false, diagnostic: `PID ${pid} is still alive after termination attempt` }
      : { exited: true };
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const childExited = await Promise.race([
      donePromise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => resolve(child.exitCode !== null || child.signalCode !== null),
          5000,
        );
      }),
    ]);
    // Never claim full-tree cancellation succeeded when tree kill or descendant verification failed!
    const exited = diagnostic ? false : childExited;
    return { exited, ...(diagnostic ? { diagnostic } : {}) };
  } finally {
    if (timer) clearTimeout(timer);
  }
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
  nextOffsetBytes: number;
  offsetBytes: number;
  droppedPrefixBytes: number;
  outputIncomplete?: boolean;
  logDegraded?: string;
  spawnError?: boolean;
  pipeError?: string;
  exitCodeUnknown?: boolean;
}

export class LocalExecManager {
  private readonly detected = detectLocalShells();
  private readonly tasks = new Map<string, ManagedTaskRecord>();
  private readonly manifest: TaskManifest;
  private readonly stopping = new Map<ManagedTaskRecord, Promise<boolean>>();
  private readonly waiters = new TaskWaiters();

  get pendingTaskQueryCount(): number {
    return this.waiters.size;
  }

  constructor(logDir?: string, options: TaskLogOptions = {}) {
    this.manifest = new TaskManifest(
      logDir ?? path.join(os.homedir(), ".t3-rw-tasks"),
      this.tasks,
      options,
    );
  }

  private async stop(task: ManagedTaskRecord, timedOut = false): Promise<boolean> {
    const pending = this.stopping.get(task);
    if (pending) return pending;
    if (!isActiveTaskStatus(task.status)) return false;
    if (!task.child && (!task.pid || !verifyProcessIdentitySync(task.pid, task.processIdentity))) {
      task.status = "orphaned";
      task.finishedAtMs = Date.now();
      task.exitCodeUnknown = true;
      this.manifest.save(task);
      this.waiters.notify(task);
      throw new LocalExecError(
        "EXEC_CANCELLED",
        `Task ${task.taskId} process identity no longer matches`,
      );
    }
    if (timedOut) task.timedOut = true;
    task.status = "cancelling";
    this.manifest.save(task);
    const termination = killProcessTreeAsync(
      task.child,
      task.donePromise,
      task.pid,
      task.processIdentity,
    ).then(({ exited, diagnostic }) => {
      if (this.tasks.get(task.taskId) !== task) return exited;
      if (diagnostic) task.killDiagnostic = diagnostic;
      if (task.status === "cancelling") {
        if (exited) {
          task.status = task.pipeError ? "failed" : task.timedOut ? "timed_out" : "cancelled";
          task.finishedAtMs = Date.now();
          if (task.exitCode === null) task.exitCodeUnknown = true;
        } else {
          task.status = "cancellation-failed";
          delete task.finishedAtMs;
        }
        this.manifest.save(task);
        this.waiters.notify(task);
      }
      return exited;
    });
    this.stopping.set(task, termination);
    try {
      return await termination;
    } finally {
      this.stopping.delete(task);
    }
  }

  private taskStatus(task: ManagedTaskRecord) {
    return {
      taskId: task.taskId,
      status: task.status,
      exitCode: task.exitCode,
      durationMs: (task.finishedAtMs ?? Date.now()) - task.startedAtMs,
      ...optionalFields({
        spawnError: task.spawnError,
        timedOut: task.timedOut,
        exitCodeUnknown: task.exitCodeUnknown,
        killDiagnostic: task.killDiagnostic,
        pipeError: task.pipeError,
      }),
      ...logHealth(task),
    };
  }

  private summary(task: ManagedTaskRecord) {
    return {
      ...this.taskStatus(task),
      leaseId: task.leaseId,
      threadId: task.threadId,
      command: task.command,
      shell: task.shell,
      cwd: task.cwdVirtual,
      background: task.background,
      totalOutputBytes: task.totalOutputBytes,
      startedAtMs: task.startedAtMs,
      ...optionalFields({
        subagentThreadId: task.subagentThreadId,
        finishedAtMs: task.finishedAtMs,
      }),
    };
  }

  private result(task: ManagedTaskRecord, maxOutputBytes: number): ExecCommandResult {
    const preview = previewTaskLog(task, maxOutputBytes);
    return {
      ...this.taskStatus(task),
      shell: task.shell,
      cwd: task.cwdVirtual,
      clientCwd: task.cwdNative,
      ...preview,
    };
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
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "T3_PS_UTF8_REEXEC") delete env[key];
    }
    return env;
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
    const maxOutputBytes = pageBytes("exec", input.maxOutputBytes);

    if (input.signal?.aborted) {
      throw new LocalExecError("EXEC_CANCELLED", "Command cancelled before spawn");
    }

    const workspaceRootKey = mapper.resolve(".").canonicalKey;
    const storageError = this.manifest.prepare();
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    const spawnCmd = useDirectArgv ? input.argv![0]! : shell!.executable;
    let scriptPath: string | undefined;
    const writeScript = (script: string) => {
      const target = path.join(os.tmpdir(), `t3-exec-${crypto.randomUUID()}.ps1`);
      const fd = fs.openSync(target, "wx", 0o600);
      scriptPath = target;
      try {
        fs.writeFileSync(fd, "\ufeff" + script, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return target;
    };
    const removeScript = async () => {
      if (scriptPath === undefined) return;
      for (let delay = 25; ; delay *= 2) {
        try {
          await fs.promises.rm(scriptPath, { force: true });
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (delay > 400 || (code !== "EBUSY" && code !== "EPERM")) throw error;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    };

    let child: ChildProcess;
    try {
      const spawnArgs = shell ? shell.buildArgs(input.command, writeScript) : input.argv!.slice(1);
      child = spawn(spawnCmd, spawnArgs, {
        cwd: resolvedCwd.nativePath,
        env: this.buildSafeEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (spawnErr: unknown) {
      await removeScript();
      throw new LocalExecError(
        "INTERNAL_ERROR",
        `Failed to spawn "${spawnCmd}": ${spawnErr instanceof Error ? spawnErr.message : String(spawnErr)}`,
      );
    }

    const record: ManagedTaskRecord = {
      taskId,
      leaseId: input.leaseId,
      workspaceId: input.workspaceId,
      workspaceRootKey,
      ...(input.trustDomainKey !== undefined ? { trustDomainKey: input.trustDomainKey } : {}),
      threadId: input.threadId,
      ...(input.subagentThreadId !== undefined ? { subagentThreadId: input.subagentThreadId } : {}),
      command: useDirectArgv ? input.argv!.join(" ") : input.command,
      shell: useDirectArgv ? "direct" : shell!.kind,
      cwdVirtual: resolvedCwd.virtualPath,
      cwdNative: resolvedCwd.nativePath,
      background: Boolean(input.background),
      status: "running",
      exitCode: null,
      startedAtMs: Date.now(),
      ...createTaskLog(this.manifest.directory, taskId, storageError),
      child,
      donePromise,
    };
    this.tasks.set(taskId, record);
    if (child.pid !== undefined) record.pid = child.pid;
    if (input.background && child.pid) {
      const exactId = captureProcessIdentitySync(child.pid);
      if (exactId) record.processIdentity = exactId;
    }

    this.manifest.save(record);
    openTaskLog(record);
    let checkpointTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    const flush = () => {
      if (checkpointTimer) clearTimeout(checkpointTimer);
      checkpointTimer = undefined;
      if (this.tasks.get(taskId) === record) this.manifest.save(record);
    };
    const appendChunk = (chunk: Buffer) => {
      if (record.child !== child) return;
      const generation = record.tailGeneration;
      const first = record.totalOutputBytes === 0;
      this.manifest.append(record, chunk);
      this.waiters.notify(record);
      if (first || generation !== record.tailGeneration) {
        flush();
      } else if (!checkpointTimer) {
        checkpointTimer = setTimeout(flush, 1_000);
        checkpointTimer.unref();
      }
    };
    const finish = async (code: number | null) => {
      if (record.child !== child) return;
      child.off("close", finish);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      child.stdout?.off("data", appendChunk);
      child.stderr?.off("data", appendChunk);
      closeTaskLog(record);
      record.child = null;
      record.exitCode = code;
      if (record.spawnError || record.pipeError) record.status = "failed";
      else if (record.status === "running") record.status = code === 0 ? "completed" : "failed";
      else if (record.status !== "cancelling" && isActiveTaskStatus(record.status)) {
        record.status = record.timedOut ? "timed_out" : "cancelled";
      }
      if (record.status !== "cancelling") {
        record.finishedAtMs = Date.now();
      }
      // Retire the child before yielding to cleanup. A timeout during a
      // sharing violation must not target the PID of a process that exited.
      try {
        if (scriptPath) await removeScript();
      } catch (error) {
        degrade(record, "remove PowerShell script", error);
      }
      flush();
      this.waiters.notify(record);
      try {
        this.manifest.prune();
      } catch (error) {
        degrade(record, "prune logs", error);
      }
      resolveDone();
    };
    guardChildPipes(child, (stream, error) => {
      if (record.child !== child || record.status !== "running") return;
      record.pipeError = `read ${stream}: ${error.message}`.slice(0, 300);
      degrade(record, "read " + stream, error);
      // Leave already captured bytes and their absolute cursors untouched.
      void this.stop(record)
        .then((exited) => {
          if (record.child !== child) return;
          if (exited) finish(child.exitCode);
          else child.kill("SIGKILL");
        })
        .catch((cause) => {
          if (record.child !== child) return;
          record.killDiagnostic = String(cause);
          record.status = "cancellation-failed";
          flush();
        });
    });
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);
    child.on("error", (error) => {
      if (record.child !== child) return;
      if (child.pid !== undefined) {
        record.killDiagnostic = error.message;
        return;
      }
      appendChunk(Buffer.from(`\n[spawn error] ${error.message}\n`));
      record.spawnError = true;
      finish(-1);
    });
    child.once("close", finish);

    if (input.background) {
      if (typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)) {
        const delay = Math.min(Math.max(Math.floor(input.timeoutMs), 1000), 7_200_000);
        timeoutTimer = setTimeout(() => {
          if (record.status === "running" && record.child === child) void this.stop(record, true);
        }, delay);
        timeoutTimer.unref();
      }
      let initialWait: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          donePromise,
          new Promise<void>((resolve) => {
            initialWait = setTimeout(resolve, 400);
          }),
        ]);
      } finally {
        if (initialWait) clearTimeout(initialWait);
      }
      return this.result(record, maxOutputBytes);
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

    if ((cancelledBySignal || timedOut) && record.status === "running" && record.child) {
      await this.stop(record, timedOut);
    }
    return this.result(record, maxOutputBytes);
  }

  getTaskCwdForScope(input: TaskScope & { taskId: string }): string | undefined {
    this.manifest.prepare();
    const task = this.tasks.get(input.taskId);
    return task && belongsToScope(task, input) ? task.cwdNative : undefined;
  }

  async controlTask(
    input: TaskScope &
      Omit<WorkspaceTaskQueryArgs, "action"> & {
        action: WorkspaceTaskQueryArgs["action"] | "kill";
        signal?: AbortSignal;
        allowTaskCwd?: (cwdNative: string) => boolean;
      },
  ): Promise<Record<string, unknown>> {
    this.manifest.prepare();
    const visible = (task: ManagedTaskRecord) =>
      belongsToScope(task, input) && (!input.allowTaskCwd || input.allowTaskCwd(task.cwdNative));
    if (input.action === "list") {
      const visibleTasks = [...this.tasks.values()].filter(visible);
      this.manifest.refresh(visibleTasks.filter((task) => !this.stopping.has(task)));
      const items = visibleTasks.map((task) => ({
        ...this.summary(task),
        command: task.command.slice(0, 120),
      }));
      return { tasks: items };
    }
    const task = input.taskId ? this.tasks.get(input.taskId) : undefined;
    if (!task || !belongsToScope(task, input)) {
      throw new LocalExecError(
        "NOT_FOUND",
        `Task not found in this workspace/lease: ${input.taskId ?? "(missing)"}`,
      );
    }
    const refresh = () => {
      if (!this.stopping.has(task)) this.manifest.refresh([task]);
    };
    refresh();
    if (input.action === "kill") {
      if (task.status === "orphaned") {
        throw new LocalExecError(
          "EXEC_CANCELLED",
          `Refusing to terminate task ${task.taskId}: PID ${task.pid} identity could not be verified (possible OS PID reuse).`,
        );
      }
      await this.stop(task);
      return this.taskStatus(task);
    }
    const waitMs = taskQueryWaitMs(input.action, input.waitMs);
    const offset = integer(input.offsetBytes);
    const tail = input.action === "tail";
    const readPage = () =>
      readTaskPage(task, offset, pageBytes("task", input.maxBytes), tail, waitMs > 0);
    let page: ReturnType<typeof readPage> | undefined;
    if (waitMs > 0 && isActiveTaskStatus(task.status)) {
      await this.waiters.wait(task, {
        directory: this.manifest.directory,
        refresh,
        waitMs,
        signal: input.signal,
        ready: () => {
          if (!isActiveTaskStatus(task.status)) return true;
          if (input.action === "status" || task.totalOutputBytes <= offset) return false;
          // A split UTF-8 sequence must not cause empty pages at the same cursor.
          page = readPage();
          return page.nextOffsetBytes > offset;
        },
      });
      if (input.signal?.aborted) throw new LocalExecError("EXEC_CANCELLED", "Task query cancelled");
      refresh();
    }
    if (input.action === "status") {
      return {
        ...this.summary(task),
        storedLogBytes: task.tailPrevBytes + task.tailCurBytes,
        droppedPrefixBytes: task.droppedPrefixBytes,
        diskLogCapped: task.diskLogCapped,
      };
    }
    // Reuse a page only while its byte range and live decoding rules still match.
    if (
      !page ||
      page.totalOutputBytes !== task.totalOutputBytes ||
      !isActiveTaskStatus(task.status)
    ) {
      page = readPage();
    }
    return { ...this.taskStatus(task), ...page };
  }

  async cancelForegroundForScope(opts: {
    threadId: string;
    leaseId?: string;
    subagentThreadId?: string;
  }): Promise<number> {
    const targets = [...this.tasks.values()].filter(
      (task) =>
        task.threadId === opts.threadId &&
        (opts.leaseId === undefined || task.leaseId === opts.leaseId) &&
        (opts.subagentThreadId === undefined || task.subagentThreadId === opts.subagentThreadId) &&
        !task.background &&
        task.status === "running" &&
        task.child !== null,
    );
    return (await Promise.all(targets.map((task) => this.stop(task)))).filter(Boolean).length;
  }

  async killAllForLease(threadId: string, leaseId: string): Promise<number> {
    const targets = [...this.tasks.values()].filter(
      (task) =>
        task.threadId === threadId &&
        task.leaseId === leaseId &&
        task.status === "running" &&
        task.child !== null,
    );
    return (await Promise.all(targets.map((task) => this.stop(task)))).filter(Boolean).length;
  }
}
