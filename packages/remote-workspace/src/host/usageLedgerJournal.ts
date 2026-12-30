import { randomBytes } from "node:crypto";
import { priceUsageRecord, RATE_VERSION, resolveModelRateTier } from "./pricing.ts";
import { validStep, type ModelStep } from "./turnPerformance.ts";
import {
  codexBreakdown,
  deductUsage,
  subtractSnapshot,
  type CodexCallUsage,
} from "./codexCallUsage.ts";
import {
  parseCodexCheckpoints,
  parseStagedUsage,
  type CodexParentContext,
  type StagedCodexUsage,
} from "./quotaLedgerFormat.ts";
import type { UsageRecord } from "./usageTypes.ts";
import type { ClaudeCheckpoint } from "./claudeUsageTracking.ts";
import {
  CODEX_BASELINE_LIMIT,
  type BillingReceipt,
  type CodexCheckpoints,
  type QuotaLedgerFile,
} from "./quotaLedgerFormat.ts";

export type { QuotaLedgerFile };

interface UsageChange {
  day: string;
  deltaInputTokens: number;
  deltaOutputTokens: number;
  deltaCachedTokens: number;
  deltaTotalTokens: number;
  contextTokens?: number;
  pricingCall?: CodexCallUsage;
  replacesModel?: string;
  overlapModel?: string;
  stepSample?: ModelStep;
}

export interface PendingUsageAmendment extends UsageChange {
  amendmentId: string;
  amendmentForId: string;
}

export interface PendingLedgerDelta {
  id: string;
  turnId?: string;
  targetCommitSeq: number;
  stagedChild?: StagedCodexUsage;
  acknowledgeReview?: true;
  claudeCheckpoint?: ClaudeCheckpoint;
  claudeBaselineMove?: { from: string; to: string };
  codexCheckpoints?: CodexCheckpoints;
  keyId: string;
  day: string;
  month: string;
  totalTokens: number;
  requests: number;
  /** P1-R2-04: Optional UsageRecord snapshot persisted with pending delta so detail logs/analytics/exports reconcile idempotently */
  usageRecord?: UsageRecord;
  /** P1-R4-01: Optional signed detail amendment persisted when JSONL append fails so recovery retries idempotently by amendmentId */
  usageAmendment?: PendingUsageAmendment;
}

export function recoveredDetails(d: PendingLedgerDelta) {
  const usageRecord =
    d.usageRecord &&
    typeof d.usageRecord === "object" &&
    typeof d.usageRecord.id === "string" &&
    typeof d.usageRecord.day === "string" &&
    typeof d.usageRecord.ts === "string"
      ? d.usageRecord
      : undefined;
  const usageAmendment =
    d.usageAmendment &&
    typeof d.usageAmendment === "object" &&
    typeof d.usageAmendment.amendmentId === "string" &&
    typeof d.usageAmendment.amendmentForId === "string" &&
    typeof d.usageAmendment.day === "string"
      ? d.usageAmendment
      : undefined;
  return { usageRecord, usageAmendment };
}

export interface UsageAmendment extends UsageChange {
  recordId: string | null;
  codexCheckpoints?: CodexCheckpoints;
  keyId: string;
}

export type JournalIntent = Omit<PendingLedgerDelta, "targetCommitSeq">;

export type BillableUsage = Omit<UsageRecord, "id" | "ts" | "day" | "month" | "totalTokens"> & {
  totalTokens?: number;
  billableTurnId?: string;
  claudeCheckpoint?: ClaudeCheckpoint;
  codexCheckpoints?: CodexCheckpoints;
};

