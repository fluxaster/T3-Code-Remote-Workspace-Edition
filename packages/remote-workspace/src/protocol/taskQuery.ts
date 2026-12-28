import { integer } from "../outputBudget.ts";

/** The read-only MCP alias travels over the existing task-control RPC. */
export const TASK_QUERY_ACTIONS = ["list", "status", "output", "tail"] as const;
export const MAX_TASK_WAIT_MS = 30_000;

export interface WorkspaceTaskQueryArgs {
  action: (typeof TASK_QUERY_ACTIONS)[number];
  taskId?: string;
  /** Absolute cursor in the original byte stream, including any rotated prefix. */
  offsetBytes?: number;
  maxBytes?: number;
  waitMs?: number;
}

export function taskQueryWaitMs(action: unknown, value: unknown): number {
  if (action !== "status" && action !== "output" && action !== "tail") return 0;
  return Math.min(MAX_TASK_WAIT_MS, integer(value));
}
