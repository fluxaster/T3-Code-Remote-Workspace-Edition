import type { ClaudeCheckpoint } from "./claudeUsageTracking.ts";
import type { CodexCumulativeSnapshot } from "./turnTypes.ts";
import type { UsageRecord } from "./usageTypes.ts";

// Retain the idempotency key even when detail recording is disabled or a
// daily log has aged out. The three fields are committed with the counters.
export type BillingReceipt = [keyId: string, day: string, recordId: string | null];

export interface QuotaLedgerFile {
  version: 1;
  commitSeq: number;
  receiptPages?: number;
  settledTurns?: Record<string, BillingReceipt>;
  claudeBaselines?: ClaudeCheckpoint[];
  codexBaselines?: CodexCheckpoints;
  codexBaselineReview?: CodexBaselineReview;
  day: string;
  month: string;
  globalDayTokens: number;
  globalDayRequests: number;
  globalMonthTokens: number;
  globalMonthRequests: number;
  byKeyDay: Record<string, number>;
  byKeyMonth: Record<string, number>;
  /** P2-02: Per-key request counters maintained atomically in ledger so restart never truncates client telemetry */
  byKeyDayRequests?: Record<string, number>;
  byKeyMonthRequests?: Record<string, number>;
  byKeyTotal: Record<string, { totalTokens: number; totalRequests: number }>;
}

export type CodexCheckpoints = Record<string, CodexCumulativeSnapshot>;
export const CODEX_BASELINE_LIMIT = 4096;

export const codexBaselineKey = (account: string, thread: string) => `codex:${account}:${thread}`;
export interface CodexBaselineReview {
  affected: string[] | "unknown";
  acknowledged?: true;
  staged?: StagedCodexUsage[];
}

export interface CodexParentContext {
  keyId: string;
  deviceId: string;
  workspaceKey: string;
  startedAt: string;
  details?: Pick<
    UsageRecord,
    "keyName" | "clientId" | "deviceName" | "clientIp" | "threadId" | "leaseId"
  > & {
    accountId: string;
  };
}

export interface StagedCodexUsage {
  key: string;
  /** Host billable turn ID, independent of the provider's child turn ID. */
  parent: string;
  recovery?: CodexParentContext;
  nativeId?: string;
  model?: string;
  total?: CodexCumulativeSnapshot;
  last?: CodexCumulativeSnapshot;
  receipt?: { recordId: string | null; keyId: string; day: string };
}

function validParentContext(context: CodexParentContext): boolean {
  if (
    !context ||
    ![context.keyId, context.deviceId, context.workspaceKey].every(
      (value) => typeof value === "string" && value.length > 0,
    )
  )
    return false;
  const { startedAt, details } = context;
  if (
    typeof startedAt !== "string" ||
    !Number.isFinite(Date.parse(startedAt)) ||
    new Date(startedAt).toISOString() !== startedAt
  )
    return false;
  return (
    details === undefined ||
    (!!details &&
      [
        details.keyName,
        details.clientId,
        details.deviceName,
        details.clientIp,
        details.accountId,
        details.threadId,
        details.leaseId,
      ].every((value) => typeof value === "string"))
  );
}

export function parseStagedUsage(row: StagedCodexUsage): StagedCodexUsage {
  const receipt = row.receipt;
  if (
    typeof row.key !== "string" ||
    !row.key.startsWith("codex:") ||
    typeof row.parent !== "string" ||
    !row.parent ||
    (!row.total && !row.last) ||
    (row.recovery !== undefined && !validParentContext(row.recovery)) ||
    (row.model !== undefined && typeof row.model !== "string") ||
    (row.nativeId !== undefined && typeof row.nativeId !== "string") ||
    (row.total !== undefined && !codexCheckpoint(row.key, row.total)) ||
    (row.last !== undefined && !codexCheckpoint(row.key, row.last)) ||
    (receipt !== undefined &&
      (!receipt ||
        typeof receipt.keyId !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(receipt.day) ||
        (receipt.recordId !== null && typeof receipt.recordId !== "string")))
  ) {
    throw new Error("Invalid staged Codex usage");
  }
  return row;
}

function parseReview(value: unknown): CodexBaselineReview {
  const review = value as Partial<CodexBaselineReview> | null;
  const affected = review?.affected;
  if (
    (affected !== "unknown" &&
      (!Array.isArray(affected) ||
        !affected.length ||
        !affected.every((key) => typeof key === "string" && key.startsWith("codex:")))) ||
    (review?.acknowledged !== undefined && review.acknowledged !== true)
  ) {
    throw new Error("Invalid Codex baseline review");
  }
  if (review?.staged !== undefined && (!Array.isArray(review.staged) || review.acknowledged)) {
    throw new Error("Invalid staged Codex review");
  }
  return {
    affected,
    ...(review?.acknowledged ? { acknowledged: true } : {}),
    ...(review?.staged ? { staged: review.staged.map(parseStagedUsage) } : {}),
  };
}