export function prepareUsage(input: BillableUsage, recordDetails: boolean): JournalIntent {
  const now = new Date();
  const ts = now.toISOString();
  const day = ts.slice(0, 10);
  const month = ts.slice(0, 7);
  const inputTokens = Math.max(0, Math.floor(input.inputTokens || 0));
  const outputTokens = Math.max(0, Math.floor(input.outputTokens || 0));
  const cachedTokens = Math.max(0, Math.floor(input.cachedTokens || 0));
  const cacheWriteTokens = Math.max(0, Math.floor(input.cacheWriteTokens || 0));
  const cacheWrite1hTokens = Math.min(
    cacheWriteTokens,
    Math.max(0, Math.floor(input.cacheWrite1hTokens || 0)),
  );
  const totalTokens = Math.max(0, Math.floor(input.totalTokens ?? inputTokens + outputTokens));

  // P1-R2-04: Construct UsageRecord BEFORE ledger write so failed commits preserve stable ID & full metrics in pending!
  const rec: UsageRecord | null = recordDetails
    ? {
        id: `usg_${randomBytes(8).toString("hex")}`,
        rateVersion: RATE_VERSION,
        pricingSource: priceUsageRecord(input).pricingSource,
        endReason: input.endReason ?? (input.status === "ok" ? "completed" : "unknown"),
        timingQuality: input.timingQuality ?? (input.durationMs > 0 ? "legacy" : "unavailable"),
        ...(input.stepSamples?.length ? { stepSamples: input.stepSamples } : {}),
        ...(input.mainUsage ? { mainUsage: input.mainUsage } : {}),
        ...(input.usageScope ? { usageScope: input.usageScope } : {}),
        ...(input.unfinishedRpcCount !== undefined
          ? { unfinishedRpcCount: input.unfinishedRpcCount }
          : {}),
        ts,
        day,
        month,
        keyId: input.keyId,
        keyName: input.keyName,
        clientId: input.clientId,
        deviceName: input.deviceName,
        clientIp: input.clientIp,
        engine: input.engine,
        ...(input.accountId ? { accountId: input.accountId } : {}),
        model: input.model || "unknown",
        threadId: input.threadId,
        leaseId: input.leaseId,
        inputTokens,
        outputTokens,
        cachedTokens,
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        ...(cacheWrite1hTokens > 0 ? { cacheWrite1hTokens } : {}),
        ...(Array.isArray(input.modelUsageBreakdown) && input.modelUsageBreakdown.length > 0
          ? { modelUsageBreakdown: input.modelUsageBreakdown }
          : {}),
        totalTokens,
        ...(input.contextTokens !== undefined &&
        Number.isFinite(input.contextTokens) &&
        input.contextTokens > 0
          ? { contextTokens: Math.floor(input.contextTokens) }
          : {}),
        durationMs: Math.max(0, Math.floor(input.durationMs || 0)),
        ...(input.toolRpcWallMs !== undefined && Number.isFinite(input.toolRpcWallMs)
          ? { toolRpcWallMs: Math.max(0, Math.floor(input.toolRpcWallMs)) }
          : {}),
        ...(input.toolRpcCount !== undefined && input.toolRpcCount >= 0
          ? {
              toolRpcCount: Math.floor(input.toolRpcCount),
              toolRpcSumMs: Math.max(0, Math.floor(input.toolRpcSumMs || 0)),
              toolClientExecMs: Math.max(0, Math.floor(input.toolClientExecMs || 0)),
              toolTransportMs: Math.max(0, Math.floor(input.toolTransportMs || 0)),
              toolPayloadBytes: Math.max(0, Math.floor(input.toolPayloadBytes || 0)),
            }
          : {}),
        status: input.status,
      }
    : null;

  return {
    id: input.billableTurnId || `pd_${randomBytes(8).toString("hex")}`,
    ...(input.billableTurnId ? { turnId: input.billableTurnId } : {}),
    ...(input.claudeCheckpoint ? { claudeCheckpoint: input.claudeCheckpoint } : {}),
    ...(input.codexCheckpoints
      ? { codexCheckpoints: structuredClone(input.codexCheckpoints) }
      : {}),
    keyId: input.keyId,
    day,
    month,
    totalTokens,
    requests: 1,
    ...(rec ? { usageRecord: structuredClone(rec) } : {}),
  };
}

/** A timed-out turn may have a measured lower bound but no terminal status.
 * Its evidence stays with the reservation until the operator acknowledges it. */
