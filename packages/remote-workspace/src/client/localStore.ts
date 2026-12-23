import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentEngineKind, HostEventMessage, RuntimeMode } from "../protocol/types.ts";

export interface LocalThreadRecord {
  threadId: string;
  title: string;
  primaryDir: string;
  engine: AgentEngineKind;
  runtimeMode: RuntimeMode;
  createdAt: string;
  updatedAt: string;
  eventCount: number;
}

/**
 * Device-local thread & event store (kept ONLY on Computer A or B, never on Server S).
 * Uses collision-free SHA-256 filenames, tracks updatedAt/eventCount, and tolerates
 * truncated trailing JSONL lines after unexpected power loss.
 */
export class LocalThreadStore {
  private readonly baseDir: string;
  private readonly indexPath: string;
  private readonly eventsDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
    this.indexPath = path.join(this.baseDir, "threads.json");
    this.eventsDir = path.join(this.baseDir, "events");
    fs.mkdirSync(this.eventsDir, { recursive: true });
  }

  private eventFileFor(threadId: string): string {
    const hash = crypto.createHash("sha256").update(threadId, "utf8").digest("hex").slice(0, 24);
    return path.join(this.eventsDir, `${hash}.jsonl`);
  }

  listThreads(): LocalThreadRecord[] {
    if (!fs.existsSync(this.indexPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, "utf8")) as {
        threads?: LocalThreadRecord[];
      };
      return (parsed.threads ?? []).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    } catch {
      return [];
    }
  }

  upsertThread(rec: LocalThreadRecord): void {
    const all = this.listThreads().filter((t) => t.threadId !== rec.threadId);
    all.unshift(rec);
    const tmp = `${this.indexPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ threads: all }, null, 2), "utf8");
    fs.renameSync(tmp, this.indexPath);
  }

  appendEvent(
    threadId: string,
    entry: { kind: string; payload: unknown; timestampMs?: number },
  ): void {
    const file = this.eventFileFor(threadId);
    const ts = entry.timestampMs ?? Date.now();
    const line = JSON.stringify({ ts, kind: entry.kind, payload: entry.payload });
    fs.appendFileSync(file, line + "\n", "utf8");

    // Keep thread metadata fresh for meaningful non-delta events
    const isDelta =
      entry.kind === "host.event" &&
      (entry.payload as HostEventMessage)?.event?.kind === "message.delta";
    if (!isDelta) {
      const existing = this.listThreads().find((t) => t.threadId === threadId);
      if (existing) {
        this.upsertThread({
          ...existing,
          updatedAt: new Date(ts).toISOString(),
          eventCount: existing.eventCount + 1,
        });
      }
    }
  }

  appendHostEvent(msg: HostEventMessage & { clientDisplayPath?: string }): void {
    this.appendEvent(msg.threadId, {
      kind: "host.event",
      timestampMs: msg.timestampMs,
      payload: msg,
    });
  }

  readEvents(threadId: string): Array<{ ts: number; kind: string; payload: unknown }> {
    const file = this.eventFileFor(threadId);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
    const out: Array<{ ts: number; kind: string; payload: unknown }> = [];
    for (const line of lines) {
      try {
        out.push(JSON.parse(line) as { ts: number; kind: string; payload: unknown });
      } catch {
        // Tolerate corrupted/truncated trailing line after crash
      }
    }
    return out;
  }
}
