import type { AgentEngineKind, TurnUsageMetadata } from "../protocol/types.ts";
import type { PricingSource, ModelUsageBreakdownItem } from "./pricing.ts";

export interface UsageTimeRangeQuery {
  range?: string;
  days?: number;
  from?: number;
  to?: number;
  tzOffsetMin?: number;
}

export interface GlobalQuotaConfig {
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  /** 0 = use host CLI startup default; 1..64 = live runtime cap across all devices */
  maxTotalConcurrentSessions: number;
  /** 0 = use host CLI startup default; 1..32 = live runtime cap per client device */
  maxSessionsPerDevice: number;
  /** Max cloud backup snapshots retained per API key (1..30) */
  maxSnapshotsPerKey: number;
  /** Idle session auto-reap threshold in minutes (5..240) */
  idleSessionTimeoutMinutes: number;
}

export interface UsageRecord extends TurnUsageMetadata {
  rateVersion?: string;
  pricingSource?: PricingSource;
  id: string;
  ts: string;
  day: string;
  month: string;
  keyId: string;
  keyName: string;
  clientId: string;
  deviceName: string;
  clientIp: string;
  engine: AgentEngineKind;
  accountId?: string;
  model: string;
  threadId: string;
  leaseId: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Prompt cache creation/write tokens (e.g. Claude cache_creation_input_tokens, billed at 1.25x/2.0x input) */
  cacheWriteTokens?: number;
  /** Optional subset of cacheWriteTokens created under 1-hour ephemeral TTL (billed at 2.0x input on Claude) */
  cacheWrite1hTokens?: number;
  /** P1-12: Optional per-model usage breakdown when a single turn invokes multiple models */
  modelUsageBreakdown?: ModelUsageBreakdownItem[];
  totalTokens: number;
  /** True last-API-call context window occupancy (separate from cumulative multi-step inputTokens). */
  contextTokens?: number;
  durationMs: number;
  /** Per-turn remote workspace RPC breakdown (merged wall-clock, client local exec, and network transport overhead) */
  toolRpcCount?: number;
  toolRpcWallMs?: number;
  toolRpcSumMs?: number;
  toolClientExecMs?: number;
  toolTransportMs?: number;
  toolPayloadBytes?: number;
  status: "ok" | "error" | "interrupted";
}

export interface RpcLatencyRecord {
  id: string;
  ts: string;
  day: string;
  keyId: string;
  keyName: string;
  clientId: string;
  deviceName: string;
  engine: AgentEngineKind;
  threadId: string;
  leaseId: string;
  tool: string;
  ok: boolean;
  errorCode?: string;
  rpcTotalMs: number;
  clientExecMs: number | null;
  transportMs: number | null;
  reqBytes: number;
  resBytes: number;
}

export interface SessionTranscriptEntry {
  usageRef?: Pick<UsageRecord, "id" | "day">;
  timingQuality?: NonNullable<TurnUsageMetadata["timingQuality"]>;
  effectiveTokensPerSec?: number | null;
  id: string;
  ts: string;
  keyId: string;
  keyName: string;
  clientId: string;
  deviceName: string;
  clientIp: string;
  engine: AgentEngineKind;
  accountId?: string;
  model: string;
  threadId: string;
  leaseId: string;
  promptPreview: string;
  responsePreview: string;
  toolsUsed: string[];
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Prompt cache creation/write tokens (e.g. Claude cache_creation_input_tokens, billed at 1.25x/2.0x input) */
  cacheWriteTokens?: number;
  /** Optional subset of cacheWriteTokens created under 1-hour ephemeral TTL (billed at 2.0x input on Claude) */
  cacheWrite1hTokens?: number;
  /** P1-12: Optional per-model usage breakdown when a single turn invokes multiple models */
  modelUsageBreakdown?: ModelUsageBreakdownItem[];
  totalTokens: number;
  contextTokens?: number;
  durationMs: number;
  toolRpcCount?: number;
  toolRpcWallMs?: number;
  toolClientExecMs?: number;
  toolTransportMs?: number;
  status: "ok" | "error" | "interrupted";
  transcriptRecorded: boolean;
  truncated?: boolean;
}