export function parseReviewUsage(
  entry: JournalIntent,
  turnId: string,
  keyId?: string,
): JournalIntent {
  const { id, day, month, totalTokens, usageRecord, codexCheckpoints } = entry;
  if (
    !keyId ||
    entry.keyId !== keyId ||
    id !== turnId ||
    entry.turnId !== turnId ||
    entry.requests !== 1 ||
    !Number.isSafeInteger(totalTokens) ||
    totalTokens <= 0 ||
    !/^\d{4}-\d\d-\d\d$/.test(day) ||
    month !== day.slice(0, 7) ||
    (usageRecord !== undefined &&
      (!usageRecord ||
        usageRecord.engine !== "codex" ||
        usageRecord.keyId !== keyId ||
        usageRecord.day !== day ||
        typeof usageRecord.id !== "string" ||
        usageRecord.totalTokens !== totalTokens))
  ) {
    throw new Error("Invalid unconfirmed Codex usage");
  }
  return {
    id,
    turnId,
    keyId,
    day,
    month,
    totalTokens,
    requests: 1,
    ...(usageRecord ? { usageRecord } : {}),
    ...(codexCheckpoints ? { codexCheckpoints: parseCodexCheckpoints(codexCheckpoints) } : {}),
  };
}

function billingReceipt(entry: PendingLedgerDelta): BillingReceipt {
  return [entry.keyId, entry.day, entry.usageRecord?.id ?? null];
}

export function findSettlement(
  ledger: QuotaLedgerFile,
  pending: readonly PendingLedgerDelta[],
  turnId: string,
  keyId: string,
  archived?: Pick<ReadonlyMap<string, BillingReceipt>, "get">,
) {
  const committed =
    ledger.settledTurns && Object.hasOwn(ledger.settledTurns, turnId)
      ? ledger.settledTurns[turnId]
      : archived?.get(turnId);
  const staged = committed ? undefined : pending.find((entry) => entry.turnId === turnId);
  const receipt = committed ?? (staged && billingReceipt(staged));
  if (!receipt) return;
  if (receipt[0] !== keyId) throw new Error("Billing settlement owner mismatch");
  return {
    day: receipt[1],
    recordId: receipt[2],
    needsCommit: !!staged && staged.targetCommitSeq > ledger.commitSeq,
  };
}

/** Prepare all IDs and every detail before publishing a single new commit sequence. */
export function prepareAmendments(
  inputs: readonly UsageAmendment[],
  recordDetails: boolean,
): JournalIntent[] {
  const intents: JournalIntent[] = [];
  const signed = (value: number) => {
    if (!Number.isFinite(value)) throw new Error("Invalid usage amendment");
    return Math.trunc(value);
  };
  for (const input of inputs) {
    const deltaInputTokens = signed(input.deltaInputTokens);
    const deltaOutputTokens = signed(input.deltaOutputTokens);
    const deltaCachedTokens = signed(input.deltaCachedTokens);
    const raw = signed(input.deltaTotalTokens);
    const sum = deltaInputTokens + deltaOutputTokens;
    const deltaTotalTokens = raw === 0 ? sum : raw > 0 ? Math.max(sum, raw) : Math.min(sum, raw);
    const detailChange = recordDetails && input.recordId && input.pricingCall;
    const changed =
      deltaTotalTokens ||
      deltaInputTokens ||
      deltaOutputTokens ||
      deltaCachedTokens ||
      detailChange;
    if (!changed && !input.codexCheckpoints) continue;
    const id = `amd_${randomBytes(8).toString("hex")}`;
    const { keyId, day, recordId } = input;
    const intent: JournalIntent = {
      id,
      keyId,
      day,
      month: day.slice(0, 7),
      totalTokens: deltaTotalTokens,
      requests: 0,
      ...(input.codexCheckpoints
        ? { codexCheckpoints: structuredClone(input.codexCheckpoints) }
        : {}),
    };
    if (changed && recordDetails && recordId) {
      intent.usageAmendment = {
        amendmentId: id,
        amendmentForId: recordId,
        day,
        deltaInputTokens,
        deltaOutputTokens,
        deltaCachedTokens,
        deltaTotalTokens,
        ...(input.stepSample && validStep(input.stepSample)
          ? { stepSample: { ...input.stepSample } }
          : {}),
        ...(input.pricingCall ? { pricingCall: { ...input.pricingCall } } : {}),
        ...(input.replacesModel ? { replacesModel: input.replacesModel } : {}),
        ...(input.overlapModel ? { overlapModel: input.overlapModel } : {}),
        ...(input.contextTokens && input.contextTokens > 0
          ? { contextTokens: input.contextTokens }
          : {}),
      };
    }
    intents.push(intent);
  }
  return intents;
}

