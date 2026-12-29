import type { ClaudeFailureDiagnostics } from "../protocol/types.ts";
import { redactSecrets } from "./accountAuthSync.ts";

export class ClaudeDiagnostics {
  private readonly paths: readonly string[];
  stage: ClaudeFailureDiagnostics["stage"] = "process_creation";
  private tail = "";
  private result: Omit<ClaudeFailureDiagnostics, "stage"> = {};
  resultFailed = false;

  constructor(paths: readonly string[]) {
    this.paths = paths;
  }

  clean(value: string): string {
    let safe = redactSecrets(value);
    for (const dir of this.paths) {
      if (dir) safe = safe.split(dir).join("/remote-sandbox");
    }
    return safe.replace(
      /(?:[A-Za-z]:[\\/]|\/(?:tmp|opt|root|home|Users)\/)[^\s"']+/g,
      "<host-path>",
    );
  }

  /** Keep a bounded overlap so credentials split at a chunk boundary are masked before truncation. */
  stderr(chunk: string): void {
    this.tail = (this.tail + chunk).slice(-8192);
  }

  observe(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const frame = value as Record<string, unknown>;
    if (frame.type === "system" && frame.subtype === "init" && this.stage !== "runtime") {
      this.stage = "first_response";
    } else if (frame.type === "assistant" || frame.type === "stream_event") {
      this.stage = "runtime";
    } else if (frame.type === "result") {
      this.resultFailed =
        frame.is_error === true ||
        Boolean(frame.startup_failure_reason) ||
        String(frame.subtype).startsWith("error_");
      this.result = {};
      if (!this.resultFailed) this.stage = "runtime";
      for (const key of ["startup_failure_reason", "terminal_reason"] as const) {
        if (typeof frame[key] === "string") this.result[key] = this.clean(frame[key]).slice(0, 256);
      }
      if (Array.isArray(frame.errors)) {
        this.result.errors = frame.errors
          .filter((e): e is string => typeof e === "string")
          .slice(-4)
          .map((error) => this.clean(error).slice(0, 384));
      }
      if (typeof frame.api_error_status === "number")
        this.result.api_error_status = frame.api_error_status;
    }
  }

  snapshot(): ClaudeFailureDiagnostics {
    const stderrTail = this.clean(this.tail).trim().slice(-2000);
    return { stage: this.stage, ...this.result, ...(stderrTail ? { stderrTail } : {}) };
  }

  failure(cause: unknown): Error {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    error.message = this.describe(error.message);
    return Object.assign(error, { diagnostics: this.snapshot() });
  }

  describe(message: string): string {
    const info = this.snapshot();
    return [
      this.clean(message),
      "stage=" + info.stage,
      info.startup_failure_reason,
      info.terminal_reason,
      info.errors?.join(", "),
      info.stderrTail?.slice(-300),
    ]
      .filter(Boolean)
      .join(" | ");
  }
}