export function codexCheckpoint(key: string, value: unknown): CodexCumulativeSnapshot | undefined {
  if (!key.startsWith("codex:") || !value || typeof value !== "object" || Array.isArray(value))
    return;
  const { input, output, cached, total } = value as CodexCumulativeSnapshot;
  if (![input, output, cached, total].every((count) => Number.isSafeInteger(count) && count >= 0))
    return;
  return { input, output, cached, total };
}

export function parseCodexCheckpoints(raw: unknown): CodexCheckpoints {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid Codex checkpoints");
  const result: CodexCheckpoints = {};
  for (const [key, value] of Object.entries(raw)) {
    const checkpoint = codexCheckpoint(key, value);
    if (!checkpoint) throw new Error("Invalid Codex checkpoint");
    result[key] = checkpoint;
  }
  return result;
}

export function parseBillingReceipts(value: unknown): Record<string, BillingReceipt> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid billing receipts");
  for (const [id, receipt] of Object.entries(value)) {
    if (
      !id ||
      !Array.isArray(receipt) ||
      receipt.length !== 3 ||
      typeof receipt[0] !== "string" ||
      typeof receipt[1] !== "string" ||
      !/^\d{4}-\d\d-\d\d$/.test(receipt[1]) ||
      (receipt[2] !== null && typeof receipt[2] !== "string")
    ) {
      throw new Error("Invalid billing receipt");
    }
  }
  return value as Record<string, BillingReceipt>;
}

