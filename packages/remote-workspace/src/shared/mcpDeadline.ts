export const MCP_INTERACTION_TIMEOUT_MS = 180_000;

/** One execution budget per HTTP exchange. Human interaction has its own
 * bounded clock. Resuming never replenishes time already spent executing. */
export class McpDeadline {
  private readonly controller = new AbortController();
  private readonly onInteraction: ((waiting: boolean) => void) | undefined;
  private timer: NodeJS.Timeout | undefined;
  private remaining: number;
  private started = performance.now();
  private waiting = 0;

  constructor(timeoutMs: number, onInteraction?: (waiting: boolean) => void) {
    this.onInteraction = onInteraction;
    this.remaining = timeoutMs;
    this.arm(timeoutMs);
  }

  get signal() {
    return this.controller.signal;
  }

  private arm(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.controller.abort(
        new Error(this.waiting ? "ELICITATION_EXPIRED" : "MCP_REQUEST_TIMEOUT"),
      );
    }, ms);
    this.timer.unref();
  }

  /** Multiple questions in one POST share the same pause interval. */
  pause(): () => void {
    if (!this.timer) return () => {};
    if (++this.waiting === 1) {
      this.remaining -= performance.now() - this.started;
      this.arm(MCP_INTERACTION_TIMEOUT_MS);
      this.onInteraction?.(true);
    }
    let active = true;
    return () => {
      if (!active || !this.timer) return;
      active = false;
      if (--this.waiting) return;
      this.started = performance.now();
      this.arm(Math.max(1, Math.ceil(this.remaining)));
      this.onInteraction?.(false);
    };
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
