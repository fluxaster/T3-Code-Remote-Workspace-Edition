import { optionalFields } from "../optionalFields.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  GlobalQuotaConfig,
  RpcLatencyRecord,
  SessionTranscriptEntry,
  UsageRecord,
  UsageTimeRangeQuery,
} from "./usageTypes.ts";
import type { QuotaLedgerFile } from "./quotaLedgerFormat.ts";
import { inheritTopLevelCacheWrite1h, priceUsageRecord, type PricingSource } from "./pricing.ts";
import {
  effectiveMs,
  nearestRank,
  nearestRankIndex,
  stepRates,
  type ModelStep,
} from "./turnPerformance.ts";

export interface UsageFilter extends UsageTimeRangeQuery {
  engine?: string;
  model?: string;
  keyId?: string;
  status?: string;
  q?: string;
}

export function filterUsage(
  records: readonly UsageRecord[],
  win: { startMs: number; endMs: number },
  filter?: UsageFilter,
): UsageRecord[] {
  const needle = (filter?.q ?? "").trim().toLowerCase();
  return records.filter((row) => {
    const time = Date.parse(row.ts);
    if (!Number.isFinite(time) || time < win.startMs || time >= win.endMs) return false;
    if (filter?.engine && row.engine !== filter.engine) return false;
    if (filter?.keyId && row.keyId !== filter.keyId) return false;
    if (filter?.status && row.status !== filter.status) return false;
    if (
      filter?.model &&
      row.model !== filter.model &&
      !row.modelUsageBreakdown?.some((entry) => entry.model === filter.model)
    )
      return false;
    if (!needle) return true;
    return [
      row.keyName,
      row.deviceName,
      row.clientIp,
      row.engine,
      row.accountId,
      row.model,
      ...(row.modelUsageBreakdown?.map((entry) => entry.model) ?? []),
      row.threadId,
      row.status,
    ]
      .join(" ")
      .toLowerCase()
      .includes(needle);
  });
}

type TimedOutput = Pick<
  UsageRecord,
  "outputTokens" | "durationMs" | "timingQuality" | "toolRpcWallMs"
>;

function turnRate(row: TimedOutput): number | null {
  const duration = effectiveMs(row.durationMs, row.toolRpcWallMs);
  return measured(row) && duration > 0 ? (row.outputTokens * 1000) / duration : null;
}

export function sessionMetrics(
  row: SessionTranscriptEntry,
  corrected?: UsageRecord,
): SessionTranscriptEntry {
  const current = { ...row };
  if (corrected) {
    delete current.contextTokens;
    delete current.timingQuality;
    Object.assign(current, {
      inputTokens: corrected.inputTokens,
      cachedTokens: corrected.cachedTokens,
      outputTokens: corrected.outputTokens,
      totalTokens: corrected.totalTokens,
      ...optionalFields({
        contextTokens: corrected.contextTokens,
        timingQuality: corrected.timingQuality,
      }),
    });
  }
  return { ...current, effectiveTokensPerSec: turnRate(current) };
}

export function pricedUsage(row: UsageRecord) {
  const price = priceUsageRecord(row);
  return {
    effectiveTokensPerSec: turnRate(row),
    ...structuredClone(row),
    priced: price.priced,
    pricingSource: price.pricingSource,
    rateVersion: price.rateVersion,
    costUsd: Math.round(price.totalCostUsd * 1e6) / 1e6,
    savedCostUsd: Math.round(price.savedCostUsd * 1e6) / 1e6,
  };
}

function percentage(numerator: number, denominator: number): number | null {
  return denominator ? Math.round((1000 * numerator) / denominator) / 10 : null;
}

export function outcomeRates(ok: number, errors: number, interrupted: number) {
  const requests = ok + errors + interrupted;
  const completionRate = percentage(ok, requests);
  return {
    errorFreeRate: percentage(ok, ok + errors),
    errorRate: percentage(errors, ok + errors),
    interruptRate: percentage(interrupted, requests),
    completionRate,
    successRate: completionRate,
  };
}

function measured(row: TimedOutput): boolean {
  return (
    row.durationMs > 0 && row.timingQuality !== "partial" && row.timingQuality !== "unavailable"
  );
}

export class Throughput {
  private output = 0;
  private effective = 0;
  private wall = 0;
  private wallOutput = 0;
  lastTurnTps: number | null = null;

  add(row: UsageRecord, output = row.outputTokens): void {
    if (!measured(row)) return;
    const duration = effectiveMs(row.durationMs, row.toolRpcWallMs);
    if (duration > 0) {
      this.output += output;
      this.effective += duration;
    }
    if (output > 0) {
      this.wall += row.durationMs;
      this.wallOutput += output;
      this.lastTurnTps = duration > 0 ? Math.round((10000 * output) / duration) / 10 : null;
    }
  }

  rates() {
    return {
      effectiveTokensPerSec: this.effective > 0 ? (this.output * 1000) / this.effective : null,
      effectiveDurationMs: this.effective,
      avgTokensPerSec: this.wall > 0 ? Math.round((this.wallOutput * 10000) / this.wall) / 10 : 0,
    };
  }
}

export function keyUsageRates(
  records: readonly UsageRecord[],
  win: AnalyticsWindow,
  keyId: string | null,
) {
  const throughput = new Throughput();
  let input = 0;
  let cached = 0;
  let lastTurnCacheHitRate = 0;
  for (const row of records) {
    if (keyId && row.keyId !== keyId) continue;
    const time = Date.parse(row.ts);
    if (!(time >= win.startMs && time < win.endMs)) continue;
    throughput.add(row);
    input += row.inputTokens;
    cached += row.cachedTokens;
    if (row.inputTokens > 0)
      lastTurnCacheHitRate = percentage(
        row.cachedTokens,
        Math.max(row.inputTokens, row.cachedTokens),
      )!;
  }
  return {
    ...throughput.rates(),
    lastTurnTps: throughput.lastTurnTps,
    lastTurnCacheHitRate,
    cacheHitRate: percentage(cached, Math.max(input, cached)) ?? 0,
  };
}

