export type McpTaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface McpTaskErrorPayload {
  code: number;
  message: string;
  data?: unknown;
}

export interface McpToolCallResult {
  content: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface LeaseMcpTaskSummaryLike {
  readonly taskId: string;
  readonly opId: string;
  readonly leaseId: string;
  readonly nativeThreadId?: string;
  readonly commandSummary: string;
  readonly maxOutputBytes: number;
  readonly createdAtMs: number;
  readonly ttlMs: number;
  readonly status: McpTaskStatus;
  readonly statusMessage?: string;
  readonly lastUpdatedAtMs: number;
  readonly finishedAtMs?: number;
  readonly logicalCancelled: boolean;
  readonly processStopConfirmed?: boolean;
}

export interface LeaseMcpTaskRecordLike extends LeaseMcpTaskSummaryLike {
  readonly result: McpToolCallResult | null;
  readonly errorPayload: McpTaskErrorPayload | null;
}
