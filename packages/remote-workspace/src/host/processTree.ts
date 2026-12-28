import type { ChildProcess } from "node:child_process";
import { isWindowsProcessMissingError, terminateWindowsTree } from "../windowsProcessTree.ts";

function isPosixGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // P1-R2-03: Only ESRCH proves the process group no longer exists; treat EPERM or any other error as still alive.
    return code !== "ESRCH";
  }
}

export interface ProcessTreeTerminateResult {
  /** True when the whole process tree / process group is confirmed terminated (or confirmed gone). */
  readonly treeKilled: boolean;
  /** True when Node's direct child `close` event has also fired. */
  readonly exited: boolean;
  /** True ONLY when `taskkill` / OS tree kill itself failed with an unexpected error (never for delayed close). */
  readonly unexpectedError: boolean;
}

/**
 * Terminates a proxy CLI child process AND its entire descendant process tree (P1-19 + P1-R1-04 + P1-R3-04).
 *
 * Returns separate `treeKilled`, `exited`, and `unexpectedError` flags so a delayed Node `close`
 * event after a successful `taskkill` NEVER poisons `hadPreviousTreeKillFailure`!
 */
export async function terminateProxyProcessTree(opts: {
  proc: ChildProcess | null;
  pid?: number;
  treeKillConfirmed?: boolean;
  hadPreviousTreeKillFailure?: boolean;
  isExited: () => boolean;
  closedPromise: Promise<void>;
  graceMs?: number;
  forceMs?: number;
}): Promise<ProcessTreeTerminateResult> {
  const { proc, isExited, closedPromise, graceMs = 1500, forceMs = 1500 } = opts;
  const pid = opts.pid ?? proc?.pid;

  const waitClosed = (ms: number): Promise<boolean> => {
    if (isExited()) return Promise.resolve(true);
    return Promise.race([
      closedPromise.then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(isExited()), ms);
        timer.unref?.();
      }),
    ]);
  };

  if (process.platform === "win32") {
    // P1-R3-04: If tree kill was already confirmed on an earlier attempt, only wait for Node's close event!
    if (opts.treeKillConfirmed) {
      const closed = await waitClosed(forceMs);
      return { treeKilled: true, exited: closed, unexpectedError: false };
    }

    let taskkillUnexpectedFailure = false;
    let pidWasAlreadyMissing = false;
    if (pid && pid > 0) {
      try {
        await terminateWindowsTree(pid, 4000);
      } catch (err: unknown) {
        if (isWindowsProcessMissingError(err)) {
          pidWasAlreadyMissing = true;
        } else {
          taskkillUnexpectedFailure = true;
          console.warn(
            `[processTree] taskkill /PID ${pid} /T /F failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    if (proc && !isExited()) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      await waitClosed(forceMs);
    }
    const exitedNow = isExited();
    if (taskkillUnexpectedFailure) {
      return { treeKilled: false, exited: exitedNow, unexpectedError: true };
    }
    // If an earlier real taskkill error happened and the wrapper PID later vanished, we cannot prove
    // orphaned descendants exited — keep treeKilled=false without raising a new unexpectedError.
    if (opts.hadPreviousTreeKillFailure && pidWasAlreadyMissing) {
      return { treeKilled: false, exited: exitedNow, unexpectedError: false };
    }
    return { treeKilled: true, exited: exitedNow, unexpectedError: false };
  }

  // POSIX: track both the direct process close AND the entire detached process group (-pid)!
  const groupAlive = (): boolean => (pid && pid > 0 ? isPosixGroupAlive(pid) : false);
  const fullyDead = (): boolean => isExited() && !groupAlive();

  if (fullyDead()) {
    return { treeKilled: true, exited: true, unexpectedError: false };
  }

  const signalGroup = (sig: NodeJS.Signals) => {
    let sentGroup = false;
    if (pid && pid > 0) {
      try {
        process.kill(-pid, sig);
        sentGroup = true;
      } catch {
        // group may have exited; fall back to direct kill if proc still open
      }
    }
    if (!sentGroup && proc && !isExited()) {
      try {
        proc.kill(sig);
      } catch {
        // ignore
      }
    }
  };

  const waitFullyDead = async (maxMs: number): Promise<boolean> => {
    const deadline = Date.now() + maxMs;
    while (!fullyDead() && Date.now() < deadline) {
      const slice = Math.min(80, Math.max(10, deadline - Date.now()));
      if (!isExited()) {
        await waitClosed(slice);
      } else {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, slice);
          t.unref?.();
        });
      }
    }
    return fullyDead();
  };

  if (proc && !isExited()) {
    try {
      proc.stdin?.end();
    } catch {
      // ignore
    }
  }
  signalGroup("SIGTERM");
  const gracefullyDead = await waitFullyDead(graceMs);
  if (!gracefullyDead) {
    signalGroup("SIGKILL");
    await waitFullyDead(forceMs);
  }
  const treeKilled = !groupAlive();
  const exitedNow = isExited();
  return { treeKilled, exited: exitedNow, unexpectedError: false };
}