export function readInterval(win: AnalyticsWindow, ledger: QuotaLedgerFile) {
  const monthStart = Date.parse(ledger.month + "-01T00:00:00Z");
  return {
    startMs: Math.min(win.startMs, win.prevStartMs ?? win.startMs, monthStart),
    endMs: Math.max(win.endMs, Date.now() + 1),
  };
}

export function resolveAnalyticsWindow(
  logsDir: string,
  input: number | UsageTimeRangeQuery | undefined,
  records: readonly UsageRecord[],
): {
  rangeKey: string;
  startMs: number;
  endMs: number;
  prevStartMs: number | null;
  prevEndMs: number | null;
  tzOffsetMin: number;
  unit: "1h" | "1d";
} {
  const q: UsageTimeRangeQuery = typeof input === "number" ? { days: input } : (input ?? {});
  const nowMs = Date.now();
  // tzOffsetMin follows JS Date.prototype.getTimezoneOffset() convention (e.g. -480 for UTC+8, 0 for UTC)
  const tzOffsetMin =
    typeof q.tzOffsetMin === "number" && Number.isFinite(q.tzOffsetMin)
      ? Math.max(-840, Math.min(840, Math.trunc(q.tzOffsetMin)))
      : 0;
  const shiftMs = -tzOffsetMin * 60_000; // add to UTC ms to get local-as-UTC ms

  const localMidnightUtcMs = (utcMs: number, dayDelta = 0): number => {
    const d = new Date(utcMs + shiftMs);
    const localDayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + dayDelta);
    return localDayStart - shiftMs;
  };
  const localMonthStartUtcMs = (utcMs: number, monthDelta = 0): number => {
    const d = new Date(utcMs + shiftMs);
    const localStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + monthDelta, 1);
    return localStart - shiftMs;
  };

  const rawRange = (q.range || "").trim().toLowerCase();
  let rangeKey =
    rawRange || (q.days ? `${Math.max(1, Math.min(365, Math.floor(q.days)))}d` : "14d");
  let startMs = localMidnightUtcMs(nowMs, -13);
  let endMs = localMidnightUtcMs(nowMs, 1);
  let hasPrev = true;

  if (
    rangeKey === "custom" &&
    typeof q.from === "number" &&
    typeof q.to === "number" &&
    Number.isFinite(q.from) &&
    Number.isFinite(q.to) &&
    q.to > q.from
  ) {
    startMs = Math.floor(q.from);
    endMs = Math.floor(q.to);
  } else if (rangeKey === "today") {
    startMs = localMidnightUtcMs(nowMs, 0);
    endMs = localMidnightUtcMs(nowMs, 1);
  } else if (rangeKey === "yesterday") {
    startMs = localMidnightUtcMs(nowMs, -1);
    endMs = localMidnightUtcMs(nowMs, 0);
  } else if (rangeKey === "24h" || rangeKey === "1d") {
    rangeKey = "24h";
    // End is exclusive. Include commits in the current millisecond.
    endMs = nowMs + 1;
    startMs = endMs - 24 * 3_600_000;
  } else if (rangeKey === "month") {
    startMs = localMonthStartUtcMs(nowMs, 0);
    endMs = localMidnightUtcMs(nowMs, 1);
  } else if (rangeKey === "lastmonth") {
    startMs = localMonthStartUtcMs(nowMs, -1);
    endMs = localMonthStartUtcMs(nowMs, 0);
  } else if (rangeKey === "all") {
    let earliest = localMidnightUtcMs(nowMs, -13);
    if (fs.existsSync(logsDir)) {
      for (const file of fs.readdirSync(logsDir)) {
        const match = /^(?:usage|rpc|sessions|audit)-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file);
        if (match) earliest = Math.min(earliest, Date.parse(match[1]! + "T00:00:00Z"));
      }
    }
    for (const r of records) {
      const ms = Date.parse(r.ts);
      if (Number.isFinite(ms) && ms < earliest) earliest = ms;
    }
    startMs = localMidnightUtcMs(earliest, 0);
    endMs = localMidnightUtcMs(nowMs, 1);
    hasPrev = false;
  } else {
    const m = /^(\d+)d$/.exec(rangeKey);
    const dCount = m
      ? Math.max(1, Math.min(365, Number(m[1])))
      : Math.max(1, Math.min(365, Math.floor(q.days ?? 14)));
    rangeKey = `${dCount}d`;
    startMs = localMidnightUtcMs(nowMs, -(dCount - 1));
    endMs = localMidnightUtcMs(nowMs, 1);
  }

  const spanMs = Math.max(60_000, endMs - startMs);
  const prevEndMs = hasPrev ? startMs : null;
  const prevStartMs = hasPrev ? startMs - spanMs : null;
  const unit: "1h" | "1d" = spanMs <= 48 * 3_600_000 ? "1h" : "1d";

  return { rangeKey, startMs, endMs, prevStartMs, prevEndMs, tzOffsetMin, unit };
}

/** Select the window on disk before limiting the ancillary JSON history. */
export function exportHistoryWindow<T extends { ts: string }>(
  dir: string,
  kind: "sessions" | "audit",
  window: { startMs: number; endMs: number },
  scan: (file: string, visit: (row: T) => void) => void,
) {
  const rows: T[] = [];
  let count = 0;
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  for (const name of files) {
    const match = /^(sessions|audit)-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (name !== kind + ".jsonl") {
      if (!match || match[1] !== kind) continue;
      const start = Date.parse(match[2] + "T00:00:00Z");
      if (start >= window.endMs || start + 86_400_000 <= window.startMs) continue;
    }
    scan(path.join(dir, name), (row) => {
      const time = Date.parse(row.ts);
      if (!(time >= window.startMs && time < window.endMs)) return;
      count++;
      rows.push(row);
      if (rows.length > 500) rows.shift();
    });
  }
  rows.sort((left, right) => Date.parse(right.ts) - Date.parse(left.ts));
  return { rows, count, truncated: count > rows.length };
}

