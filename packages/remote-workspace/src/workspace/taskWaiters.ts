import { watch } from "node:fs";
import type { ManagedTaskRecord } from "./taskStatus.ts";

type Listener = (error?: Error) => void;

interface Subscriptions {
  listeners: Set<Listener>;
  stopWatching?: () => void;
}

/** A task can live for days. Never attach an uncancellable .then() to its exit promise. */
export class TaskWaiters {
  private readonly byTask = new Map<ManagedTaskRecord, Subscriptions>();

  get size(): number {
    let count = 0;
    for (const group of this.byTask.values()) count += group.listeners.size;
    return count;
  }

  notify(task: ManagedTaskRecord): void {
    this.byTask.get(task)?.listeners.forEach((listener) => listener());
  }

  private subscribe(
    task: ManagedTaskRecord,
    directory: string,
    refresh: () => void,
  ): Subscriptions {
    const existing = this.byTask.get(task);
    if (existing) return existing;
    const group: Subscriptions = { listeners: new Set() };
    // A restored task has no child streams here. Watch the directory so atomic
    // manifest replacement and both rotating log slots remain observable.
    if (!task.child) {
      const fail = (error: Error) => group.listeners.forEach((listener) => listener(error));
      const changed = (_event: string, filename: string | null) => {
        if (this.byTask.get(task) !== group) return;
        if (
          filename &&
          filename !== task.taskId + ".meta.json" &&
          !(filename.startsWith(task.taskId + ".") && filename.endsWith(".log"))
        )
          return;
        try {
          refresh();
          this.notify(task);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      };
      const watcher = watch(directory, changed);
      watcher.on("error", fail);
      group.stopWatching = () => {
        watcher.off("change", changed);
        watcher.off("error", fail);
        watcher.close();
      };
    }
    this.byTask.set(task, group);
    return group;
  }

  wait(
    task: ManagedTaskRecord,
    options: {
      directory: string;
      refresh: () => void;
      ready: () => boolean;
      waitMs: number;
      signal: AbortSignal | undefined;
    },
  ): Promise<void> {
    const { directory, refresh, ready, waitMs, signal } = options;
    if (signal?.aborted || ready()) return Promise.resolve();
    const group = this.subscribe(task, directory, refresh);
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        if (!group.listeners.delete(onChange)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", endWait);
        if (!group.listeners.size) {
          this.byTask.delete(task);
          group.stopWatching?.();
        }
        if (error !== undefined) reject(error);
        else resolve();
      };
      const endWait = () => finish();
      const onChange: Listener = (error) => {
        try {
          if (error || ready()) finish(error);
        } catch (cause) {
          finish(cause);
        }
      };
      const timer = setTimeout(endWait, waitMs);
      group.listeners.add(onChange);
      signal?.addEventListener("abort", endWait, { once: true });
      // A remote writer may have exited between the initial snapshot and watch().
      if (group.stopWatching) {
        try {
          refresh();
          onChange();
        } catch (error) {
          finish(error);
        }
      }
    });
  }
}