export function reviewIntent(row?: StagedCodexUsage): JournalIntent {
  const day = new Date().toISOString().slice(0, 10);
  return {
    id: "review_" + randomBytes(8).toString("hex"),
    day,
    month: day.slice(0, 7),
    keyId: "",
    totalTokens: 0,
    requests: 0,
    ...(row ? { stagedChild: parseStagedUsage(row) } : { acknowledgeReview: true }),
  };
}

/** A staged sample may still be in the write-ahead journal at the crash boundary. */
export function stagedParents(ledger: QuotaLedgerFile, pending: readonly PendingLedgerDelta[]) {
  const parents = new Map<string, CodexParentContext>();
  const remember = ({ parent, recovery, receipt }: StagedCodexUsage) => {
    if (!receipt && recovery) parents.set(parent, recovery);
  };
  ledger.codexBaselineReview?.staged?.forEach(remember);
  for (const item of pending) {
    if (item.targetCommitSeq > ledger.commitSeq && item.stagedChild) remember(item.stagedChild);
    if (item.turnId) parents.delete(item.turnId);
  }
  return parents;
}

/** One interrupted request per parent. Deliberately omit turnId: the children
 * have evidence, but their journal entry must never settle the parent marker. */
function interruptedRequest(
  parent: string,
  context: CodexParentContext,
  details: boolean,
): JournalIntent {
  const { keyId, startedAt: ts } = context;
  const day = ts.slice(0, 10);
  const month = day.slice(0, 7);
  const id = `usg_children_${parent}`;
  const request: JournalIntent = { id, keyId, day, month, totalTokens: 0, requests: 1 };
  if (details && context.details) {
    request.usageRecord = {
      ...context.details,
      id,
      ts,
      day,
      month,
      keyId,
      engine: "codex",
      model: "unknown",
      status: "interrupted",
      timingQuality: "unavailable",
      durationMs: 0,
      usageScope: "observed",
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      rateVersion: RATE_VERSION,
    };
  }
  return request;
}

/** Replay each child on its own cumulative curve. The first total includes
 * pre-migration history, so only its last call is chargeable. */