export function buildUsageAnalytics(
  win: AnalyticsWindow,
  ledger: QuotaLedgerFile,
  globalQuota: GlobalQuotaConfig,
  allRecords: readonly UsageRecord[],
) {
  const selected: UsageRecord[] = [];
  const activeDays = new Set<string>();
  const steps: ModelStep[] = [];
  const throughput = new Throughput();
  const shiftMs = -win.tzOffsetMin * 60_000;
  const fmtLocalDay = (utcMs: number): string => {
    const d = new Date(utcMs + shiftMs);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  };
  const fmtLocalHourKey = (utcMs: number): { key: string; label: string; shortLabel: string } => {
    const d = new Date(utcMs + shiftMs);
    const y = d.getUTCFullYear();
    const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
    const da = String(d.getUTCDate()).padStart(2, "0");
    const hh = String(d.getUTCHours()).padStart(2, "0");
    return {
      key: `${y}-${mo}-${da} ${hh}`,
      label: `${mo}-${da} ${hh}:00`,
      shortLabel: `${hh}:00`,
    };
  };

  type BucketRow = {
    key: string;
    day: string;
    label: string;
    shortLabel: string;
    inputTokens: number;
    uncachedInputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    requests: number;
    okRequests: number;
    errorRequests: number;
    durationMsSum: number;
    durationCount: number;
    inputCostUsd: number;
    cachedCostUsd: number;
    cacheWriteCostUsd: number;
    outputCostUsd: number;
    costUsd: number;
    savedCostUsd: number;
  };

  const buckets = new Map<string, BucketRow>();
  const makeBucket = (key: string, day: string, label: string, shortLabel: string): BucketRow => ({
    key,
    day,
    label,
    shortLabel,
    inputTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    requests: 0,
    okRequests: 0,
    errorRequests: 0,
    durationMsSum: 0,
    durationCount: 0,
    inputCostUsd: 0,
    cachedCostUsd: 0,
    cacheWriteCostUsd: 0,
    outputCostUsd: 0,
    costUsd: 0,
    savedCostUsd: 0,
  });

  if (win.unit === "1h") {
    const firstHour = Math.floor((win.startMs + shiftMs) / 3_600_000) * 3_600_000 - shiftMs;
    const maxSteps = 50;
    for (let t = firstHour, n = 0; t < win.endMs && n < maxSteps; t += 3_600_000, n += 1) {
      const hk = fmtLocalHourKey(t);
      buckets.set(hk.key, makeBucket(hk.key, fmtLocalDay(t), hk.label, hk.shortLabel));
    }
  } else {
    const startDayLocal = new Date(win.startMs + shiftMs);
    let curLocalMid = Date.UTC(
      startDayLocal.getUTCFullYear(),
      startDayLocal.getUTCMonth(),
      startDayLocal.getUTCDate(),
    );
    const endLocalMs = win.endMs + shiftMs;
    const maxDays = 366;
    for (let n = 0; curLocalMid < endLocalMs && n < maxDays; n += 1) {
      const utcMs = curLocalMid - shiftMs;
      const dayStr = fmtLocalDay(utcMs);
      buckets.set(dayStr, makeBucket(dayStr, dayStr, dayStr, dayStr.slice(5)));
      curLocalMid += 86_400_000;
    }
  }

  const hourlyBuckets = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${String(hour).padStart(2, "0")}:00`,
    requests: 0,
    totalTokens: 0,
    costUsd: 0,
    errorRequests: 0,
  }));

  type GroupAcc = {
    inputTokens: number;
    uncachedInputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    requests: number;
    okRequests: number;
    errorRequests: number;
    durationMsSum: number;
    durationCount: number;
    speed: Throughput;
    steps: ModelStep[];
    inputCostUsd: number;
    cachedCostUsd: number;
    cacheWriteCostUsd: number;
    outputCostUsd: number;
    costUsd: number;
    savedCostUsd: number;
  };

  const byEngine = new Map<string, GroupAcc & { engine: string }>();
  const byModel = new Map<string, GroupAcc & { model: string; engine: string }>();
  const byKey = new Map<string, GroupAcc & { keyId: string; keyName: string }>();
  const byAccount = new Map<string, GroupAcc & { engine: string; accountId: string }>();
  const byDevice = new Map<
    string,
    {
      clientId: string;
      deviceName: string;
      clientIp: string;
      keyName: string;
      requests: number;
      totalTokens: number;
      costUsd: number;
      savedCostUsd: number;
      errorRequests: number;
      lastSeenAt: string;
    }
  >();
  const tariffs = new Map<
    string,
    {
      engine: string;
      model: string;
      longContext: boolean;
      priced: boolean;
      pricingSource: PricingSource;
      rateVersion: string;
      rates: { inputPerM: number; cachedPerM: number; outputPerM: number };
      requests: number;
      uncachedInputTokens: number;
      cachedTokens: number;
      outputTokens: number;
      costUsd: number;
      savedCostUsd: number;
    }
  >();
  const unpricedSet = new Set<string>();

  let winInput = 0;
  let winUncachedInput = 0;
  let winOutput = 0;
  let winCached = 0;
  let winCacheWrite = 0;
  let winTotal = 0;
  let winRequests = 0;
  let winOk = 0;
  let winError = 0;
  let winInterrupted = 0;
  let inferredRequests = 0;
  let peakContextTokens = 0;
  let contextInputSum = 0;
  let contextTurns = 0;
  let winInputCostUsd = 0;
  let winCachedCostUsd = 0;
  let winCacheWriteCostUsd = 0;
  let winOutputCostUsd = 0;
  let winCostUsd = 0;
  let winSavedCostUsd = 0;
  let winGrossCostUsd = 0;
  let winUnpricedRequests = 0;
  let partiallyPricedRequests = 0;

  let prevTokens = 0;
  let prevCostUsd = 0;
  let prevRequests = 0;

  let todayCostUsd = 0;
  let todaySavedCostUsd = 0;
  let monthCostUsd = 0;
  let monthSavedCostUsd = 0;
  let monthInput = 0;
  let monthOutput = 0;
  let monthCached = 0;

  const durationsMs: number[] = [];
  const curMonth = ledger.month;
  const curDay = ledger.day;
  for (const u of allRecords) {
    const tsMs = Date.parse(u.ts);
    const priced = priceUsageRecord(u);

    if (u.day === curDay) {
      todayCostUsd += priced.totalCostUsd;
      todaySavedCostUsd += priced.savedCostUsd;
    }
    if (u.month === curMonth) {
      monthInput += u.inputTokens;
      monthOutput += u.outputTokens;
      monthCached += u.cachedTokens;
      monthCostUsd += priced.totalCostUsd;
      monthSavedCostUsd += priced.savedCostUsd;
    }

    if (!Number.isFinite(tsMs)) continue;

    if (
      win.prevStartMs !== null &&
      win.prevEndMs !== null &&
      tsMs >= win.prevStartMs &&
      tsMs < win.prevEndMs
    ) {
      prevTokens += u.totalTokens;
      prevCostUsd += priced.totalCostUsd;
      prevRequests += 1;
    }

    if (tsMs < win.startMs || tsMs >= win.endMs) continue;

    activeDays.add(fmtLocalDay(tsMs));
    selected.push(u);
    throughput.add(u);
    for (const step of u.stepSamples ?? []) steps.push(step);
    if (priced.pricingSource === "inferred") inferredRequests++;
    winInput += u.inputTokens;
    winUncachedInput += priced.uncachedInputTokens;
    winOutput += u.outputTokens;
    winCached += priced.cachedTokens;
    winCacheWrite += priced.cacheWriteTokens;
    winTotal += u.totalTokens;
    winRequests += 1;
    winInputCostUsd += priced.inputCostUsd;
    winCachedCostUsd += priced.cachedCostUsd;
    winCacheWriteCostUsd += priced.cacheWriteCostUsd;
    winOutputCostUsd += priced.outputCostUsd;
    winCostUsd += priced.totalCostUsd;
    winSavedCostUsd += priced.savedCostUsd;
    winGrossCostUsd += priced.grossCostUsd;
    if (priced.pricingSource === "partial") partiallyPricedRequests++;
    if (!priced.priced) winUnpricedRequests++;

    const isErr = u.status === "error";
    const isOk = u.status === "ok";
    if (isOk) winOk += 1;
    else if (u.status === "interrupted") winInterrupted += 1;
    else winError += 1;

    const localHour = new Date(tsMs + shiftMs).getUTCHours();
    if (localHour >= 0 && localHour < 24) {
      hourlyBuckets[localHour]!.requests += 1;
      hourlyBuckets[localHour]!.totalTokens += u.totalTokens;
      hourlyBuckets[localHour]!.costUsd += priced.totalCostUsd;
      if (isErr) hourlyBuckets[localHour]!.errorRequests += 1;
    }

    const turnContextTokens =
      typeof u.contextTokens === "number" && Number.isFinite(u.contextTokens) && u.contextTokens > 0
        ? u.contextTokens
        : 0;
    if (turnContextTokens > 0) {
      contextInputSum += turnContextTokens;
      contextTurns += 1;
      if (turnContextTokens > peakContextTokens) peakContextTokens = turnContextTokens;
    }
    if (measured(u)) durationsMs.push(u.durationMs);

    const bKey = win.unit === "1h" ? fmtLocalHourKey(tsMs).key : fmtLocalDay(tsMs);
    let b = buckets.get(bKey);
    if (!b) {
      const hk = fmtLocalHourKey(tsMs);
      const dayStr = fmtLocalDay(tsMs);
      b = makeBucket(
        bKey,
        dayStr,
        win.unit === "1h" ? hk.label : dayStr,
        win.unit === "1h" ? hk.shortLabel : dayStr.slice(5),
      );
      buckets.set(bKey, b);
    }
    b.inputTokens += u.inputTokens;
    b.uncachedInputTokens += priced.uncachedInputTokens;
    b.outputTokens += u.outputTokens;
    b.cachedTokens += priced.cachedTokens;
    b.cacheWriteTokens += priced.cacheWriteTokens;
    b.totalTokens += u.totalTokens;
    b.requests += 1;
    if (isOk) b.okRequests += 1;
    b.inputCostUsd += priced.inputCostUsd;
    b.cachedCostUsd += priced.cachedCostUsd;
    b.cacheWriteCostUsd += priced.cacheWriteCostUsd;
    b.outputCostUsd += priced.outputCostUsd;
    b.costUsd += priced.totalCostUsd;
    b.savedCostUsd += priced.savedCostUsd;
    if (isErr) b.errorRequests += 1;
    if (measured(u)) {
      b.durationMsSum += u.durationMs;
      b.durationCount += 1;
    }

    const accum = (row: GroupAcc) => {
      row.inputTokens += u.inputTokens;
      row.uncachedInputTokens += priced.uncachedInputTokens;
      row.outputTokens += u.outputTokens;
      row.cachedTokens += priced.cachedTokens;
      row.cacheWriteTokens += priced.cacheWriteTokens;
      row.totalTokens += u.totalTokens;
      row.requests += 1;
      if (isOk) row.okRequests += 1;
      row.inputCostUsd += priced.inputCostUsd;
      row.cachedCostUsd += priced.cachedCostUsd;
      row.cacheWriteCostUsd += priced.cacheWriteCostUsd;
      row.outputCostUsd += priced.outputCostUsd;
      row.costUsd += priced.totalCostUsd;
      row.savedCostUsd += priced.savedCostUsd;
      if (isErr) row.errorRequests += 1;
      if (measured(u)) {
        row.durationMsSum += u.durationMs;
        row.durationCount += 1;
      }
      row.speed.add(u);
      for (const step of u.stepSamples ?? []) {
        if (!("model" in row) || !step.model || row.model === step.model) row.steps.push(step);
      }
    };
    const emptyGroup = (): GroupAcc => ({
      inputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      requests: 0,
      okRequests: 0,
      errorRequests: 0,
      durationMsSum: 0,
      durationCount: 0,
      speed: new Throughput(),
      steps: [],
      inputCostUsd: 0,
      cachedCostUsd: 0,
      cacheWriteCostUsd: 0,
      outputCostUsd: 0,
      costUsd: 0,
      savedCostUsd: 0,
    });

    const eng = byEngine.get(u.engine) ?? { engine: u.engine, ...emptyGroup() };
    accum(eng);
    byEngine.set(u.engine, eng);

    const kRec = byKey.get(u.keyId) ?? { keyId: u.keyId, keyName: u.keyName, ...emptyGroup() };
    accum(kRec);
    byKey.set(u.keyId, kRec);

    const acctId = u.accountId || "default";
    const aKey = `${u.engine}:${acctId}`;
    const aRec = byAccount.get(aKey) ?? { engine: u.engine, accountId: acctId, ...emptyGroup() };
    accum(aRec);
    byAccount.set(aKey, aRec);

    const devKey = `${u.clientId || u.deviceName}|${u.keyId}`;
    const devRec = byDevice.get(devKey) ?? {
      clientId: u.clientId,
      deviceName: u.deviceName,
      clientIp: u.clientIp,
      keyName: u.keyName,
      requests: 0,
      totalTokens: 0,
      costUsd: 0,
      savedCostUsd: 0,
      errorRequests: 0,
      lastSeenAt: u.ts,
    };
    devRec.requests += 1;
    devRec.totalTokens += u.totalTokens;
    devRec.costUsd += priced.totalCostUsd;
    devRec.savedCostUsd += priced.savedCostUsd;
    if (isErr) devRec.errorRequests += 1;
    if (u.ts > devRec.lastSeenAt) {
      devRec.lastSeenAt = u.ts;
      devRec.clientIp = u.clientIp;
    }
    byDevice.set(devKey, devRec);

    // Tariffs count price buckets. Each model contributes at most one turn to its latency and health.
    const breakdown = u.modelUsageBreakdown?.length
      ? inheritTopLevelCacheWrite1h(u.modelUsageBreakdown, u.cacheWrite1hTokens ?? 0)
      : undefined;
    const totalsByModel = new Map<string, number>();
    for (const part of breakdown?.length ? breakdown : [u]) {
      const price = part === u ? priced : priceUsageRecord({ ...part, engine: u.engine });
      if (!price.priced) unpricedSet.add(part.model);
      const modelKey = `${u.engine}:${part.model}`;
      const group = byModel.get(modelKey) ?? {
        model: part.model,
        engine: u.engine,
        ...emptyGroup(),
      };
      group.inputTokens += part.inputTokens;
      group.uncachedInputTokens += price.uncachedInputTokens;
      group.outputTokens += part.outputTokens;
      group.cachedTokens += price.cachedTokens;
      group.cacheWriteTokens += price.cacheWriteTokens;
      group.totalTokens += part === u ? u.totalTokens : part.inputTokens + part.outputTokens;
      group.inputCostUsd += price.inputCostUsd;
      group.cachedCostUsd += price.cachedCostUsd;
      group.cacheWriteCostUsd += price.cacheWriteCostUsd;
      group.outputCostUsd += price.outputCostUsd;
      group.costUsd += price.totalCostUsd;
      group.savedCostUsd += price.savedCostUsd;
      byModel.set(modelKey, group);
      totalsByModel.set(modelKey, (totalsByModel.get(modelKey) ?? 0) + part.outputTokens);

      const rateVersion = price.rateVersion;
      const tariffKey = `${modelKey}:${price.longContext ? "long" : "std"}:${rateVersion}`;
      const tariff = tariffs.get(tariffKey) ?? {
        engine: u.engine,
        model: part.model,
        longContext: price.longContext,
        priced: price.priced,
        pricingSource: price.pricingSource,
        rateVersion,
        rates: {
          inputPerM: price.rateInputPerM,
          cachedPerM: price.rateCachedPerM,
          outputPerM: price.rateOutputPerM,
        },
        requests: 0,
        uncachedInputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        savedCostUsd: 0,
      };
      tariff.requests++;
      tariff.uncachedInputTokens += price.uncachedInputTokens;
      tariff.cachedTokens += price.cachedTokens;
      tariff.outputTokens += price.outputTokens;
      tariff.costUsd += price.totalCostUsd;
      tariff.savedCostUsd += price.savedCostUsd;
      tariffs.set(tariffKey, tariff);
    }
    for (const [key, output] of totalsByModel) {
      const model = byModel.get(key)!;
      model.requests++;
      if (isOk) model.okRequests++;
      if (isErr) model.errorRequests++;
      if (measured(u)) {
        model.durationMsSum += u.durationMs;
        model.durationCount++;
      }
      model.speed.add(u, output);
      for (const step of u.stepSamples ?? [])
        if (step.model === model.model) model.steps.push(step);
    }
  }

  const roundUsd = (v: number) => Math.round(v * 1_000_000) / 1_000_000;
  const enrichGroup = <T extends GroupAcc>(row: T) => {
    const denom = Math.max(row.inputTokens, row.cachedTokens);
    const cacheHitRate =
      denom > 0 ? Math.min(100, Math.round((row.cachedTokens / denom) * 1000) / 10) : 0;
    const avgDurationMs =
      row.durationCount > 0 ? Math.round(row.durationMsSum / row.durationCount) : 0;
    const interruptedRequests = row.requests - row.okRequests - row.errorRequests;
    const { durationMsSum, durationCount, speed, steps: samples, ...rest } = row;
    return {
      ...rest,
      inputCostUsd: roundUsd(row.inputCostUsd),
      cachedCostUsd: roundUsd(row.cachedCostUsd),
      cacheWriteCostUsd: roundUsd(row.cacheWriteCostUsd),
      outputCostUsd: roundUsd(row.outputCostUsd),
      costUsd: roundUsd(row.costUsd),
      savedCostUsd: roundUsd(row.savedCostUsd),
      cacheHitRate,
      ...speed.rates(),
      avgDurationMs,
      interruptedRequests,
      ...outcomeRates(row.okRequests, row.errorRequests, interruptedRequests),
      stepTokensPerSec: stepRates(samples, "main"),
      subagentStepTokensPerSec: stepRates(samples, "subagent"),
    };
  };

  durationsMs.sort((a, b) => a - b);
  const pct = (p: number) => nearestRank(durationsMs, p);
  const avgDurationMs =
    durationsMs.length > 0
      ? Math.round(durationsMs.reduce((a, b) => a + b, 0) / durationsMs.length)
      : 0;

  const winCacheDenom = Math.max(winInput, winCached);
  const cacheHitRate =
    winCacheDenom > 0 ? Math.min(100, Math.round((winCached / winCacheDenom) * 1000) / 10) : 0;
  const mainRates = stepRates(steps, "main");
  const avgContextTokens = contextTurns > 0 ? Math.round(contextInputSum / contextTurns) : null;
  const avgTokensPerRequest = winRequests > 0 ? Math.round(winTotal / winRequests) : 0;
  const cacheSavingsPct =
    winGrossCostUsd > 0 ? Math.round((winSavedCostUsd / winGrossCostUsd) * 1000) / 10 : 0;
  // P2-11: Effective input rate includes uncached input + cache read + cache write costs!
  const effectiveInputCostUsd = winInputCostUsd + winCachedCostUsd + winCacheWriteCostUsd;
  const baseInputCostUsd = winGrossCostUsd - winOutputCostUsd;
  const effectiveInputRatePerM =
    winCacheDenom > 0
      ? Math.round((effectiveInputCostUsd / (winCacheDenom / 1e6)) * 1000) / 1000
      : 0;
  const baseInputRatePerM =
    winCacheDenom > 0 ? Math.round((baseInputCostUsd / (winCacheDenom / 1e6)) * 1000) / 1000 : 0;

  const tokDelta =
    win.prevStartMs !== null && prevTokens > 0 ? (winTotal - prevTokens) / prevTokens : null;
  const costDelta =
    win.prevStartMs !== null && prevCostUsd > 0 ? (winCostUsd - prevCostUsd) / prevCostUsd : null;

  const dailySeries = [...buckets.values()].map((d) => {
    const denom = Math.max(d.inputTokens, d.cachedTokens);
    return {
      key: d.key,
      day: d.day,
      label: d.label,
      shortLabel: d.shortLabel,
      inputTokens: d.inputTokens,
      uncachedInputTokens: d.uncachedInputTokens,
      outputTokens: d.outputTokens,
      cachedTokens: d.cachedTokens,
      cacheWriteTokens: d.cacheWriteTokens,
      totalTokens: d.totalTokens,
      requests: d.requests,
      okRequests: d.okRequests,
      errorRequests: d.errorRequests,
      avgDurationMs: d.durationCount > 0 ? Math.round(d.durationMsSum / d.durationCount) : 0,
      cacheHitRate: denom > 0 ? Math.min(100, Math.round((d.cachedTokens / denom) * 1000) / 10) : 0,
      inputCostUsd: roundUsd(d.inputCostUsd),
      cachedCostUsd: roundUsd(d.cachedCostUsd),
      cacheWriteCostUsd: roundUsd(d.cacheWriteCostUsd),
      outputCostUsd: roundUsd(d.outputCostUsd),
      costUsd: roundUsd(d.costUsd),
      savedCostUsd: roundUsd(d.savedCostUsd),
    };
  });

  const sortedModels = [...byModel.values()]
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
    .map(enrichGroup);

  return {
    range: {
      key: win.rangeKey,
      startMs: win.startMs,
      endMs: win.endMs,
      prevStartMs: win.prevStartMs,
      prevEndMs: win.prevEndMs,
      tzOffsetMin: win.tzOffsetMin,
      unit: win.unit,
    },
    summary: {
      todayTokens: ledger.globalDayTokens,
      todayRequests: ledger.globalDayRequests,
      todayCostUsd: roundUsd(todayCostUsd),
      todaySavedCostUsd: roundUsd(todaySavedCostUsd),
      monthTokens: ledger.globalMonthTokens,
      monthRequests: ledger.globalMonthRequests,
      monthCostUsd: roundUsd(monthCostUsd),
      monthSavedCostUsd: roundUsd(monthSavedCostUsd),
      monthInputTokens: monthInput,
      monthOutputTokens: monthOutput,
      monthCachedTokens: monthCached,
      totalInputTokens: winInput,
      uncachedInputTokens: winUncachedInput,
      totalOutputTokens: winOutput,
      totalCachedTokens: winCached,
      totalCacheWriteTokens: winCacheWrite,
      totalTokens: winTotal,
      totalRequests: winRequests,
      monthQuotaTokens: ledger.globalMonthTokens,
      monthQuotaRequests: ledger.globalMonthRequests,
      inferredRequests,
      windowTokens: winTotal,
      windowRequests: winRequests,
      windowCostUsd: roundUsd(winCostUsd),
      inputCostUsd: roundUsd(winInputCostUsd),
      cachedCostUsd: roundUsd(winCachedCostUsd),
      cacheWriteCostUsd: roundUsd(winCacheWriteCostUsd),
      outputCostUsd: roundUsd(winOutputCostUsd),
      savedCostUsd: roundUsd(winSavedCostUsd),
      grossCostUsd: roundUsd(winGrossCostUsd),
      cacheSavingsPct,
      prevTokens,
      prevCostUsd: roundUsd(prevCostUsd),
      prevRequests,
      tokDelta,
      costDelta,
      unpricedRequests: winUnpricedRequests,
      partiallyPricedRequests,
      unpricedModels: [...unpricedSet].sort(),
      okRequests: winOk,
      errorRequests: winError,
      interruptedRequests: winInterrupted,
      ...outcomeRates(winOk, winError, winInterrupted),
      cacheHitRate,
      ...throughput.rates(),
      stepTokensPerSec: mainRates,
      subagentStepTokensPerSec: stepRates(steps, "subagent"),
      peakTokensPerSec: mainRates.peak,
      timedTurnCount: durationsMs.length,
      avgContextTokens,
      peakContextTokens: contextTurns > 0 ? peakContextTokens : null,
      avgDurationMs,
      p50DurationMs: pct(0.5),
      p95DurationMs: pct(0.95),
      avgTokensPerRequest,
      activeDaysCount: activeDays.size,
      globalQuota: globalQuota,
    },
    cacheOverview: {
      hitRate: cacheHitRate,
      cachedTokens: winCached,
      uncachedInputTokens: winUncachedInput,
      totalInputTokens: winInput,
      savedCostUsd: roundUsd(winSavedCostUsd),
      grossCostUsd: roundUsd(winGrossCostUsd),
      costReductionPct: cacheSavingsPct,
      effectiveInputRatePerM,
      baseInputRatePerM,
      byModel: sortedModels.slice(0, 6).map((m) => ({
        engine: m.engine,
        model: m.model,
        requests: m.requests,
        inputTokens: m.inputTokens,
        cachedTokens: m.cachedTokens,
        cacheHitRate: m.cacheHitRate,
        savedCostUsd: m.savedCostUsd,
        costUsd: m.costUsd,
      })),
    },
    tariffs: [...tariffs.values()]
      .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests)
      .map((r) => ({ ...r, costUsd: roundUsd(r.costUsd), savedCostUsd: roundUsd(r.savedCostUsd) })),
    dailySeries,
    hourlySeries: hourlyBuckets.map((h) => ({ ...h, costUsd: roundUsd(h.costUsd) })),
    byStatus: { ok: winOk, error: winError, interrupted: winInterrupted },
    byEngine: [...byEngine.values()]
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
      .map(enrichGroup),
    byModel: sortedModels,
    byKey: [...byKey.values()]
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
      .map(enrichGroup),
    byAccount: [...byAccount.values()]
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
      .map(enrichGroup),
    byDevice: [...byDevice.values()]
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
      .slice(0, 30)
      .map((d) => ({ ...d, costUsd: roundUsd(d.costUsd), savedCostUsd: roundUsd(d.savedCostUsd) })),
    recent: structuredClone(selected.slice(-100).reverse()),
  };
}

class MillisecondHistogram {
  private readonly counts = new Map<number, number>();
  private size = 0;

  add(ms: number | null, count = 1): void {
    if (ms == null || !Number.isFinite(ms) || ms < 0) return;
    this.size += count;
    this.counts.set(ms, (this.counts.get(ms) ?? 0) + count);
  }

  merge(other: MillisecondHistogram): void {
    for (const [ms, count] of other.counts) this.add(ms, count);
  }

  quantiles() {
    const values: Array<number | null> = [null, null, null];
    const ranks = [0.5, 0.9, 0.95].map((p) => nearestRankIndex(this.size, p) + 1);
    let cumulative = 0;
    for (const [ms, count] of [...this.counts].sort(([a], [b]) => a - b)) {
      cumulative += count;
      for (let index = 0; index < ranks.length; index++) {
        if (cumulative >= ranks[index]!) values[index] ??= ms;
      }
    }
    return { p50: values[0] ?? null, p90: values[1] ?? null, p95: values[2] ?? null };
  }
}

class RpcTotals {
  count = 0;
  errors = 0;
  total = 0;
  client = 0;
  network = 0;
  max = 0;
  upload = 0;
  download = 0;
  private readonly totals = new MillisecondHistogram();
  private readonly clients = new MillisecondHistogram();
  private readonly transports = new MillisecondHistogram();

  add(row: RpcLatencyRecord): void {
    this.count++;
    if (!row.ok) this.errors++;
    this.total += row.rpcTotalMs;
    this.client += row.clientExecMs ?? 0;
    this.network += row.transportMs ?? 0;
    this.max = Math.max(this.max, row.rpcTotalMs);
    this.upload += row.reqBytes;
    this.download += row.resBytes;
    this.totals.add(row.rpcTotalMs);
    this.clients.add(row.clientExecMs);
    this.transports.add(row.transportMs);
  }

  merge(other: RpcTotals): void {
    this.count += other.count;
    this.errors += other.errors;
    this.total += other.total;
    this.client += other.client;
    this.network += other.network;
    this.max = Math.max(this.max, other.max);
    this.upload += other.upload;
    this.download += other.download;
    this.totals.merge(other.totals);
    this.clients.merge(other.clients);
    this.transports.merge(other.transports);
  }

  summary() {
    const total = this.totals.quantiles();
    const client = this.clients.quantiles();
    const network = this.transports.quantiles();
    return {
      sumTotalMs: this.total,
      sumClientExecMs: this.client,
      sumTransportMs: this.network,
      p50TotalMs: total.p50,
      p90TotalMs: total.p90,
      p95TotalMs: total.p95,
      p50Ms: total.p50,
      p90Ms: total.p90,
      p95Ms: total.p95,
      p50ClientExecMs: client.p50,
      p90ClientExecMs: client.p90,
      p95ClientExecMs: client.p95,
      p50TransportMs: network.p50,
      p90TransportMs: network.p90,
      p95TransportMs: network.p95,
    };
  }
}

class RpcAggregate {
  readonly totals = new RpcTotals();
  readonly byTool = new Map<string, RpcTotals>();
  readonly slowest: RpcLatencyRecord[] = [];

  private trackSlowest(row: RpcLatencyRecord): void {
    if (this.slowest.length === 20 && this.slowest[19]!.rpcTotalMs >= row.rpcTotalMs) return;
    this.slowest.push(row);
    this.slowest.sort((a, b) => b.rpcTotalMs - a.rpcTotalMs);
    if (this.slowest.length > 20) this.slowest.pop();
  }

  private tool(name: string): RpcTotals {
    let bucket = this.byTool.get(name);
    if (!bucket) this.byTool.set(name, (bucket = new RpcTotals()));
    return bucket;
  }

  add(row: RpcLatencyRecord): void {
    this.totals.add(row);
    this.tool(row.tool).add(row);
    this.trackSlowest(row);
  }

  merge(day: RpcAggregate): void {
    this.totals.merge(day.totals);
    for (const [name, bucket] of day.byTool) this.tool(name).merge(bucket);
    for (const row of day.slowest) this.trackSlowest(row);
  }
}

type AnalyticsWindow = ReturnType<typeof resolveAnalyticsWindow>;
type ScanRpc = (file: string, visit: (row: RpcLatencyRecord) => void) => void;

function rpcRevision(stat: fs.Stats): string {
  return [stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(":");
}

class RpcDay {
  public revision: string;
  readonly aggregate = new RpcAggregate();
  boundaryRows?: RpcLatencyRecord[];
  private earliest = Infinity;
  private latest = -Infinity;

  constructor(revision: string, partial: boolean) {
    this.revision = revision;
    if (partial) this.boundaryRows = [];
  }

  add(row: RpcLatencyRecord): void {
    if (!Number.isFinite(row.rpcTotalMs) || typeof row.ts !== "string") return;
    const time = Date.parse(row.ts);
    if (!Number.isFinite(time)) return;
    this.earliest = Math.min(this.earliest, time);
    this.latest = Math.max(this.latest, time);
    this.aggregate.add(row);
    this.boundaryRows?.push(row);
  }

  fits(win: AnalyticsWindow): boolean {
    return this.earliest >= win.startMs && this.latest < win.endMs;
  }
}

export class RpcDayCache {
  private readonly days = new Map<string, RpcDay>();

  clear(): void {
    this.days.clear();
  }
  delete(file: string): void {
    this.days.delete(file);
  }

  append(
    file: string,
    row: RpcLatencyRecord,
    write: (file: string, row: RpcLatencyRecord) => number,
  ): void {
    const day = this.days.get(file);
    const before = day && fs.existsSync(file) ? fs.statSync(file) : undefined;
    const bytes = write(file, row);
    if (!day) return;
    const after = fs.statSync(file);
    if (
      !before ||
      day.revision !== rpcRevision(before) ||
      after.ino !== before.ino ||
      after.size !== before.size + bytes
    ) {
      this.delete(file);
      return;
    }
    day.add({ ...row });
    day.revision = rpcRevision(after);
  }

  read(dir: string, win: AnalyticsWindow, usage: readonly UsageRecord[], scan: ScanRpc) {
    const aggregate = new RpcAggregate();
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
    const boundaries = new Set<string>();
    for (const name of files) {
      const match = /^rpc-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (!match) continue;
      const start = Date.parse(match[1]! + "T00:00:00Z");
      const end = start + 86_400_000;
      if (start >= win.endMs || end <= win.startMs) continue;
      const partial = start < win.startMs || end > win.endMs;
      const file = path.join(dir, name);
      const revision = rpcRevision(fs.statSync(file));
      let day = this.days.get(file);
      if (day?.revision !== revision || (partial && !day.fits(win) && !day.boundaryRows)) {
        const scanned = new RpcDay(revision, partial);
        scan(file, (row) => scanned.add(row));
        day = scanned;
        this.days.set(file, day);
        if (this.days.size > 90) this.days.delete(this.days.keys().next().value!);
      }
      if (partial) boundaries.add(file);
      if (!partial || day.fits(win)) {
        aggregate.merge(day.aggregate);
      } else {
        for (const row of day.boundaryRows!) {
          const time = Date.parse(row.ts);
          if (time >= win.startMs && time < win.endMs) aggregate.add(row);
        }
      }
    }
    // Keep individual rows for at most the two UTC boundary days.
    for (const [file, day] of this.days) {
      if (day.boundaryRows && !boundaries.has(file)) delete day.boundaryRows;
    }
    return rpcSummary(aggregate, usage, win);
  }
}

function rpcSummary(aggregate: RpcAggregate, usage: readonly UsageRecord[], win: AnalyticsWindow) {
  let measuredTurns = 0;
  let totalTurnWallMs = 0;
  let totalToolWallMs = 0;
  let totalToolClientExecMs = 0;
  let totalToolTransportMs = 0;
  let unfinishedRpcCount = 0;
  for (const row of usage) {
    const time = Date.parse(row.ts);
    if (
      !(time >= win.startMs && time < win.endMs) ||
      !measured(row) ||
      (!row.toolRpcCount && !row.toolRpcWallMs)
    )
      continue;
    measuredTurns++;
    totalTurnWallMs += row.durationMs;
    totalToolWallMs += Math.min(row.durationMs, row.toolRpcWallMs ?? 0);
    totalToolClientExecMs += row.toolClientExecMs ?? 0;
    totalToolTransportMs += row.toolTransportMs ?? 0;
    unfinishedRpcCount += row.unfinishedRpcCount ?? 0;
  }
  const llmAndOtherWallMs = Math.max(0, totalTurnWallMs - totalToolWallMs);
  const totals = aggregate.totals;
  const measuredRpcMs = totals.client + totals.network;
  return {
    totalCalls: totals.count,
    okCalls: totals.count - totals.errors,
    errorCalls: totals.errors,
    ...totals.summary(),
    sumReqBytes: totals.upload,
    sumResBytes: totals.download,
    clientExecSharePct: percentage(totals.client, measuredRpcMs),
    transportSharePct: percentage(totals.network, measuredRpcMs),
    turnBreakdown: {
      measuredTurns,
      totalTurnWallMs,
      totalToolWallMs,
      llmAndOtherWallMs,
      unfinishedRpcCount,
      toolWallSharePct: percentage(totalToolWallMs, totalTurnWallMs),
      llmAndOtherSharePct: percentage(llmAndOtherWallMs, totalTurnWallMs),
      totalToolClientExecMs,
      totalToolTransportMs,
    },
    byTool: [...aggregate.byTool]
      .map(([tool, group]) => ({
        tool,
        count: group.count,
        errorCount: group.errors,
        ...group.summary(),
        maxTotalMs: group.max,
        reqBytes: group.upload,
        resBytes: group.download,
      }))
      .sort((a, b) => b.sumTotalMs - a.sumTotalMs || b.count - a.count),
    slowest: structuredClone(aggregate.slowest),
  };
}
