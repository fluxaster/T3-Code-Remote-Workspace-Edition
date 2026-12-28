import type { ModelUsageBreakdownItem } from "./pricing.ts";
import type { TurnUsageMetadata } from "../protocol/types.ts";

export interface RunnerUsage extends TurnUsageMetadata {
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens?: number;
  cacheWrite1hTokens?: number;
  modelUsageBreakdown?: readonly ModelUsageBreakdownItem[];
}

export interface AgentRunner {
  readonly engine: "codex" | "claude";
  readonly providerThreadId: string;
  startTurn(input: {
    turnId: string;
    text: string;
    model?: string;
    reasoningEffort?: string;
  }): Promise<void>;
  steerTurn(input: { turnId: string; text: string }): Promise<void>;
  interruptTurn(input: { turnId?: string; subagentThreadId?: string }): Promise<void>;
  respondApproval(input: {
    approvalId: string;
    decision: "accept" | "acceptForSession" | "decline" | "cancel";
  }): Promise<void>;
  getCurrentTurnUsage?(): RunnerUsage | undefined;
  isExited?(): boolean;
  waitForExit?(): Promise<void>;
  close(): Promise<void>;
}