export function replayCodexReview(
  ledger: QuotaLedgerFile,
  details: boolean,
  orphans: ReadonlyMap<string, { keyId?: string }>,
): JournalIntent[] {
  const rows = ledger.codexBaselineReview?.staged ?? [];
  const contexts = new Map<string, CodexParentContext>();
  for (const { parent, receipt, recovery } of rows) {
    if (receipt) continue;
    if (!recovery || orphans.get(parent)?.keyId !== recovery.keyId)
      throw new Error("Codex parent settlement pending");
    const prior = contexts.get(parent);
    if (
      prior &&
      (prior.deviceId !== recovery.deviceId ||
        prior.workspaceKey !== recovery.workspaceKey ||
        prior.startedAt !== recovery.startedAt)
    )
      throw new Error("Conflicting Codex parent identity");
    contexts.set(parent, recovery);
  }
  const requests = new Map<string, JournalIntent>();
  const changes: UsageAmendment[] = [];
  const high = new Map(Object.entries(ledger.codexBaselines ?? {}));
  // Relative frames depend on arrival order. Absolute-only streams can
  // arrive out of order, including a richer copy at the same coordinate.
  const relative = new Set(rows.filter((row) => !row.total).map((row) => row.key));
  const ordered = [...rows].sort((left, right) => {
    if (left.key !== right.key) return left.key < right.key ? -1 : 1;
    if (relative.has(left.key)) return 0;
    return left.total!.total - right.total!.total || Number(!!right.last) - Number(!!left.last);
  });
  const unanchored = new Map<string, StagedCodexUsage>();
  for (const row of ordered) {
    const { key, total, last } = row;
    const prior = high.get(key);
    const base = prior ?? (total && last ? subtractSnapshot(total, last) : total);
    let delta = total && base ? subtractSnapshot(total, base) : last!;
    const next =
      total ??
      (prior && {
        input: prior.input + delta.input,
        output: prior.output + delta.output,
        cached: prior.cached + delta.cached,
        total: prior.total + delta.total,
      });
    // A relative sample alone never establishes a historical boundary.
    // A matching first absolute snapshot can describe that very same call.
    if (!next) unanchored.set(key, row);
    else {
      const earlier = unanchored.get(key);
      if (
        earlier?.last &&
        earlier.parent === row.parent &&
        earlier.nativeId === row.nativeId &&
        earlier.last.input === delta.input &&
        earlier.last.output === delta.output &&
        earlier.last.cached === delta.cached &&
        earlier.last.total === delta.total
      ) {
        delta = subtractSnapshot(delta, earlier.last);
      }
      unanchored.delete(key);
      if (prior && next.total <= prior.total) continue;
      high.set(key, next);
    }
    let receipt = row.receipt;
    if (!receipt) {
      const context = contexts.get(row.parent)!;
      let request = requests.get(row.parent);
      if (!request && delta.total > 0) {
        request = interruptedRequest(row.parent, context, details);
        requests.set(row.parent, request);
      }
      receipt = {
        recordId: request?.usageRecord?.id ?? null,
        keyId: context.keyId,
        day: context.startedAt.slice(0, 10),
      };
    }
    changes.push({
      ...receipt,
      ...(next ? { codexCheckpoints: { [key]: next } } : {}),
      deltaInputTokens: delta.input,
      deltaOutputTokens: delta.output,
      deltaCachedTokens: delta.cached,
      deltaTotalTokens: delta.total,
      ...(delta.input || delta.output
        ? {
            pricingCall: {
              model: row.model || "unknown",
              inputTokens: delta.input,
              outputTokens: delta.output,
              cachedTokens: delta.cached,
              contextTokens: last?.input || delta.input,
            },
          }
        : {}),
    });
  }
  return [...requests.values(), ...prepareAmendments(changes, details), reviewIntent()];
}

function applyReviewEntry(ledger: QuotaLedgerFile, entry: PendingLedgerDelta): void {
  const review = ledger.codexBaselineReview;
  if (!review || review.acknowledged) return;
  if (entry.acknowledgeReview) {
    ledger.codexBaselineReview = { affected: review.affected, acknowledged: true };
  } else if (entry.stagedChild) {
    const staged = [...(review.staged ?? []), entry.stagedChild];
    ledger.codexBaselineReview = { ...review, staged };
  } else if (entry.turnId && review.staged) {
    const receipt = { recordId: entry.usageRecord?.id ?? null, day: entry.day, keyId: entry.keyId };
    const staged = review.staged.map((row) => {
      if (row.parent !== entry.turnId) return row;
      const { recovery, ...sample } = row;
      return { ...sample, receipt };
    });
    ledger.codexBaselineReview = { ...review, staged };
  }
}

export function stageBatch(
  pending: PendingLedgerDelta[],
  commitSeq: number,
  batch: readonly JournalIntent[],
): void {
  const targetCommitSeq =
    pending.reduce((high, item) => Math.max(high, item.targetCommitSeq), commitSeq) + 1;
  for (const item of batch) pending.push({ ...item, targetCommitSeq });
}

interface JournalStorage {
  archived?: Pick<ReadonlyMap<string, BillingReceipt>, "get">;
  writeAhead(): boolean;
  addUsage(ledger: QuotaLedgerFile, delta: PendingLedgerDelta): void;
  publish(ledger: QuotaLedgerFile, commitSeq: number): void;
  appendRecord(record: UsageRecord): boolean;
  appendAmendment(amendment: PendingUsageAmendment): boolean;
  clearInflight(turnIds: string[]): void;
}

