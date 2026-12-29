import { WebSocket } from "ws";
import { MAX_WIRE_FRAME_BYTES, SequenceReplayBuffer } from "../protocol/codec.ts";
import type { ActiveLease, ClientConnection, ProxyReplayFrame } from "./serverTypes.ts";
import type {
  WireMessage,
  AgyProxyTerminatedMessage,
  ClaudeProxyTerminatedMessage,
  CodexRpcTerminatedMessage,
} from "../protocol/types.ts";

type Payload<T> = T extends ProxyReplayFrame
  ? Omit<T, "seq" | "leaseId" | "leaseGeneration">
  : never;
export interface DeliveryHost {
  readonly leasesById: Map<string, ActiveLease>;
  getBoundConnection(lease: ActiveLease): ClientConnection | null;
  send(conn: ClientConnection, msg: WireMessage): boolean;
  retainProxyExit(
    lease: ActiveLease,
    frame: CodexRpcTerminatedMessage | ClaudeProxyTerminatedMessage | AgyProxyTerminatedMessage,
  ): void;
  observeCodexNotification(
    lease: ActiveLease,
    method: string,
    params: unknown,
    opts?: { suppressContextUpdate?: boolean },
  ): void;
  observeClaudeStdoutLine(lease: ActiveLease, line: string): void;
  observeAgyStdoutLine(lease: ActiveLease, line: string): string | null;
}

/** Use one sequence space from process creation through the terminal ACK.
 * Opening is private until policy is rechecked and the open ACK is sent. */
export class HostProxyDelivery {
  private readonly host: DeliveryHost;
  private readonly leaseId: string;
  private readonly destroy: (lease: ActiveLease, flushStatus?: "interrupted" | "error") => void;
  readonly buffer = new SequenceReplayBuffer<ProxyReplayFrame>(2000, MAX_WIRE_FRAME_BYTES);
  private activated = false;
  private ended = false;
  private readonly openingMeter = new Map<number, string[]>();
  private meterBytes = 0;

  constructor(
    host: DeliveryHost,
    leaseId: string,
    destroy: (lease: ActiveLease, flushStatus?: "interrupted" | "error") => void,
  ) {
    this.host = host;
    this.leaseId = leaseId;
    this.destroy = destroy;
  }

  checkOpening(): void {
    if (this.buffer.sinceWithMeta(0).gapDetected) {
      throw new Error(
        "PROXY_OPEN_BUFFER_EXCEEDED: upstream exceeded the output buffer before registration",
      );
    }
  }

  activate(lease: ActiveLease): void {
    if (this.activated || lease.destroyed || this.host.leasesById.get(this.leaseId) !== lease)
      return;
    this.activated = true;
    const replayMeter = (after: number) => {
      for (const line of this.openingMeter.get(after) ?? []) this.meterClaude(line);
    };
    replayMeter(0);
    for (const frame of this.buffer.since(0)) {
      if (lease.destroyed) break;
      this.deliver(lease, frame);
      replayMeter(frame.seq);
    }
    this.openingMeter.clear();
  }

  /** Internal observations cannot allocate a client sequence number or create a replay gap. */
  meterClaude(line: string): void {
    if (!this.activated) {
      if (this.ended) return;
      this.meterBytes += Buffer.byteLength(line) + 1;
      if (this.meterBytes > MAX_WIRE_FRAME_BYTES) throw new Error("PROXY_OPEN_BUFFER_EXCEEDED");
      const seq = this.buffer.currentSeq;
      const lines = this.openingMeter.get(seq) ?? [];
      lines.push(line);
      this.openingMeter.set(seq, lines);
      return;
    }
    const lease = this.host.leasesById.get(this.leaseId);
    if (!lease || lease.destroyed) return;
    lease.lastActivityMs = Date.now();
    this.host.observeClaudeStdoutLine(lease, line);
  }

  emit(payload: Payload<ProxyReplayFrame>): void {
    if (this.ended) return;
    const lease = this.host.leasesById.get(this.leaseId);
    if (this.activated && (!lease || lease.destroyed)) return;
    let normalizedPayload = payload;
    let agyObserved = false;
    if (lease && payload.type === "agy.stdio.out" && payload.stream === "stdout") {
      const translated = this.host.observeAgyStdoutLine(lease, payload.line);
      if (translated === null) return;
      agyObserved = true;
      if (translated !== payload.line) {
        normalizedPayload = { ...payload, line: translated };
      }
    }
    const frame: ProxyReplayFrame = {
      ...normalizedPayload,
      seq: this.buffer.allocateSeq(),
      leaseId: this.leaseId,
      leaseGeneration: lease?.leaseGeneration ?? 1,
    };
    if ("reason" in frame) this.ended = true;
    this.buffer.push(frame);
    if (lease && this.activated) this.deliver(lease, frame, agyObserved);
  }

  private deliver(lease: ActiveLease, frame: ProxyReplayFrame, agyObserved = false): void {
    lease.lastActivityMs = Date.now();
    if (frame.type === "codex.rpc.notify") {
      this.host.observeCodexNotification(lease, frame.method, frame.params);
    } else if (frame.type === "claude.stdio.out" && frame.stream === "stdout") {
      this.host.observeClaudeStdoutLine(lease, frame.line);
    } else if (frame.type === "agy.stdio.out" && frame.stream === "stdout" && !agyObserved) {
      const translated = this.host.observeAgyStdoutLine(lease, frame.line);
      if (translated === null) return;
      if (translated !== frame.line) frame = { ...frame, line: translated };
    }
    const conn = this.host.getBoundConnection(lease);
    const sent = conn && this.host.send(conn, frame);
    if ("reason" in frame) {
      this.host.retainProxyExit(lease, frame);
      const flushStatus: "interrupted" | "error" = frame.code !== 0 ? "error" : "interrupted";
      if (lease.activeTurn) lease.activeTurn.endReason = "process_exit";
      if (lease.agyActiveTurnsBySession) {
        for (const agyTurn of lease.agyActiveTurnsBySession.values()) {
          if (!agyTurn.flushed) agyTurn.endReason ??= "process_exit";
        }
      }
      this.destroy(lease, flushStatus);
    } else if (conn && !sent && conn.socket.readyState === WebSocket.OPEN && !this.ended) {
      const type =
        lease.engine === "codex"
          ? "codex.rpc.terminated"
          : lease.engine === "claude"
            ? "claude.proxy.terminated"
            : "agy.proxy.terminated";
      this.emit({ type, code: -1, reason: "Upstream proxy frame exceeded the wire limit" });
    }
  }
}
