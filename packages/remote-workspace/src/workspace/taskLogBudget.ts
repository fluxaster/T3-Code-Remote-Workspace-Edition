import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isPidAliveLocal } from "./taskProcess.ts";

export const MANIFEST_NAME = /^(task_[a-f0-9]{12})\.meta\.json$/;
export const LOG_NAME = /^(task_[a-f0-9]{12})\.(?:head\.log|tail\.[01]\.log(?:\.slot)?)$/;
const OWNER = /^([1-9]\d*)-[a-f0-9]{24}$/;

function removeEmpty(directory: string): void {
  try {
    fs.rmdirSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A racing owner either retired its own token or populated a new lock.
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
}

/** Only remove the dead process's exact token. Removing an empty parent
 * cannot invalidate a lock whose new owner has published its own token. */
function recoverAbandonedLock(lock: string): void {
  const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error("Unexpected task log budget lock type");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(lock, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const owner = OWNER.exec(entry.name);
    if (!entry.isDirectory() || !owner) throw new Error("Invalid task log budget lock owner");
    if (isPidAliveLocal(Number(owner[1]))) return;
    removeEmpty(path.join(lock, entry.name));
  }
  removeEmpty(lock);
}

function acquire(lock: string, token: string): boolean {
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    recoverAbandonedLock(lock);
    return false;
  }
  try {
    fs.mkdirSync(token, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  // The empty parent may have been collected and recreated between mkdirs.
  // No entrant can proceed while another owner's token is present.
  let acquired = false;
  try {
    const owners = fs.readdirSync(lock);
    acquired = owners.length === 1 && owners[0] === path.basename(token);
    return acquired;
  } finally {
    if (!acquired) {
      removeEmpty(token);
      removeEmpty(lock);
    }
  }
}

/** A synchronous chunk write has no await boundary. Coordinate processes
 * and worker threads for just the size check, reclamation and actual writes. */
export function withLogBudget<T>(directory: string, action: () => T): T {
  const lock = path.join(directory, ".task-log-budget.lock");
  const token = path.join(lock, process.pid + "-" + crypto.randomBytes(12).toString("hex"));
  const deadline = performance.now() + 1000;
  let wait: Int32Array | undefined;
  let delay = 1;
  while (!acquire(lock, token)) {
    if (performance.now() >= deadline) {
      throw Object.assign(new Error("Task log budget lock busy"), { code: "EBUSY" });
    }
    wait ??= new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(wait, 0, 0, delay);
    delay = Math.min(delay * 2, 16);
  }
  try {
    return action();
  } finally {
    removeEmpty(token);
    removeEmpty(lock);
  }
}

/** Checkpoint bytes may lag the writer by a full second, or a crash may
 * precede publication. Count actual log payloads, including unindexed slots.
 * Manifests and generation headers are metadata, outside the payload cap. */
export function measureLogDirectory(directory: string, closed?: ReadonlyMap<string, number>) {
  let bytes = 0;
  const byTask = new Map<string, number>();
  const manifests = new Set<string>();
  for (const name of fs.readdirSync(directory)) {
    const owner = MANIFEST_NAME.exec(name)?.[1];
    if (owner) manifests.add(owner);
    const id = LOG_NAME.exec(name)?.[1];
    if (!id || !name.endsWith(".log")) continue;
    const retained = closed?.get(id);
    if (retained !== undefined) {
      if (!byTask.has(id)) {
        byTask.set(id, retained);
        bytes += retained;
      }
      continue;
    }
    const stat = fs.lstatSync(path.join(directory, name), { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    bytes += stat.size;
    byTask.set(id, (byTask.get(id) ?? 0) + stat.size);
  }
  return { bytes, byTask, manifests };
}