/** Shared by live settlement, batch correction and restart. The caller owns the serial writer. */
export function commitUsageJournal(
  next: QuotaLedgerFile,
  pending: readonly PendingLedgerDelta[],
  storage: JournalStorage,
): PendingLedgerDelta[] {
  if (!storage.writeAhead()) throw new Error("QUOTA_LEDGER_ERROR: cannot persist usage journal");
  let target = next.commitSeq;
  const buckets = new Map<string, PendingLedgerDelta>();
  const settled = new Map<string, string>();
  const details: PendingLedgerDelta[] = [];
  let receipts: Record<string, BillingReceipt> | undefined;
  let checkpoints: Map<string, CodexCheckpoints[string]> | undefined;
  for (const entry of pending) {
    target = Math.max(target, entry.targetCommitSeq);
    if (entry.turnId) {
      const id = entry.turnId;
      const prior = findSettlement(next, [], id, entry.keyId, storage.archived);
      // A crash may leave duplicates from an older writer in the journal.
      // Retry only the original detail, never its charge or a second record.
      if (prior && prior.recordId !== (entry.usageRecord?.id ?? null)) continue;
      if (settled.has(id)) {
        if (settled.get(id) !== entry.keyId) throw new Error("Billing settlement owner mismatch");
        continue;
      }
      settled.set(id, entry.keyId);
      if (!prior) {
        receipts ??= Object.assign(Object.create(null), next.settledTurns) as Record<
          string,
          BillingReceipt
        >;
        receipts[id] = billingReceipt(entry);
      }
      if (prior) {
        details.push(entry);
        continue;
      }
    }
    details.push(entry);
    if (entry.targetCommitSeq <= next.commitSeq) continue;
    applyReviewEntry(next, entry);
    if (entry.codexCheckpoints) {
      checkpoints ??= new Map(Object.entries(next.codexBaselines ?? {}));
      for (const [key, snapshot] of Object.entries(entry.codexCheckpoints)) {
        // Late amendments may refer to A after B has already settled. Never
        // replace B's committed watermark with A's older endpoint.
        const previous = checkpoints.get(key);
        if (previous && previous.total > snapshot.total) continue;
        checkpoints.delete(key);
        checkpoints.set(key, snapshot);
      }
    }
    const key = JSON.stringify([entry.targetCommitSeq, entry.keyId, entry.day]);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.totalTokens += entry.totalTokens;
      bucket.requests += entry.requests;
    } else {
      buckets.set(key, { ...entry });
    }
    if (entry.claudeBaselineMove && next.claudeBaselines) {
      const { from, to } = entry.claudeBaselineMove;
      const previous = next.claudeBaselines.find((item) => item.key === from);
      if (previous && from !== to) {
        const rest = next.claudeBaselines.filter((item) => item.key !== from);
        if (!rest.some((item) => item.key === to)) rest.push({ ...previous, key: to });
        next.claudeBaselines = rest;
      }
    }
    if (entry.claudeCheckpoint) {
      const checkpoint = entry.claudeCheckpoint;
      const prior = next.claudeBaselines?.filter((item) => item.key !== checkpoint.key) ?? [];
      next.claudeBaselines = [...prior.slice(-255), checkpoint];
    }
  }
  // For a detail-only entry from a pre-receipt installation, persist its
  // identity at the existing sequence before the journal can be cleared.
  if (target > next.commitSeq || receipts) {
    if (receipts) next.settledTurns = receipts;
    if (checkpoints) {
      const committed = Object.fromEntries([...checkpoints].slice(-CODEX_BASELINE_LIMIT));
      next.codexBaselines = committed;
      const review = next.codexBaselineReview;
      if (review && review.affected !== "unknown") {
        const staged = new Set(review.staged?.filter((row) => row.last).map((row) => row.key));
        const affected = review.affected.filter((key) => !committed[key] || staged.has(key));
        if (affected.length) next.codexBaselineReview = { ...review, affected };
        else delete next.codexBaselineReview;
      }
    }
    for (const bucket of buckets.values()) {
      if (bucket.totalTokens || bucket.requests) storage.addUsage(next, bucket);
    }
    storage.publish(next, target);
  }
  // Once the main ledger is durable, a reservation would count the same
  // spend twice. Failed detail writes retain their own journal entries.
  storage.clearInflight([...settled.keys()]);

  // Keep failed parents and their subsequent amendments in FIFO order. A committed target
  // is retried as detail-only, including after a crash between an append and journal cleanup.
  const blocked = new Set<string>();
  const retained: PendingLedgerDelta[] = [];
  for (const entry of details) {
    const { usageRecord: record, usageAmendment: amendment } = entry;
    const parentId = record?.id ?? amendment?.amendmentForId;
    if (
      parentId &&
      (blocked.has(parentId) ||
        (record && !storage.appendRecord(record)) ||
        (amendment && !storage.appendAmendment(amendment)))
    ) {
      blocked.add(parentId);
      retained.push(entry);
    }
  }
  return retained;
}

