import type { Writable } from "node:stream";
import { MAX_WIRE_FRAME_BYTES } from "../protocol/codec.ts";

type Denial = { allowed: false; code: "STDIN_CLOSED" | "STDIN_QUEUE_FULL"; message: string };

/** A false return from write means that line was accepted. Only later lines are queued. */
export class ChildStdin {
  private readonly target: () => Writable | null | undefined;
  private readonly maxBytes: number;
  private readonly maxLines: number;
  private readonly pending: Array<{ payload: string; bytes: number }> = [];
  private queuedBytes = 0;
  private blocked?: Writable;
  private ending = false;
  private timer?: NodeJS.Timeout;

  constructor(
    target: () => Writable | null | undefined,
    maxBytes = MAX_WIRE_FRAME_BYTES,
    maxLines = 128,
  ) {
    this.target = target;
    this.maxBytes = maxBytes;
    this.maxLines = maxLines;
  }

  admission(line: string): Denial | undefined {
    const stream = this.target();
    if (this.ending || !stream || stream.destroyed || stream.writableEnded) {
      return { allowed: false, code: "STDIN_CLOSED", message: "The child input stream is closed." };
    }
    const bytes = Buffer.byteLength(line) + (line.endsWith("\n") ? 0 : 1);
    if (bytes + this.queuedBytes > this.maxBytes || this.pending.length >= this.maxLines) {
      return {
        allowed: false,
        code: "STDIN_QUEUE_FULL",
        message: "Child input queue is full. Retry after the current input drains.",
      };
    }
  }

  write(payload: string): void {
    const stream = this.target();
    const denied = this.admission(payload);
    if (!stream || denied) {
      // Control replies cannot be dropped. Use the normal pipe-failure path if they cannot queue.
      if (stream && denied && !stream.destroyed)
        stream.destroy(new Error(`${denied.code}: ${denied.message}`));
      return;
    }
    if (this.blocked) {
      const bytes = Buffer.byteLength(payload);
      this.pending.push({ payload, bytes });
      this.queuedBytes += bytes;
    } else this.send(stream, payload);
  }

  end(): void {
    if (this.ending) return;
    this.ending = true;
    if (!this.blocked) this.target()?.end();
  }

  private send(stream: Writable, payload: string): void {
    try {
      if (stream.write(payload, "utf8") !== false || stream.destroyed) return;
    } catch (error) {
      stream.destroy(error as Error);
      return;
    }
    this.blocked = stream;
    stream.once("drain", this.drain);
    stream.once("error", this.close);
    stream.once("close", this.close);
    this.timer = setTimeout(() => stream.destroy(new Error("STDIN_DRAIN_TIMEOUT")), 60_000);
    this.timer.unref();
  }

  private release(): void {
    clearTimeout(this.timer);
    delete this.timer;
    this.blocked?.off("drain", this.drain);
    this.blocked?.off("error", this.close);
    this.blocked?.off("close", this.close);
    delete this.blocked;
  }

  private readonly drain = () => {
    const stream = this.blocked;
    this.release();
    if (!stream || stream !== this.target() || stream.destroyed || stream.writableEnded)
      return this.close();
    while (this.pending.length && !this.blocked && !stream.destroyed) {
      const next = this.pending.shift()!;
      this.queuedBytes -= next.bytes;
      this.send(stream, next.payload);
    }
    if (!this.blocked && this.ending && !stream.destroyed) stream.end();
  };

  readonly close = () => {
    this.release();
    this.ending = true;
    this.pending.length = 0;
    this.queuedBytes = 0;
  };
}
