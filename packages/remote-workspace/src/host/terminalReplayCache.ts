import { SequenceReplayBuffer } from "../protocol/codec.ts";
import type {
  EventAckMessage,
  HostEventMessage,
  LeaseResumeCursor,
  LeaseResumeOutcome,
} from "../protocol/types.ts";
import type { ActiveLease, ClientConnection, ProxyReplayFrame } from "./serverTypes.ts";

type Termination = Extract<ProxyReplayFrame, { reason: string }>;
type Owner = Pick<ActiveLease, "deviceId" | "threadId" | "workspaceId" | "accountId" | "engine">;
interface Entry extends Owner {
  frame: Termination;
  buffer: SequenceReplayBuffer<ProxyReplayFrame>;
  expires: number;
  generation: number;
  connectionId: string | null;
}

const TTL_MS = 5 * 60_000;
const OUTPUT_BUDGET = 64 * 1024 * 1024;
const MAX_OUTPUT_LEASES = 200;
const MAX_RECEIPTS = 4096;

/** Own only the wire buffer, never the child, lease, callbacks, or workspace. */
export class TerminalReplayCache {
  private readonly entries = new Map<string, Entry>();

  /** Reserve room before creating a new process. Never evict an unacknowledged exit. */
  canAdmit(liveAndOpening: number): boolean {
    if (this.entries.size + liveAndOpening < MAX_RECEIPTS) return true;
    this.prune(Date.now());
    return this.entries.size + liveAndOpening < MAX_RECEIPTS;
  }

  prune(now: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.expires <= now) this.entries.delete(id);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  retain(lease: ActiveLease, frame: Termination): void {
    const now = Date.now();
    this.prune(now);
    const { deviceId, threadId, workspaceId, accountId, engine } = lease;
    const buffer = lease.proxyReplayBuffer ?? new SequenceReplayBuffer<ProxyReplayFrame>();
    if (!buffer.since(frame.seq - 1).some((item) => item.seq === frame.seq)) buffer.push(frame);
    this.entries.set(lease.leaseId, {
      deviceId,
      threadId,
      workspaceId,
      accountId,
      engine,
      frame,
      buffer,
      generation: frame.leaseGeneration,
      connectionId: lease.boundConnectionId,
      expires: now + TTL_MS,
    });

    // Under pressure drop old output with a visible gap. Keep the small exit receipt until ACK or expiry.
    let bytes = 0;
    let count = 0;
    for (const entry of Array.from(this.entries.values()).reverse()) {
      if (entry.buffer.earliestAvailableSeq >= entry.frame.seq) continue;
      if (bytes + entry.buffer.bufferedBytes > OUTPUT_BUDGET || count >= MAX_OUTPUT_LEASES) {
        entry.buffer.evictBefore(entry.frame.seq);
      } else {
        bytes += entry.buffer.bufferedBytes;
        count++;
      }
    }
  }

  resume(
    cursor: LeaseResumeCursor,
    conn: Pick<ClientConnection, "deviceId" | "connectionId">,
    authorized: (entry: Owner) => boolean,
    replay: Array<ProxyReplayFrame | HostEventMessage>,
  ): LeaseResumeOutcome | undefined {
    const entry = this.entries.get(cursor.leaseId);
    if (!entry) return;
    if (entry.expires <= Date.now()) {
      this.entries.delete(cursor.leaseId);
      return;
    }
    if (
      entry.deviceId !== conn.deviceId ||
      entry.threadId !== cursor.threadId ||
      entry.workspaceId !== cursor.workspaceId ||
      !authorized(entry)
    )
      return;
    const { frame, buffer } = entry;
    if (cursor.lastAckSeq >= frame.seq) {
      if (cursor.leaseGeneration === entry.generation && cursor.lastAckSeq === frame.seq) {
        this.entries.delete(cursor.leaseId);
      }
      return;
    }
    const pending = buffer.sinceWithMeta(cursor.lastAckSeq);
    entry.connectionId = conn.connectionId;
    entry.generation++;
    const start = replay.length;
    for (const item of pending.items) {
      // An exited process can no longer answer approval requests.
      if (item.type !== "codex.rpc.server_request" && item.seq < frame.seq) {
        replay.push({ ...item, leaseGeneration: entry.generation });
      }
    }
    replay.push({ ...frame, leaseGeneration: entry.generation });
    return {
      threadId: entry.threadId,
      leaseId: frame.leaseId,
      status: "terminated",
      leaseGeneration: entry.generation,
      replayedCount: replay.length - start,
      exitCode: frame.code,
      reason: frame.reason,
      ...(pending.gapDetected
        ? { gapDetected: true, droppedBeforeSeq: pending.droppedBeforeSeq }
        : {}),
    };
  }

  acknowledge(
    conn: Pick<ClientConnection, "deviceId" | "connectionId">,
    ack: EventAckMessage,
  ): void {
    const entry = this.entries.get(ack.leaseId);
    if (
      !entry ||
      entry.connectionId !== conn.connectionId ||
      entry.deviceId !== conn.deviceId ||
      entry.generation !== ack.leaseGeneration ||
      ack.seq > entry.frame.seq
    )
      return;
    if (ack.seq === entry.frame.seq) this.entries.delete(ack.leaseId);
    else entry.buffer.ackUpTo(ack.seq);
  }
}
