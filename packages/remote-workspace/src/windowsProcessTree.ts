import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export function isWindowsProcessMissingError(err: unknown): boolean {
  const e = err as { code?: number | string; stderr?: string; stdout?: string; message?: string };
  if (e?.code === 128) return true;
  const combined = `${e?.stderr ?? ""} ${e?.stdout ?? ""} ${e?.message ?? ""}`.toLowerCase();
  return (
    combined.includes("not found") ||
    combined.includes("no running instance") ||
    combined.includes("没有找到进程") ||
    combined.includes("找不到进程")
  );
}

/** Windows can deny taskkill /T even for our own child. Keep the fallback tree-aware. */
export async function terminateWindowsTree(
  pid: number,
  timeout: number,
  expectedIdentity?: string,
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid)
    throw new Error("Invalid child PID");
  const requestedAt = Date.now();
  try {
    await run("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout });
    return;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (!/access (?:is )?denied|拒绝访问/i.test(failure.stderr ?? failure.message)) throw error;
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      throw Object.assign(new Error("Process not found"), { code: 128 });
    }
    throw error;
  }
  // A restored task must match its exact creation timestamp. For a live child reject
  // any new process started after the original request, even if its PID was reused.
  const expected = expectedIdentity?.match(/^win:(\d+):(\d+)$/);
  if (expectedIdentity !== undefined && (!expected || Number(expected[1]) !== pid)) {
    throw new Error("Invalid Windows process identity");
  }
  const check = expected
    ? `$proc.StartTime.ToFileTimeUtc() -ne ${expected[2]}`
    : `([DateTimeOffset]$proc.StartTime).ToUnixTimeMilliseconds() -gt ${requestedAt}`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$proc = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    "if ($null -eq $proc) { exit 128 }",
    "try {",
    "  $null = $proc.Handle",
    `  if (${check}) { throw 'Process identity changed' }`,
    "  $proc.Kill($true)",
    "  if (!$proc.WaitForExit(2000)) { throw 'Process still alive' }",
    "} finally { $proc.Dispose() }",
  ].join("\n");
  await run("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    timeout,
  });
}