export function parseQuotaLedger(raw: unknown): QuotaLedgerFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Quota ledger must be a JSON object");
  }
  const p = raw as Record<string, unknown>;
  if (
    p.version !== 1 ||
    typeof p.day !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(p.day) ||
    typeof p.month !== "string" ||
    !/^\d{4}-\d{2}$/.test(p.month) ||
    typeof p.globalDayTokens !== "number" ||
    !Number.isFinite(p.globalDayTokens) ||
    p.globalDayTokens < 0 ||
    typeof p.globalMonthTokens !== "number" ||
    !Number.isFinite(p.globalMonthTokens) ||
    p.globalMonthTokens < 0 ||
    !p.byKeyDay ||
    typeof p.byKeyDay !== "object" ||
    Array.isArray(p.byKeyDay) ||
    !p.byKeyMonth ||
    typeof p.byKeyMonth !== "object" ||
    Array.isArray(p.byKeyMonth) ||
    !p.byKeyTotal ||
    typeof p.byKeyTotal !== "object" ||
    Array.isArray(p.byKeyTotal)
  ) {
    throw new Error("Quota ledger schema validation failed");
  }
  const byKeyDay: Record<string, number> = {};
  for (const [k, v] of Object.entries(p.byKeyDay as Record<string, unknown>)) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      throw new Error(`Invalid byKeyDay entry for ${k}`);
    }
    byKeyDay[k] = Math.floor(v);
  }
  const byKeyMonth: Record<string, number> = {};
  for (const [k, v] of Object.entries(p.byKeyMonth as Record<string, unknown>)) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      throw new Error(`Invalid byKeyMonth entry for ${k}`);
    }
    byKeyMonth[k] = Math.floor(v);
  }
  let byKeyDayRequests: Record<string, number> | undefined;
  if (p.byKeyDayRequests !== undefined) {
    if (
      !p.byKeyDayRequests ||
      typeof p.byKeyDayRequests !== "object" ||
      Array.isArray(p.byKeyDayRequests)
    ) {
      throw new Error("Invalid byKeyDayRequests map in quota ledger");
    }
    byKeyDayRequests = {};
    for (const [k, v] of Object.entries(p.byKeyDayRequests as Record<string, unknown>)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        throw new Error(`Invalid byKeyDayRequests entry for ${k}`);
      }
      byKeyDayRequests[k] = Math.floor(v);
    }
  }
  let byKeyMonthRequests: Record<string, number> | undefined;
  if (p.byKeyMonthRequests !== undefined) {
    if (
      !p.byKeyMonthRequests ||
      typeof p.byKeyMonthRequests !== "object" ||
      Array.isArray(p.byKeyMonthRequests)
    ) {
      throw new Error("Invalid byKeyMonthRequests map in quota ledger");
    }
    byKeyMonthRequests = {};
    for (const [k, v] of Object.entries(p.byKeyMonthRequests as Record<string, unknown>)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        throw new Error(`Invalid byKeyMonthRequests entry for ${k}`);
      }
      byKeyMonthRequests[k] = Math.floor(v);
    }
  }
  const byKeyTotal: Record<string, { totalTokens: number; totalRequests: number }> = {};
  for (const [k, v] of Object.entries(p.byKeyTotal as Record<string, unknown>)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      throw new Error(`Invalid byKeyTotal entry for ${k}`);
    }
    const obj = v as Record<string, unknown>;
    if (
      typeof obj.totalTokens !== "number" ||
      !Number.isFinite(obj.totalTokens) ||
      obj.totalTokens < 0 ||
      typeof obj.totalRequests !== "number" ||
      !Number.isFinite(obj.totalRequests) ||
      obj.totalRequests < 0
    ) {
      throw new Error(`Invalid byKeyTotal counters for ${k}`);
    }
    byKeyTotal[k] = {
      totalTokens: Math.floor(obj.totalTokens),
      totalRequests: Math.floor(obj.totalRequests),
    };
  }
  const commitSeq =
    p.commitSeq === undefined
      ? 0
      : typeof p.commitSeq === "number" && Number.isFinite(p.commitSeq) && p.commitSeq >= 0
        ? Math.floor(p.commitSeq)
        : -1;
  if (commitSeq < 0) {
    throw new Error("Invalid commitSeq in quota ledger");
  }
  if (
    p.receiptPages !== undefined &&
    (typeof p.receiptPages !== "number" ||
      !Number.isSafeInteger(p.receiptPages) ||
      p.receiptPages < 0)
  )
    throw new Error("Invalid billing page count");
  return {
    version: 1,
    commitSeq,
    ...(p.receiptPages !== undefined ? { receiptPages: p.receiptPages } : {}),
    ...(p.settledTurns !== undefined ? { settledTurns: parseBillingReceipts(p.settledTurns) } : {}),
    ...(p.codexBaselines !== undefined
      ? { codexBaselines: parseCodexCheckpoints(p.codexBaselines) }
      : {}),
    ...(p.codexBaselineReview !== undefined
      ? { codexBaselineReview: parseReview(p.codexBaselineReview) }
      : {}),
    ...(Array.isArray(p.claudeBaselines) ? { claudeBaselines: p.claudeBaselines } : {}),
    day: p.day,
    month: p.month,
    globalDayTokens: Math.floor(p.globalDayTokens),
    globalDayRequests: Math.max(0, Math.floor(Number(p.globalDayRequests ?? 0) || 0)),
    globalMonthTokens: Math.floor(p.globalMonthTokens),
    globalMonthRequests: Math.max(0, Math.floor(Number(p.globalMonthRequests ?? 0) || 0)),
    byKeyDay,
    byKeyMonth,
    ...(byKeyDayRequests !== undefined ? { byKeyDayRequests } : {}),
    ...(byKeyMonthRequests !== undefined ? { byKeyMonthRequests } : {}),
    byKeyTotal,
  };
}

export function makeEmptyLedger(): QuotaLedgerFile {
  const day = new Date().toISOString().slice(0, 10);
  return {
    version: 1,
    commitSeq: 0,
    day,
    month: day.slice(0, 7),
    globalDayTokens: 0,
    globalDayRequests: 0,
    globalMonthTokens: 0,
    globalMonthRequests: 0,
    byKeyDay: {},
    byKeyMonth: {},
    byKeyDayRequests: {},
    byKeyMonthRequests: {},
    byKeyTotal: {},
  };
}

export function cloneLedger(src: QuotaLedgerFile): QuotaLedgerFile {
  return {
    ...src,
    byKeyDay: { ...src.byKeyDay },
    byKeyMonth: { ...src.byKeyMonth },
    byKeyDayRequests: { ...(src.byKeyDayRequests ?? {}) },
    byKeyMonthRequests: { ...(src.byKeyMonthRequests ?? {}) },
    byKeyTotal: { ...src.byKeyTotal },
  };
}

export function rolloverLedgerIfNeeded(ledger: QuotaLedgerFile): boolean {
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  let changed = false;
  if (ledger.month !== month) {
    ledger.month = month;
    ledger.globalMonthTokens = 0;
    ledger.globalMonthRequests = 0;
    ledger.byKeyMonth = {};
    ledger.byKeyMonthRequests = {};
    changed = true;
  }
  if (ledger.day !== today) {
    ledger.day = today;
    ledger.globalDayTokens = 0;
    ledger.globalDayRequests = 0;
    ledger.byKeyDay = {};
    ledger.byKeyDayRequests = {};
    changed = true;
  }
  return changed;
}
