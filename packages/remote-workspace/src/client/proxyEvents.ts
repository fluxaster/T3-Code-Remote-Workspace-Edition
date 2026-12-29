import { MAX_WIRE_FRAME_BYTES } from "../protocol/codec.ts";
import type { ClaudeFailureDiagnostics } from "../protocol/types.ts";

export interface ProxyExit {
  code: number | null;
  reason: string;
  diagnostics?: ClaudeFailureDiagnostics;
}

interface Events {
  stdout: [line: string];
  stderr: [line: string];
  notification: [method: string, params: unknown];
  serverRequest: [request: { serverRequestId: string; method: string; params: unknown }];
  terminated: [info: ProxyExit];
}
type Channel = keyof Events;
type Listener<K extends Channel> = (...args: Events[K]) => void;
interface Buffered {
  channel: Channel;
  deliver: () => void;
  bytes: number;
  seq: number;
  serverRequestId?: string;
}

/** A handle can be fully terminated before the awaiting caller gets to subscribe. */
export class ProxyEvents {
  private readonly listeners: { [K in Channel]: Set<Listener<K>> } = {
    stdout: new Set(),
    stderr: new Set(),
    notification: new Set(),
    serverRequest: new Set(),
    terminated: new Set(),
  };
  private pending: Buffered[] = [];
  private bytes = 0;
  private scheduled = false;
  private exit?: ProxyExit;
  private readonly reportGap: (seq: number) => void;

  constructor(reportGap: (seq: number) => void) {
    this.reportGap = reportGap;
  }

  on<K extends Channel>(channel: K, listener: Listener<K>): () => void {
    if (
      this.exit &&
      channel !== "terminated" &&
      !this.pending.some((entry) => entry.channel === channel)
    ) {
      return () => {};
    }
    const listeners = this.listeners[channel];
    listeners.add(listener);
    if (this.pending.length || (this.exit && channel === "terminated")) {
      // Collect synchronous subscriptions across channels and deliver in wire order.
      if (!this.scheduled) {
        this.scheduled = true;
        queueMicrotask(() => this.drain());
      }
    }
    return () => listeners.delete(listener);
  }

  emit<K extends Exclude<Channel, "terminated">>(
    channel: K,
    seq: number,
    ...args: Events[K]
  ): void {
    if (this.exit) return;
    if (!this.scheduled && this.listeners[channel].size) {
      this.dispatch(channel, args);
      return;
    }
    const bytes = Buffer.byteLength(JSON.stringify(args));
    this.pending.push({
      channel,
      bytes,
      seq,
      deliver: () => this.dispatch(channel, args),
      ...(channel === "serverRequest"
        ? { serverRequestId: (args as Events["serverRequest"])[0].serverRequestId }
        : {}),
    });
    this.bytes += bytes;
    let dropped: number | undefined;
    while (this.pending.length > 2000 || this.bytes > MAX_WIRE_FRAME_BYTES) {
      const item = this.pending.shift()!;
      this.bytes -= item.bytes;
      dropped = item.seq;
    }
    if (dropped !== undefined) this.reportGap(dropped + 1);
  }

  withdrawServerRequest(id: string): void {
    const index = this.pending.findIndex((item) => item.serverRequestId === id);
    if (index >= 0) this.bytes -= this.pending.splice(index, 1)[0]!.bytes;
  }

  terminate(info: ProxyExit): void {
    if (this.exit) return;
    this.exit = info;
    if (!this.scheduled) this.drain();
  }

  private drain(): void {
    this.scheduled = false;
    const items = this.pending;
    this.pending = [];
    for (const item of items) {
      if (this.listeners[item.channel].size) {
        this.bytes -= item.bytes;
        item.deliver();
      } else {
        this.pending.push(item);
      }
    }
    if (this.exit) {
      for (const key of ["stdout", "stderr", "notification", "serverRequest"] as const) {
        this.listeners[key].clear();
      }
      this.dispatch("terminated", [this.exit]);
    }
  }

  private dispatch<K extends Channel>(channel: K, args: Events[K]): void {
    const listeners = [...this.listeners[channel]];
    // A handler may register a late subscriber while observing the exit.
    if (channel === "terminated") this.listeners.terminated.clear();
    for (const listener of listeners) {
      try {
        listener(...args);
      } catch (error) {
        process.emitWarning(error instanceof Error ? error : String(error), "ProxyListenerError");
      }
    }
  }
}