export interface DailyUsage {
  records: UsageRecord[];
  byId: Map<string, UsageRecord>;
  amendmentIds: Set<string>;
}

/** A published commit is the read boundary. Apply its missing details to copies
 * only, keeping the physical JSONL state intact for idempotent append retries. */
export function publishedUsageDay(
  disk: DailyUsage,
  pending: readonly PendingLedgerDelta[],
  committed: number,
  day: string,
): DailyUsage {
  let view: Map<string, UsageRecord> | undefined;
  for (const delta of pending) {
    if (delta.day !== day || delta.targetCommitSeq > committed) continue;
    const { usageRecord: record, usageAmendment: amendment } = delta;
    if (record && !disk.byId.has(record.id)) {
      view ??= new Map(disk.byId);
      view.set(record.id, record);
    }
    if (amendment && !disk.amendmentIds.has(amendment.amendmentId)) {
      const parent = (view ?? disk.byId).get(amendment.amendmentForId);
      if (!parent) continue;
      view ??= new Map(disk.byId);
      view.set(parent.id, amendUsageDetail(parent, amendment));
    }
  }
  if (!view) return disk;
  const records = [...view.values()].sort((left, right) =>
    left.ts < right.ts ? -1 : left.ts > right.ts ? 1 : 0,
  );
  return { records, byId: view, amendmentIds: disk.amendmentIds };
}

