import { randomUUID } from "node:crypto";

type UpstreamId = string | number;
type Disposition = "accepted" | "expired" | "cancelled";
type Entry = {
  upstreamId: UpstreamId;
  externalId: string;
  threadId?: string;
  timer: NodeJS.Timeout;
  answering: boolean;
};

/** One instance per app-server. JSON-RPC string IDs and numeric IDs are distinct. */
export class CodexServerRequests {
  private readonly timeoutMs: number;
  private readonly resolved: (params: Record<string, unknown>) => void;
  private readonly failUpstream: (id: UpstreamId, code: number, message: string) => void;
  private readonly pending = new Map<string, Entry>();
  // Several answered generations can still be waiting for a native
  // withdrawal while the same ID is in use on a different thread.
  private readonly byUpstream = new Map<UpstreamId, Map<string, string | undefined>>();
  // The native resolved event can follow our answer. Keep its mapping with the replay receipt.
  private readonly receipts = new Map<string, { upstreamId: UpstreamId; status: Disposition }>();

  constructor(
    timeoutMs: number,
    resolved: (params: Record<string, unknown>) => void,
    failUpstream: (id: UpstreamId, code: number, message: string) => void,
  ) {
    this.timeoutMs = timeoutMs;
    this.resolved = resolved;
    this.failUpstream = failUpstream;
  }

  get size() {
    return this.pending.size;
  }
  has(id: string) {
    return this.pending.has(id);
  }

  open(upstreamId: UpstreamId, method: string, params: unknown): string | undefined {
    const generations = this.byUpstream.get(upstreamId) ?? new Map<string, string | undefined>();
    for (const id of generations.keys()) if (this.pending.has(id)) return;
    const externalId = `sr_${randomUUID()}`;
    const threadId = (params as { threadId?: unknown } | null)?.threadId;
    const timer = setTimeout(() => {
      const entry = this.finish(externalId, "expired");
      if (!entry) return;
      this.withdraw(entry, "expired");
      this.failUpstream(
        upstreamId,
        -32001,
        `Client did not answer server request "${method}" within ${this.timeoutMs}ms`,
      );
    }, this.timeoutMs);
    timer.unref();
    this.pending.set(externalId, {
      externalId,
      upstreamId,
      timer,
      answering: false,
      ...(typeof threadId === "string" ? { threadId } : {}),
    });
    generations.set(externalId, typeof threadId === "string" ? threadId : undefined);
    this.byUpstream.set(upstreamId, generations);
    return externalId;
  }

  private forget(upstreamId: UpstreamId, externalId: string): void {
    const generations = this.byUpstream.get(upstreamId);
    if (generations?.delete(externalId) && !generations.size) this.byUpstream.delete(upstreamId);
  }

  private finish(id: string, status: Disposition): Entry | undefined {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    this.receipts.set(id, { upstreamId: entry.upstreamId, status });
    if (status !== "accepted") this.forget(entry.upstreamId, id);
    if (this.receipts.size > 256) {
      const [oldId, old] = this.receipts.entries().next().value!;
      this.receipts.delete(oldId);
      this.forget(old.upstreamId, oldId);
    }
    return entry;
  }

  answer(serverRequestId: string, send: (upstreamId: UpstreamId) => void) {
    const entry = this.pending.get(serverRequestId);
    if (entry) {
      if (entry.answering) return;
      entry.answering = true;
      try {
        send(entry.upstreamId);
        this.finish(serverRequestId, "accepted");
      } finally {
        entry.answering = false;
      }
    }
    const receipt = this.receipts.get(serverRequestId);
    if (receipt)
      return { serverRequestId, status: receipt.status, accepted: receipt.status === "accepted" };
  }

  /** Only mapped requests can withdraw an approval. Never expose unrelated native IDs. */
  resolve(params: unknown): void {
    if (!params || typeof params !== "object") return;
    const event = params as Record<string, unknown>;
    const id = event.requestId ?? event.id;
    if (typeof id !== "string" && typeof id !== "number") return;
    const generations = this.byUpstream.get(id);
    if (!generations) return;
    const thread = typeof event.threadId === "string" ? event.threadId : undefined;
    const mappings = [...generations];
    const match =
      thread === undefined
        ? mappings[0]
        : (mappings.find(([, owner]) => owner === thread) ??
          mappings.find(([, owner]) => owner === undefined));
    if (!match) return;
    const [externalId, owner] = match;
    this.forget(id, externalId);
    this.finish(externalId, "cancelled");
    this.resolved({
      ...event,
      ...(owner !== undefined ? { threadId: owner } : {}),
      requestId: externalId,
      ...("id" in event ? { id: externalId } : {}),
    });
  }

  undelivered(id: string): boolean {
    return !!this.finish(id, "cancelled");
  }

  cancelAll(reason?: string): number {
    const entries = [...this.pending.values()];
    for (const entry of entries) {
      if (!this.finish(entry.externalId, "cancelled")) continue;
      this.withdraw(entry, "cancelled");
      if (reason !== undefined) this.failUpstream(entry.upstreamId, -32000, reason);
    }
    return entries.length;
  }

  private withdraw(entry: Entry, status: "expired" | "cancelled"): void {
    this.resolved({
      requestId: entry.externalId,
      status,
      ...(entry.threadId !== undefined ? { threadId: entry.threadId } : {}),
    });
  }
}
