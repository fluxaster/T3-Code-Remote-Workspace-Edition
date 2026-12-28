import * as fs from "node:fs";
import { execFileSync } from "node:child_process";

export function isPidAliveLocal(pid: number): boolean {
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
 * An adopted task list uses one Windows query, even if several jobs survived.
 */
export function processIdentities(pids: readonly number[]): ReadonlyMap<number, string> {
  const result = new Map<number, string>();
  const live = [...new Set(pids)].filter(isPidAliveLocal);
  if (process.platform === "win32") {
    for (let start = 0; start < live.length; start += 512) {
      const ids = live.slice(start, start + 512);
      // A PID can disappear between the liveness check and Get-Process. On
      // Windows PowerShell a direct pipeline then exits 1 even for valid peers.
      const query = [
        `$found = @(Get-Process -Id ${ids.join(",")} -ErrorAction SilentlyContinue)`,
        "$found | ForEach-Object { if ($_.StartTime) { '{0}:{1}' -f $_.Id,$_.StartTime.ToFileTimeUtc() } }",
      ].join("\n");
      try {
        const output = execFileSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", query],
          {
            encoding: "utf8",
            timeout: 2500,
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
          },
        );
        for (const line of output.split(/\r?\n/)) {
          const fields = /^(\d+):(\d{15,})$/.exec(line);
          if (fields) result.set(Number(fields[1]), "win:" + line);
        }
      } catch (error) {
        // A failed identity probe denies adoption and termination for this batch.
        const failure = error as NodeJS.ErrnoException & { status?: number };
        console.warn(
          "[local-exec] Process identity unavailable",
          failure.code ?? failure.status ?? failure.message,
        );
      }
    }
  } else if (process.platform === "linux" && live.length) {
    let bootId: string;
    try {
      bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    } catch (error) {
      console.warn("[local-exec] Boot identity unavailable", (error as NodeJS.ErrnoException).code);
      return result;
    }
    for (const pid of live) {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const rparen = stat.lastIndexOf(")");
        const ticks = stat.slice(rparen + 2).split(" ")[19];
        if (rparen > 0 && ticks && /^\d+$/.test(ticks) && bootId)
          result.set(pid, `linux:${bootId}:${pid}:${ticks}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn(
            "[local-exec] Process identity unavailable",
            (error as NodeJS.ErrnoException).code,
          );
        }
      }
    }
  }
  return result;
}

export function captureProcessIdentitySync(pid: number): string | null {
  return processIdentities([pid]).get(pid) ?? null;
}

export function verifyProcessIdentitySync(
  pid: number,
  expectedIdentity: string | undefined,
): boolean {
  // Records without an exact captured OS process identity are NEVER eligible for automatic cross-restart kill! (Fixes P0-04!)
  if (!expectedIdentity) return false;
  const current = captureProcessIdentitySync(pid);
  return current !== null && current === expectedIdentity;
}