/** Apply the same signed change to a warm daily snapshot and to a JSONL replay. */
export function amendUsageDetail(
  record: UsageRecord,
  change: Partial<PendingUsageAmendment>,
): UsageRecord {
  const signed = (value?: number) => (Number.isFinite(value) ? Math.trunc(value!) : 0);
  const context = signed(change.contextTokens);
  const next = {
    ...record,
    inputTokens: Math.max(0, record.inputTokens + signed(change.deltaInputTokens)),
    outputTokens: Math.max(0, record.outputTokens + signed(change.deltaOutputTokens)),
    cachedTokens: Math.max(0, record.cachedTokens + signed(change.deltaCachedTokens)),
    totalTokens: Math.max(0, record.totalTokens + signed(change.deltaTotalTokens)),
    ...(context > 0 ? { contextTokens: context } : {}),
  };
  if (record.engine === "codex" && (record.modelUsageBreakdown?.length || change.pricingCall)) {
    const { model, inputTokens, outputTokens, cachedTokens } = next;
    const rows = (record.modelUsageBreakdown ?? []).map((part) => ({ ...part }));
    // An overlap belongs to the unknown prefix first, then to measured calls.
    rows.sort((left, right) => Number(!!left.contextTokens) - Number(!!right.contextTokens));
    deductUsage(
      rows.filter((row) => row.model === (change.overlapModel ?? model)),
      {
        input: Math.max(0, record.inputTokens - inputTokens),
        output: Math.max(0, record.outputTokens - outputTokens),
        cached: Math.max(0, record.cachedTokens - cachedTokens),
      },
    );
    const call = change.pricingCall;
    if (call) {
      if (change.replacesModel) {
        const prior = change.replacesModel;
        const isLong = (context = 0) => resolveModelRateTier("codex", prior, context).longContext;
        deductUsage(
          rows.filter(
            (row) =>
              row.model === prior && isLong(row.contextTokens) === isLong(call.contextTokens),
          ),
          {
            input: call.inputTokens,
            output: call.outputTokens,
            cached: call.cachedTokens,
          },
        );
      }
      // A late sample can identify a previously unmeasured call even if the
      // cumulative delta is zero. Do not add a second copy of a last-only sample.
      const assigned = rows.reduce(
        (sum, row) => sum + (row.contextTokens || row.model !== model ? row.inputTokens : 0),
        0,
      );
      if (call.model || assigned + call.inputTokens <= inputTokens) {
        rows.push({
          ...call,
          model: call.model ?? model,
          contextTokens: call.contextTokens ?? call.inputTokens,
        });
      }
    } else if (context && change.deltaInputTokens === context) {
      rows.push({
        model,
        inputTokens: context,
        outputTokens: signed(change.deltaOutputTokens),
        cachedTokens: signed(change.deltaCachedTokens),
        contextTokens: context,
      });
    }
    next.modelUsageBreakdown = codexBreakdown(
      { model, inputTokens, outputTokens, cachedTokens },
      rows,
    );
    next.pricingSource = priceUsageRecord(next).pricingSource;
  }
  if (next.stepSamples && signed(change.deltaOutputTokens) < 0) {
    const scope = change.overlapModel ? "subagent" : "main";
    next.stepSamples = next.stepSamples.filter((sample) => sample.agent !== scope);
  }
  if (
    change.stepSample &&
    validStep(change.stepSample) &&
    change.stepSample.outputTokens <= signed(change.deltaOutputTokens)
  ) {
    next.stepSamples = [...(next.stepSamples ?? []), change.stepSample];
  }
  return next;
}

export interface BootInflightMarkerLike {
  readonly keyId?: string;
  readonly reviewUsage?: unknown;
}

/**
 * Partition boot-recovered inflight markers into those safe to auto-clear on unlimited-quota
 * deployments (global & owning key daily/monthly limits are all 0, no corruption/reviewUsage/staged parent)
 * versus those that MUST keep the fail-closed ledger lock until admin recovery.
 */
export function partitionUnlimitedBootTurns<T extends BootInflightMarkerLike>(
  unreconciled: ReadonlyMap<string, T>,
  stagedParentIds: ReadonlySet<string>,
  globalQuota: { readonly dailyTokenLimit: number; readonly monthlyTokenLimit: number },
  lookupKeyLimits: (
    keyId: string,
  ) => { readonly dailyTokenLimit: number; readonly monthlyTokenLimit: number } | undefined,
): {
  readonly clearedIds: string[];
  readonly remaining: Map<string, T>;
  readonly auditDetail: string;
} {
  const remaining = new Map<string, T>();
  const clearedIds: string[] = [];
  const globalUnlimited = globalQuota.dailyTokenLimit === 0 && globalQuota.monthlyTokenLimit === 0;
  for (const [tid, marker] of unreconciled) {
    const keyUnlimited =
      marker.keyId === "" ||
      (typeof marker.keyId === "string" &&
        (() => {
          const limits = lookupKeyLimits(marker.keyId);
          return (
            limits !== undefined && limits.dailyTokenLimit === 0 && limits.monthlyTokenLimit === 0
          );
        })());
    const safeToClear =
      globalUnlimited &&
      keyUnlimited &&
      tid !== "corrupt_pending_file" &&
      tid !== "corrupt_inflight_file" &&
      !tid.startsWith("unknown_") &&
      marker.reviewUsage === undefined &&
      !stagedParentIds.has(tid);
    if (safeToClear) clearedIds.push(tid);
    else remaining.set(tid, marker);
  }
  return {
    clearedIds,
    remaining,
    auditDetail: clearedIds.length
      ? `Auto-cleared ${clearedIds.length} unlimited-quota inflight turn(s) on boot (${clearedIds.slice(0, 5).join(",")})`
      : "",
  };
}
