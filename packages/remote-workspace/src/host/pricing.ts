import type { AgentEngineKind } from "../protocol/types.ts";

export const RATE_VERSION = "t3-reference-2026-12-29";
export type PricingSource = "exact" | "inferred" | "partial" | "unknown";
export interface ModelRateTier {
  readonly pricingSource: PricingSource;
  readonly rateVersion: string;
  readonly inputPerM: number;
  readonly outputPerM: number;
  readonly cachedPerM: number;
  readonly longContext: boolean;
  readonly priced: boolean;
  readonly matchedPrefix: string;
}

export interface ModelUsageBreakdownItem {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens?: number;
  readonly cacheWrite5mTokens?: number;
  readonly cacheWrite1hTokens?: number;
  readonly contextTokens?: number;
}

export interface RequestCostBreakdown {
  readonly pricingSource: PricingSource;
  readonly rateVersion: string;
  readonly priced: boolean;
  readonly longContext: boolean;
  readonly rateInputPerM: number;
  readonly rateOutputPerM: number;
  readonly rateCachedPerM: number;
  readonly rateCacheWritePerM: number;
  readonly uncachedInputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly inputCostUsd: number;
  readonly cachedCostUsd: number;
  readonly cacheWriteCostUsd: number;
  readonly outputCostUsd: number;
  readonly totalCostUsd: number;
  readonly savedCostUsd: number;
  readonly grossCostUsd: number;
}

type RateTuple = readonly [string, number, number, number];

// USD per 1M tokens: [prefix, input, output, cacheRead]
// Longest-prefix matched. Mirrors Token Pulse standard API reference list rates.
const CLAUDE_RATES: ReadonlyArray<RateTuple> = (
  [
    ["claude-fable-5-2", 8.0, 40.0, 0.2],
    ["claude-mythos-5-2", 8.0, 40.0, 0.2],
    ["claude-fable-5-1", 10.0, 50.0, 0.25],
    ["claude-mythos-5-1", 10.0, 50.0, 0.25],
    ["claude-fable-5", 10.0, 50.0, 1.0],
    ["claude-mythos-5", 10.0, 50.0, 1.0],
    ["claude-opus-5-6", 4.0, 20.0, 0.2],
    ["claude-opus-5-5", 4.0, 20.0, 0.2],
    ["claude-opus-5", 5.0, 25.0, 0.5],
    ["claude-opus-4-8", 5.0, 25.0, 0.5],
    ["claude-opus-4-7", 5.0, 25.0, 0.5],
    ["claude-opus-4-6", 5.0, 25.0, 0.5],
    ["claude-opus-4-5", 5.0, 25.0, 0.5],
    ["claude-opus-4", 15.0, 75.0, 1.5],
    ["claude-sonnet-5-6", 2.0, 10.0, 0.1],
    ["claude-sonnet-5-5", 2.0, 10.0, 0.1],
    ["claude-sonnet-5", 2.0, 10.0, 0.2],
    ["claude-sonnet-4-6", 3.0, 15.0, 0.3],
    ["claude-sonnet-4-5", 3.0, 15.0, 0.3],
    ["claude-sonnet-4", 3.0, 15.0, 0.3],
    ["claude-3-7-sonnet", 3.0, 15.0, 0.3],
    ["claude-3-5-sonnet", 3.0, 15.0, 0.3],
    ["claude-haiku-5-6", 0.1, 0.5, 0.01],
    ["claude-haiku-5-5", 0.1, 0.5, 0.01],
    ["claude-haiku-4-5", 1.0, 5.0, 0.1],
    ["claude-3-5-haiku", 0.8, 4.0, 0.08],
  ] as RateTuple[]
).sort((a, b) => b[0].length - a[0].length);

const OPENAI_RATES: ReadonlyArray<RateTuple> = (
  [
    ["gpt-6.3-astra", 8.0, 40.0, 0.4],
    ["gpt-6.2-astra", 8.0, 40.0, 0.4],
    ["gpt-6.2-sol", 2.0, 10.0, 0.1],
    ["gpt-6.1-terra", 1.0, 5.0, 0.05],
    ["gpt-6.1-sol", 2.0, 10.0, 0.1],
    ["gpt-6-astra", 10.0, 50.0, 1.0],
    ["gpt-6-sol", 2.0, 10.0, 0.1],
    ["gpt-6-luna", 1.0, 5.0, 0.05],
    ["gpt-5.6-sol", 2.0, 10.0, 0.1],
    ["gpt-5.6-terra", 1.0, 5.0, 0.05],
    ["gpt-5.6-luna", 1.0, 5.0, 0.05],
    ["gpt-5.5", 5.0, 30.0, 0.5],
    ["gpt-5.4-mini", 0.75, 4.5, 0.075],
    ["gpt-5.4-nano", 0.2, 1.25, 0.02],
    ["gpt-5.4", 2.5, 15.0, 0.25],
    ["gpt-5.3-codex-spark", 1.0, 5.0, 0.1],
    ["gpt-5.3-codex", 1.75, 14.0, 0.175],
    ["gpt-5.3", 2.0, 12.0, 0.2],
    ["gpt-5.2-codex", 1.75, 14.0, 0.175],
    ["gpt-5.2", 1.75, 14.0, 0.175],
    ["gpt-5.1-codex-mini", 0.25, 2.0, 0.025],
    ["gpt-5.1-codex", 1.25, 10.0, 0.125],
    ["gpt-5.1", 1.25, 10.0, 0.125],
    ["gpt-5-codex", 1.25, 10.0, 0.125],
    ["gpt-5-mini", 0.25, 2.0, 0.025],
    ["gpt-5-nano", 0.05, 0.4, 0.005],
    ["gpt-5", 1.25, 10.0, 0.125],
    ["o4-mini", 1.1, 4.4, 0.275],
    ["o3-mini", 1.1, 4.4, 0.55],
    ["o3", 2.0, 8.0, 0.5],
    ["gpt-4.1-nano", 0.1, 0.4, 0.025],
    ["gpt-4.1-mini", 0.4, 1.6, 0.1],
    ["gpt-4.1", 2.0, 8.0, 0.5],
    ["gpt-4o-mini", 0.15, 0.6, 0.075],
    ["gpt-4o", 2.5, 10.0, 1.25],
  ] as RateTuple[]
).sort((a, b) => b[0].length - a[0].length);

const GEMINI_RATES: ReadonlyArray<RateTuple> = (
  [
    ["gemini-4-neon", 3.0, 15.0, 0.15],
    ["gemini-4-helium", 1.5, 7.5, 0.075],
    ["gemini-4-hydrogen", 1.5, 7.5, 0.075],
    ["gemini-4-argon", 1.25, 10.0, 0.125],
    ["gemini-4-carbon", 4, 20, 0.2],
    ["gemini-pro-agent", 1.25, 10.0, 0.125],
    ["gemini-3.8-pro", 1.25, 10.0, 0.125],
    ["gemini-3.7-pro", 1.25, 10.0, 0.125],
    ["gemini-3.6-pro", 1.25, 10.0, 0.125],
    ["gemini-3.5-pro", 1.25, 10.0, 0.125],
    ["gemini-3.1-pro", 2.0, 12.0, 0.2],
    ["gemini-3-pro", 1.25, 10.0, 0.125],
    ["gemini-2.5-pro", 1.25, 10.0, 0.125],
    ["gemini-3.8-flash-lite", 0.1, 0.4, 0.01],
    ["gemini-3-flash-lite", 0.1, 0.4, 0.01],
    ["gemini-2.5-flash-lite", 0.1, 0.4, 0.01],
    ["gemini-3.8-flash", 0.75, 3.75, 0.075],
    ["gemini-3.7-flash", 0.3, 2.5, 0.03],
    ["gemini-3.6-flash", 0.3, 2.5, 0.03],
    ["gemini-3-flash", 0.5, 3, 0.05],
    ["gemini-2.5-flash", 0.3, 2.5, 0.03],
  ] as RateTuple[]
).sort((a, b) => b[0].length - a[0].length);

const OPENAI_LONG_INPUT_THRESHOLD = 272_000;
const CLAUDE_HAIKU55_LONG_THRESHOLD = 100_000;
const GEMINI_PRO_LONG_THRESHOLD = 200_000;

function normalizeModelName(raw: string): string {
  return (
    String(raw || "")
      .trim()
      .toLowerCase()
      .replace(/^openai\//, "")
      .replace(/^anthropic\//, "")
      .replace(/^google\//, "")
      // Strip known context window tags like `[1m]`, `[200k]` used by T3 ClaudeModelCatalog
      .replace(/\[(?:1m|200k|256k|512k|2m)\]/gi, "")
      .replace(/(?:-\d{8}|-\d{4}-\d{2}-\d{2}|-latest|-preview)$/g, "")
      .trim()
  );
}

function matchesExactOrEffortSuffix(norm: string, prefix: string): boolean {
  if (norm === prefix) return true;
  if (!norm.startsWith(prefix + "-") && !norm.startsWith(prefix + "@")) return false;
  const tail = norm.slice(prefix.length + 1);
  // Allow only known non-pricing suffixes (dates, reasoning effort, thinking/tiered tags) — NEVER match `-mini`/`-nano`/`-unknown` to base!
  return /^(?:(?:tiered-)?(?:low|medium|high|xhigh|max|ultra|minimal|none)|tiered|thinking|fast|orchestrator|v\d+(?:\.\d+)?|\d{4,8})$/.test(
    tail,
  );
}

export function resolveModelRateTier(
  engine: AgentEngineKind | string,
  model: string,
  promptTokens: number,
): ModelRateTier {
  const tier = lookupTier(engine, model, promptTokens);
  const source = tier.priced ? (tier.pricingSource ?? "exact") : "unknown";
  return { ...tier, pricingSource: source, rateVersion: RATE_VERSION };
}

function lookupTier(
  engine: AgentEngineKind | string,
  model: string,
  promptTokens: number,
): Omit<ModelRateTier, "pricingSource" | "rateVersion"> & { pricingSource?: PricingSource } {
  const norm = normalizeModelName(model);
  const prompt = Math.max(0, Math.floor(promptTokens || 0));

  // 1. Claude models (exact/effort match FIRST, then apply long-context tier for matched model!)
  if (norm.startsWith("claude") || (engine === "claude" && norm)) {
    for (const [prefix, inp, out, cache] of CLAUDE_RATES) {
      if (matchesExactOrEffortSuffix(norm, prefix)) {
        if (
          (prefix === "claude-haiku-5-5" || prefix === "claude-haiku-5-6") &&
          prompt > CLAUDE_HAIKU55_LONG_THRESHOLD
        ) {
          return {
            inputPerM: 0.5,
            outputPerM: 2.5,
            cachedPerM: 0.05,
            longContext: true,
            priced: true,
            matchedPrefix: prefix,
          };
        }
        return {
          inputPerM: inp,
          outputPerM: out,
          cachedPerM: cache,
          longContext: false,
          priced: true,
          matchedPrefix: prefix,
        };
      }
    }
    // Numeric minor-version fallback within Claude 5.x/6.x families (e.g. claude-opus-5-7 -> opus-5-6 tier);
    // strictly requires numeric minor version so unknown text suffixes (like `-unknown`) remain unpriced!
    const claudeFamily =
      /^claude-(opus|sonnet|haiku|fable|mythos)-([5-9])-\d+(?:-(?:low|medium|high|xhigh|max|fast|thinking|\d{8}))?$/.exec(
        norm,
      );
    if (claudeFamily) {
      const fam = claudeFamily[1]!;
      if (fam === "opus") {
        return {
          inputPerM: 4.0,
          outputPerM: 20.0,
          cachedPerM: 0.2,
          longContext: false,
          priced: true,
          pricingSource: "inferred",
          matchedPrefix: "claude-opus-5-6",
        };
      }
      if (fam === "sonnet") {
        return {
          inputPerM: 2.0,
          outputPerM: 10.0,
          cachedPerM: 0.1,
          longContext: false,
          priced: true,
          pricingSource: "inferred",
          matchedPrefix: "claude-sonnet-5-6",
        };
      }
      if (fam === "haiku") {
        if (prompt > CLAUDE_HAIKU55_LONG_THRESHOLD) {
          return {
            inputPerM: 0.5,
            outputPerM: 2.5,
            cachedPerM: 0.05,
            longContext: true,
            priced: true,
            pricingSource: "inferred",
            matchedPrefix: "claude-haiku-5-6",
          };
        }
        return {
          inputPerM: 0.1,
          outputPerM: 0.5,
          cachedPerM: 0.01,
          longContext: false,
          priced: true,
          pricingSource: "inferred",
          matchedPrefix: "claude-haiku-5-6",
        };
      }
      return {
        inputPerM: 8.0,
        outputPerM: 40.0,
        cachedPerM: 0.2,
        longContext: false,
        priced: true,
        pricingSource: "inferred",
        matchedPrefix: "claude-fable-5-2",
      };
    }
    // Exact shorthand aliases only (e.g. "opus", "sonnet", "haiku", "claude-opus")
    if (norm === "opus" || norm === "claude-opus") {
      return {
        inputPerM: 5.0,
        outputPerM: 25.0,
        cachedPerM: 0.5,
        longContext: false,
        priced: true,
        matchedPrefix: "claude-opus",
      };
    }
    if (norm === "sonnet" || norm === "claude-sonnet") {
      return {
        inputPerM: 3.0,
        outputPerM: 15.0,
        cachedPerM: 0.3,
        longContext: false,
        priced: true,
        matchedPrefix: "claude-sonnet",
      };
    }
    if (norm === "haiku" || norm === "claude-haiku") {
      return {
        inputPerM: 1.0,
        outputPerM: 5.0,
        cachedPerM: 0.1,
        longContext: false,
        priced: true,
        matchedPrefix: "claude-haiku",
      };
    }
  }

  // 2. OpenAI / Codex models (strict exact/date/effort match — never misprice `-mini`/`-nano` as base!)
  if (
    engine === "codex" ||
    norm.startsWith("gpt-") ||
    norm.startsWith("o3") ||
    norm.startsWith("o4") ||
    norm.includes("codex")
  ) {
    for (const [prefix, inp, out, cache] of OPENAI_RATES) {
      if (matchesExactOrEffortSuffix(norm, prefix)) {
        // P1-14: Apply >272K long-context tier to GPT-5.4 / GPT-5.5 / GPT-6.x models (not only gpt-6 prefix!)
        const supportsLongTier =
          prefix.startsWith("gpt-6") || prefix === "gpt-5.5" || prefix === "gpt-5.4";
        const isLong = prompt > OPENAI_LONG_INPUT_THRESHOLD && supportsLongTier;
        return {
          inputPerM: isLong ? inp * 2 : inp,
          outputPerM: isLong ? out * 1.5 : out,
          cachedPerM: isLong ? cache * 2 : cache,
          longContext: isLong,
          priced: true,
          matchedPrefix: prefix,
        };
      }
    }
  }

  // 3. Gemini / Antigravity models
  if (
    engine === "agy" ||
    norm.startsWith("gemini") ||
    norm.includes("neon") ||
    norm.includes("helium") ||
    norm.includes("carbon") ||
    norm.includes("hydrogen")
  ) {
    const collapsed = norm
      .replace(/\s*\([^)]*\)\s*/g, "")
      .trim()
      .replace(/[\s_]+/g, "-")
      .replace(/^(?:models\/)?(?:orchestrator-)?gemini-/, "gemini-")
      .replace(/^gemini-(?:4-)?(neon|carbon|argon|helium|hydrogen)(?=-|$)/, "gemini-4-$1")
      .replace(/^gemini-3-8-/, "gemini-3.8-")
      .replace(/-(?:preview|orchestrator)(?=-|$)/g, "");
    for (const [prefix, inp, out, cache] of GEMINI_RATES) {
      if (matchesExactOrEffortSuffix(collapsed, prefix)) {
        // Gemini 2.5/3.x Pro has a >200K long-context multiplier; Gemini 4 Neon/Helium/Hydrogen are flat-rate per ledger!
        const isLegacyPro = prefix.includes("pro");
        const isLong = isLegacyPro && prompt > GEMINI_PRO_LONG_THRESHOLD;
        return {
          inputPerM: isLong ? inp * 2 : inp,
          outputPerM: isLong ? out * 1.5 : out,
          cachedPerM: isLong ? cache * 2 : cache,
          longContext: isLong,
          priced: true,
          matchedPrefix: prefix,
        };
      }
    }
  }

  return {
    inputPerM: 0,
    outputPerM: 0,
    cachedPerM: 0,
    longContext: false,
    priced: false,
    matchedPrefix: "",
  };
}

function priceSingleModelRecord(input: {
  engine: AgentEngineKind | string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens?: number;
  cacheWrite1hTokens?: number;
  contextTokens?: number;
}): RequestCostBreakdown {
  const rawIn = Math.max(0, Math.floor(input.inputTokens || 0));
  const rawOut = Math.max(0, Math.floor(input.outputTokens || 0));
  const cached = Math.min(rawIn, Math.max(0, Math.floor(input.cachedTokens || 0)));
  const maxRemainingAfterRead = Math.max(0, rawIn - cached);
  const cacheWrite = Math.min(
    maxRemainingAfterRead,
    Math.max(0, Math.floor(input.cacheWriteTokens || 0)),
  );
  const cacheWrite1h = Math.min(cacheWrite, Math.max(0, Math.floor(input.cacheWrite1hTokens || 0)));
  const cacheWrite5m = Math.max(0, cacheWrite - cacheWrite1h);
  const uncachedIn = Math.max(0, rawIn - cached - cacheWrite);
  const promptTokens =
    typeof input.contextTokens === "number" &&
    Number.isFinite(input.contextTokens) &&
    input.contextTokens > 0
      ? Math.floor(input.contextTokens)
      : 0; // An aggregate input count is never evidence of a single long-context call.

  const tier = resolveModelRateTier(input.engine, input.model, promptTokens);
  if (!tier.priced) {
    return {
      priced: false,
      pricingSource: "unknown",
      rateVersion: RATE_VERSION,
      longContext: false,
      rateInputPerM: 0,
      rateOutputPerM: 0,
      rateCachedPerM: 0,
      rateCacheWritePerM: 0,
      uncachedInputTokens: uncachedIn,
      cachedTokens: cached,
      cacheWriteTokens: cacheWrite,
      outputTokens: rawOut,
      inputCostUsd: 0,
      cachedCostUsd: 0,
      cacheWriteCostUsd: 0,
      outputCostUsd: 0,
      totalCostUsd: 0,
      savedCostUsd: 0,
      grossCostUsd: 0,
    };
  }

  // Anthropic bills 5-minute ephemeral cache writes at 1.25x input and 1-hour ephemeral cache writes at 2.0x input;
  // other providers bill cache writes at 1.0x input.
  const isClaude = input.engine === "claude" || tier.matchedPrefix.startsWith("claude");
  const rateCacheWrite5mPerM = isClaude ? tier.inputPerM * 1.25 : tier.inputPerM;
  const rateCacheWrite1hPerM = isClaude ? tier.inputPerM * 2.0 : tier.inputPerM;
  const rateCacheWritePerM =
    cacheWrite > 0
      ? (cacheWrite5m * rateCacheWrite5mPerM + cacheWrite1h * rateCacheWrite1hPerM) / cacheWrite
      : rateCacheWrite5mPerM;

  const m = 1e-6;
  const inputCostUsd = uncachedIn * tier.inputPerM * m;
  const cachedCostUsd = cached * tier.cachedPerM * m;
  const cacheWriteCostUsd =
    (cacheWrite5m * rateCacheWrite5mPerM + cacheWrite1h * rateCacheWrite1hPerM) * m;
  const outputCostUsd = rawOut * tier.outputPerM * m;
  const totalCostUsd = inputCostUsd + cachedCostUsd + cacheWriteCostUsd + outputCostUsd;
  // P2-11: Uncached baseline bills ALL logical input tokens at standard input rate + output (never includes cache-write premium!);
  // net savedCostUsd = grossCostUsd - totalCostUsd (can be negative when cache write surcharge exceeds read savings).
  const grossCostUsd = rawIn * tier.inputPerM * m + outputCostUsd;
  const savedCostUsd = grossCostUsd - totalCostUsd;

  return {
    priced: true,
    pricingSource: tier.pricingSource,
    rateVersion: RATE_VERSION,
    longContext: tier.longContext,
    rateInputPerM: tier.inputPerM,
    rateOutputPerM: tier.outputPerM,
    rateCachedPerM: tier.cachedPerM,
    rateCacheWritePerM,
    uncachedInputTokens: uncachedIn,
    cachedTokens: cached,
    cacheWriteTokens: cacheWrite,
    outputTokens: rawOut,
    inputCostUsd,
    cachedCostUsd,
    cacheWriteCostUsd,
    outputCostUsd,
    totalCostUsd,
    savedCostUsd,
    grossCostUsd,
  };
}

/**
 * P1-08 + P1-R2-07: Propagates top-level `cacheWrite1hTokens` into `modelUsageBreakdown` items when
 * one or more sub-models omitted per-model 1h ephemeral cache-write breakdown.
 * Distinguishes explicit `0` (`typeof p.cacheWrite1hTokens === "number"`) from missing (`undefined`):
 * subtracts the sum of explicitly declared sub-model 1h writes from `topLevelCacheWrite1h`, then
 * allocates the remaining 1h balance ONLY across sub-models that omitted `cacheWrite1hTokens`.
 * Returns `null` if unassigned 1h writes remain with no missing sub-model cacheWrite capacity
 * (so caller falls back to top-level pricing).
 */
export function inheritTopLevelCacheWrite1h(
  breakdown: ReadonlyArray<ModelUsageBreakdownItem>,
  topLevelCacheWrite1h: number,
): ModelUsageBreakdownItem[] | null {
  const top1h = Math.max(0, Math.floor(topLevelCacheWrite1h || 0));
  if (breakdown.length === 0) {
    return [];
  }
  if (top1h <= 0) {
    return breakdown.map((p) => ({ ...p }));
  }

  const mutable = breakdown.map((p) => {
    const cacheWriteTokens = Math.max(0, Math.floor(p.cacheWriteTokens ?? 0));
    const hasExplicit5m =
      typeof p.cacheWrite5mTokens === "number" && Number.isFinite(p.cacheWrite5mTokens);
    const cacheWrite5mTokens = hasExplicit5m
      ? Math.min(cacheWriteTokens, Math.max(0, Math.floor(p.cacheWrite5mTokens!)))
      : 0;
    const hasExplicit1h =
      typeof p.cacheWrite1hTokens === "number" && Number.isFinite(p.cacheWrite1hTokens);
    const cacheWrite1hTokens = hasExplicit1h
      ? Math.min(cacheWriteTokens, Math.max(0, Math.floor(p.cacheWrite1hTokens!)))
      : 0;
    // P1-R4-02: Capacity explicitly claimed by 5m TTL MUST be excluded from unassigned 1h balance allocation!
    const maxAllocatable1h = hasExplicit1h
      ? cacheWrite1hTokens
      : Math.max(0, cacheWriteTokens - cacheWrite5mTokens);
    return {
      model: p.model,
      inputTokens: p.inputTokens,
      outputTokens: p.outputTokens,
      cachedTokens: p.cachedTokens,
      cacheWriteTokens,
      cacheWrite5mTokens,
      hasExplicit5m,
      cacheWrite1hTokens,
      hasExplicit1h,
      maxAllocatable1h,
      ...(p.contextTokens !== undefined ? { contextTokens: p.contextTokens } : {}),
    };
  });

  const explicitSum = mutable.reduce(
    (acc, p) => acc + (p.hasExplicit1h ? p.cacheWrite1hTokens : 0),
    0,
  );
  const remaining1h = Math.max(0, top1h - explicitSum);

  if (remaining1h > 0) {
    const missingWithCap = mutable.filter((p) => !p.hasExplicit1h && p.maxAllocatable1h > 0);
    const sumMissingCap = missingWithCap.reduce((acc, p) => acc + p.maxAllocatable1h, 0);
    if (missingWithCap.length === 0 || sumMissingCap <= 0 || sumMissingCap < remaining1h) {
      // Unassigned 1h cache writes remain without sufficient eligible (non-5m) sub-model capacity -> preserve top-level pricing!
      return null;
    }

    if (missingWithCap.length === 1) {
      missingWithCap[0]!.cacheWrite1hTokens = Math.min(
        missingWithCap[0]!.maxAllocatable1h,
        remaining1h,
      );
    } else {
      const toDistribute = Math.min(sumMissingCap, remaining1h);
      let remaining = toDistribute;
      const shares = missingWithCap.map((p) => {
        const exact = (toDistribute * p.maxAllocatable1h) / sumMissingCap;
        const floored = Math.min(p.maxAllocatable1h, Math.floor(exact));
        return { part: p, floored, frac: exact - floored };
      });
      for (const s of shares) {
        s.part.cacheWrite1hTokens = s.floored;
        remaining -= s.floored;
      }
      shares.sort((a, b) => b.frac - a.frac);
      for (const s of shares) {
        if (remaining <= 0) break;
        if (s.part.cacheWrite1hTokens < s.part.maxAllocatable1h) {
          s.part.cacheWrite1hTokens += 1;
          remaining -= 1;
        }
      }
    }
  }

  return mutable.map((p) => ({
    model: p.model,
    inputTokens: p.inputTokens,
    outputTokens: p.outputTokens,
    cachedTokens: p.cachedTokens,
    ...(p.cacheWriteTokens > 0 ? { cacheWriteTokens: p.cacheWriteTokens } : {}),
    ...(p.hasExplicit5m ? { cacheWrite5mTokens: p.cacheWrite5mTokens } : {}),
    ...(p.cacheWrite1hTokens > 0 || p.hasExplicit1h
      ? { cacheWrite1hTokens: p.cacheWrite1hTokens }
      : {}),
    ...(p.contextTokens !== undefined ? { contextTokens: p.contextTokens } : {}),
  }));
}

/** Partition by the actual context of each call; never infer a long tier from the turn sum. */
export function withCallPricing(
  engine: AgentEngineKind,
  totals: readonly ModelUsageBreakdownItem[],
  calls: readonly ModelUsageBreakdownItem[],
): ModelUsageBreakdownItem[] {
  const grouped = new Map<string, ModelUsageBreakdownItem>();
  const merge = (left: ModelUsageBreakdownItem, right: ModelUsageBreakdownItem) => ({
    model: left.model,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cachedTokens: left.cachedTokens + right.cachedTokens,
    cacheWriteTokens: (left.cacheWriteTokens ?? 0) + (right.cacheWriteTokens ?? 0),
    cacheWrite1hTokens: (left.cacheWrite1hTokens ?? 0) + (right.cacheWrite1hTokens ?? 0),
    contextTokens: Math.max(left.contextTokens ?? 0, right.contextTokens ?? 0),
  });
  for (const part of totals) {
    const former = grouped.get(part.model);
    grouped.set(part.model, former ? merge(former, part) : part);
  }
  const result: ModelUsageBreakdownItem[] = [];
  for (const [model, total] of grouped) {
    const buckets = new Map<boolean, ModelUsageBreakdownItem>();
    for (const call of calls) {
      if (call.model !== model || !call.contextTokens) continue;
      const long = resolveModelRateTier(engine, model, call.contextTokens).longContext;
      const former = buckets.get(long);
      buckets.set(long, former ? merge(former, call) : call);
    }
    if (!buckets.size) {
      result.push(total);
      continue;
    }
    const rows = [...buckets.values()];
    const measured = rows.reduce(merge);
    if (rows.length === 1 && measured.inputTokens === total.inputTokens) {
      const priced = { ...total };
      if (measured.contextTokens !== undefined) priced.contextTokens = measured.contextTokens;
      else delete priced.contextTokens;
      result.push(priced);
      continue;
    }
    const cacheWriteTokens = (total.cacheWriteTokens ?? 0) - (measured.cacheWriteTokens ?? 0);
    const cacheWrite1hTokens = (total.cacheWrite1hTokens ?? 0) - (measured.cacheWrite1hTokens ?? 0);
    const inputTokens = total.inputTokens - measured.inputTokens;
    const outputTokens = total.outputTokens - measured.outputTokens;
    const cachedTokens = total.cachedTokens - measured.cachedTokens;
    if (
      inputTokens < cachedTokens + cacheWriteTokens ||
      outputTokens < 0 ||
      cachedTokens < 0 ||
      cacheWriteTokens < cacheWrite1hTokens ||
      cacheWrite1hTokens < 0
    ) {
      result.push(total);
      continue;
    }
    result.push(...rows);
    if (inputTokens || outputTokens) {
      // Unobserved internal calls have no context measurement.
      result.push({
        model,
        inputTokens,
        outputTokens,
        cachedTokens,
        cacheWriteTokens,
        cacheWrite1hTokens,
      });
    }
  }
  return result;
}

export interface ParsedClaudeResultUsage {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheWrite1hTokens: number;
  readonly totalTokens: number;
  readonly modelUsageBreakdown?: ModelUsageBreakdownItem[];
  readonly isAllZeroPlaceholder: boolean;
}

/**
 * P1-07 + P1-08 + P1-R2-06 + P1-R2-07: Shared pure parser for Claude Code `type: "result"` usage frames,
 * used identically by both Claude proxy mode (`server.ts`) and ordinary `ClaudeCodeRunner` (`claudeRunner.ts`).
 * Resolves input/output/cacheRead/cacheWrite/cacheWrite1h PER-FIELD (top-level usage -> modelUsage aggregate
 * -> streaming fallback), preserves explicit zero values, passes top-level cache tokens through to single-model
 * breakdowns missing cache fields, and distributes remaining 1h cache writes cleanly across missing sub-models.
 */
export function parseClaudeResultUsage(
  obj: Record<string, unknown>,
  fallbackTurnUsage?: {
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    cacheWriteTokens?: number;
    cacheWrite1hTokens?: number;
  },
): ParsedClaudeResultUsage {
  const readFinite = (
    rec: Record<string, unknown> | null | undefined,
    ...keys: string[]
  ): { present: boolean; value: number } => {
    if (!rec) return { present: false, value: 0 };
    for (const k of keys) {
      if (
        Object.prototype.hasOwnProperty.call(rec, k) &&
        typeof rec[k] === "number" &&
        Number.isFinite(rec[k])
      ) {
        return { present: true, value: Math.max(0, Math.floor(rec[k] as number)) };
      }
    }
    return { present: false, value: 0 };
  };

  const usage = (obj.usage && typeof obj.usage === "object" ? obj.usage : null) as Record<
    string,
    unknown
  > | null;
  const modelUsage =
    obj.modelUsage && typeof obj.modelUsage === "object"
      ? (obj.modelUsage as Record<string, Record<string, unknown>>)
      : null;

  const uIn = readFinite(usage, "input_tokens", "inputTokens");
  const uOut = readFinite(usage, "output_tokens", "outputTokens");
  const uRead = readFinite(usage, "cache_read_input_tokens", "cached_tokens");
  const uCreate = readFinite(usage, "cache_creation_input_tokens");
  const usageCacheCreation =
    usage?.cache_creation && typeof usage.cache_creation === "object"
      ? (usage.cache_creation as Record<string, unknown>)
      : usage?.cacheCreation && typeof usage.cacheCreation === "object"
        ? (usage.cacheCreation as Record<string, unknown>)
        : null;
  const uCreate5mNested = readFinite(
    usageCacheCreation,
    "ephemeral_5m_input_tokens",
    "ephemeral5mInputTokens",
  );
  const uCreate5mFlat = readFinite(
    usage,
    "cache_creation_ephemeral_5m_input_tokens",
    "cacheCreationEphemeral5mInputTokens",
  );
  const uCreate5m = uCreate5mNested.present ? uCreate5mNested : uCreate5mFlat;
  const uCreate1hNested = readFinite(
    usageCacheCreation,
    "ephemeral_1h_input_tokens",
    "ephemeral1hInputTokens",
  );
  const uCreate1hFlat = readFinite(
    usage,
    "cache_creation_ephemeral_1h_input_tokens",
    "cacheCreationEphemeral1hInputTokens",
  );
  const uCreate1h = uCreate1hNested.present ? uCreate1hNested : uCreate1hFlat;
  const uHasSplitWrite = uCreate5m.present || uCreate1h.present;
  const uKnownSplitWrite = uCreate5m.value + uCreate1h.value;

  let model = fallbackTurnUsage?.model?.trim() || "";
  interface ParsedModelEntry {
    model: string;
    inBase: number;
    outputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    cacheWrite5mTokens: number;
    cacheWrite1hTokens: number;
    hasIn: boolean;
    hasOut: boolean;
    hasRead: boolean;
    hasCreate: boolean;
    hasCreate5m: boolean;
    hasCreate1h: boolean;
  }
  const parsedModelEntries: ParsedModelEntry[] = [];
  let sumMuIn = 0;
  let sumMuOut = 0;
  let sumMuRead = 0;
  let sumMuCreateEff = 0;
  let sumMuCreate5m = 0;
  let sumMuCreate1h = 0;
  let muHasIn = false;
  let muHasOut = false;
  let muHasRead = false;
  let muHasCreate = false;
  let muHasCreate5m = false;
  let muHasCreate1h = false;

  if (modelUsage) {
    const modelNames = Object.keys(modelUsage).sort();
    if (!model && modelNames.length > 0) model = modelNames[0]!;
    for (const mName of modelNames) {
      const m = modelUsage[mName];
      if (!m || typeof m !== "object") continue;
      const miObj = readFinite(m, "inputTokens", "input_tokens");
      const moObj = readFinite(m, "outputTokens", "output_tokens");
      const mrObj = readFinite(m, "cacheReadInputTokens", "cache_read_input_tokens");
      const mcObj = readFinite(m, "cacheCreationInputTokens", "cache_creation_input_tokens");
      const mNested =
        m.cache_creation && typeof m.cache_creation === "object"
          ? (m.cache_creation as Record<string, unknown>)
          : m.cacheCreation && typeof m.cacheCreation === "object"
            ? (m.cacheCreation as Record<string, unknown>)
            : null;
      const mc5mFlat = readFinite(
        m,
        "cacheCreationEphemeral5mInputTokens",
        "cache_creation_ephemeral_5m_input_tokens",
      );
      const mc5mNested = readFinite(mNested, "ephemeral_5m_input_tokens", "ephemeral5mInputTokens");
      const mc5mObj = mc5mFlat.present ? mc5mFlat : mc5mNested;
      const mc1hFlat = readFinite(
        m,
        "cacheCreationEphemeral1hInputTokens",
        "cache_creation_ephemeral_1h_input_tokens",
      );
      const mc1hNested = readFinite(mNested, "ephemeral_1h_input_tokens", "ephemeral1hInputTokens");
      const mc1hObj = mc1hFlat.present ? mc1hFlat : mc1hNested;
      const mi = miObj.value;
      const mo = moObj.value;
      const mr = mrObj.value;
      const rawMc5m = mc5mObj.value;
      const rawMc1h = mc1hObj.value;
      const splitFloor = rawMc5m + rawMc1h;
      const hasExactCreate = mcObj.present || (mc5mObj.present && mc1hObj.present);
      const mEffWrite = mcObj.present ? Math.max(mcObj.value, splitFloor) : splitFloor;
      const clampedMc1hForSum = mcObj.present ? Math.min(mEffWrite, rawMc1h) : rawMc1h;
      if (miObj.present) muHasIn = true;
      if (moObj.present) muHasOut = true;
      if (mrObj.present) muHasRead = true;
      if (hasExactCreate) muHasCreate = true;
      if (mc5mObj.present) muHasCreate5m = true;
      if (mc1hObj.present) muHasCreate1h = true;
      sumMuIn += mi;
      sumMuOut += mo;
      sumMuRead += mr;
      sumMuCreateEff += mEffWrite;
      sumMuCreate5m += rawMc5m;
      sumMuCreate1h += clampedMc1hForSum;
      parsedModelEntries.push({
        model: mName,
        inBase: mi,
        outputTokens: mo,
        cachedTokens: mr,
        cacheWriteTokens: mEffWrite,
        cacheWrite5mTokens: rawMc5m,
        cacheWrite1hTokens: rawMc1h,
        hasIn: miObj.present,
        hasOut: moObj.present,
        hasRead: mrObj.present,
        hasCreate: hasExactCreate,
        hasCreate5m: mc5mObj.present,
        hasCreate1h: mc1hObj.present,
      });
    }
  }

  const muHasAnyWriteInfo = muHasCreate || muHasCreate5m || muHasCreate1h;
  const topLevelAllZero =
    uIn.value === 0 &&
    uOut.value === 0 &&
    uRead.value === 0 &&
    uCreate.value === 0 &&
    uCreate5m.value === 0 &&
    uCreate1h.value === 0;
  const muHasPositive =
    sumMuIn > 0 ||
    sumMuOut > 0 ||
    sumMuRead > 0 ||
    sumMuCreateEff > 0 ||
    sumMuCreate5m > 0 ||
    sumMuCreate1h > 0;
  const isAllZeroPlaceholder = topLevelAllZero && !muHasPositive;

  const fbInTotal = Math.max(0, Math.floor(fallbackTurnUsage?.inputTokens ?? 0));
  const fbOut = Math.max(0, Math.floor(fallbackTurnUsage?.outputTokens ?? 0));
  const fbCached = Math.max(0, Math.floor(fallbackTurnUsage?.cachedTokens ?? 0));
  const fbCacheWrite = Math.max(0, Math.floor(fallbackTurnUsage?.cacheWriteTokens ?? 0));
  const fbCacheWrite1h = Math.max(0, Math.floor(fallbackTurnUsage?.cacheWrite1hTokens ?? 0));
  const fbInBase = Math.max(0, fbInTotal - fbCached - fbCacheWrite);

  let finalInBase: number;
  let finalOut: number;
  let finalCached: number;
  let finalCacheWrite: number;
  let finalCacheWrite1h: number;
  let resolvedKnown5m = 0;
  let hasResolvedExact5m = false;

  if (isAllZeroPlaceholder) {
    finalInBase = fbInBase;
    finalOut = fbOut;
    finalCached = fbCached;
    finalCacheWrite = fbCacheWrite;
    finalCacheWrite1h = Math.min(finalCacheWrite, fbCacheWrite1h);
  } else {
    // P1-R5-04 + P1-R6-01 + P1-R7-04: Unified cross-layer resolution with fixed-point equation propagation
    // across top-level and all sub-model rows:
    //   Horizontal (each row):    total = m5 + m1h
    //   Vertical (each column):   top[col] = sum(models[i][col])
    // Preserve explicit top-level ephemeral 5m/1h constraints (including explicit `0`) whenever valid modelUsage exists!
    const absent = { present: false, value: 0 };
    const effIn = topLevelAllZero ? absent : uIn;
    const effOut = topLevelAllZero ? absent : uOut;
    const effRead = topLevelAllZero ? absent : uRead;
    const effCreate = topLevelAllZero ? absent : uCreate;
    const effCreate5m = uCreate5m;
    const effCreate1h = uCreate1h;
    const effHasSplitWrite = effCreate5m.present || effCreate1h.present;

    finalInBase = effIn.present ? effIn.value : muHasIn ? sumMuIn : fbInBase;
    finalOut = effOut.present ? effOut.value : muHasOut ? sumMuOut : fbOut;
    finalCached = effRead.present ? effRead.value : muHasRead ? sumMuRead : fbCached;

    interface CacheSplitRow {
      total: number | undefined;
      m5: number | undefined;
      m1h: number | undefined;
    }
    const topRow: CacheSplitRow = {
      total: effCreate.present ? effCreate.value : undefined,
      m5: effCreate5m.present ? effCreate5m.value : undefined,
      m1h: effCreate1h.present ? effCreate1h.value : undefined,
    };
    const modelRows: CacheSplitRow[] = parsedModelEntries.map((e) => ({
      total: e.hasCreate ? e.cacheWriteTokens : undefined,
      m5: e.hasCreate5m ? e.cacheWrite5mTokens : undefined,
      m1h: e.hasCreate1h ? e.cacheWrite1hTokens : undefined,
    }));

    const allRows: CacheSplitRow[] = [topRow, ...modelRows];
    const cols: ReadonlyArray<"total" | "m5" | "m1h"> = ["total", "m5", "m1h"];
    let changed = true;
    while (changed) {
      changed = false;
      // 1) Horizontal identity on every row (top + each sub-model): total = m5 + m1h (with non-negative zero rule)
      for (const row of allRows) {
        if (row.total === 0) {
          if (row.m5 === undefined) {
            row.m5 = 0;
            changed = true;
          }
          if (row.m1h === undefined) {
            row.m1h = 0;
            changed = true;
          }
          continue;
        }
        if (row.total === undefined && row.m5 !== undefined && row.m1h !== undefined) {
          row.total = row.m5 + row.m1h;
          changed = true;
        } else if (row.total !== undefined && row.m5 !== undefined && row.m1h === undefined) {
          row.m1h = Math.max(0, row.total - row.m5);
          changed = true;
        } else if (row.total !== undefined && row.m5 === undefined && row.m1h !== undefined) {
          row.m5 = Math.max(0, row.total - row.m1h);
          changed = true;
        }
      }
      // 2) Vertical identity on every column (when sub-models exist): top[col] = sum(models[i][col])
      if (modelRows.length > 0) {
        for (const col of cols) {
          let knownSum = 0;
          const unknownIdx: number[] = [];
          for (let i = 0; i < modelRows.length; i += 1) {
            const v = modelRows[i]![col];
            if (v !== undefined) {
              knownSum += v;
            } else {
              unknownIdx.push(i);
            }
          }
          if (unknownIdx.length === 0) {
            if (topRow[col] === undefined) {
              topRow[col] = knownSum;
              changed = true;
            }
          } else if (topRow[col] !== undefined) {
            if (unknownIdx.length === 1) {
              modelRows[unknownIdx[0]!]![col] = Math.max(0, topRow[col]! - knownSum);
              changed = true;
            } else if (topRow[col] === knownSum) {
              // Exact zero remainder with non-negative token counts uniquely pins all remaining unknown sub-models to 0
              for (const idx of unknownIdx) {
                modelRows[idx]![col] = 0;
              }
              changed = true;
            }
          }
        }
      }
    }

    // Write converged sub-model cache cells back into parsedModelEntries
    let sumModelFloors = 0;
    let sumModel5m = 0;
    let sumModel1h = 0;
    let hasAnyModel5m = false;
    let hasAnyModel1h = false;
    for (let i = 0; i < parsedModelEntries.length; i += 1) {
      const e = parsedModelEntries[i]!;
      const mr = modelRows[i]!;
      const splitFloor = (mr.m5 ?? 0) + (mr.m1h ?? 0);
      e.hasCreate = mr.total !== undefined;
      e.cacheWriteTokens = mr.total !== undefined ? Math.max(mr.total, splitFloor) : splitFloor;
      e.hasCreate5m = mr.m5 !== undefined;
      e.cacheWrite5mTokens = mr.m5 ?? 0;
      e.hasCreate1h = mr.m1h !== undefined;
      e.cacheWrite1hTokens = mr.m1h ?? 0;
      sumModelFloors += e.cacheWriteTokens;
      if (mr.m5 !== undefined) {
        hasAnyModel5m = true;
        sumModel5m += mr.m5;
      }
      if (mr.m1h !== undefined) {
        hasAnyModel1h = true;
        sumModel1h += mr.m1h;
      }
    }

    const known5m =
      topRow.m5 !== undefined
        ? Math.max(topRow.m5, hasAnyModel5m ? sumModel5m : 0)
        : hasAnyModel5m
          ? sumModel5m
          : 0;
    const known1h =
      topRow.m1h !== undefined
        ? Math.max(topRow.m1h, hasAnyModel1h ? sumModel1h : 0)
        : hasAnyModel1h
          ? sumModel1h
          : 0;
    resolvedKnown5m = known5m;
    hasResolvedExact5m = topRow.m5 !== undefined;

    const crossLayerSplitFloor = known5m + known1h;
    const hasAnyWriteSignal = effCreate.present || effHasSplitWrite || muHasAnyWriteInfo;

    if (topRow.total !== undefined) {
      finalCacheWrite = Math.max(topRow.total, crossLayerSplitFloor, sumModelFloors);
    } else if (hasAnyWriteSignal) {
      finalCacheWrite = Math.max(crossLayerSplitFloor, sumModelFloors);
    } else {
      finalCacheWrite = fbCacheWrite;
    }

    let resolved1h: number;
    if (topRow.m1h !== undefined) {
      resolved1h = Math.max(topRow.m1h, hasAnyModel1h ? sumModel1h : 0);
    } else if (hasAnyModel1h) {
      resolved1h = sumModel1h;
    } else if (hasAnyWriteSignal && finalCacheWrite === 0) {
      resolved1h = 0;
    } else if (effCreate5m.present && !effCreate.present && !muHasCreate) {
      resolved1h = 0;
    } else {
      resolved1h = fbCacheWrite1h;
    }
    finalCacheWrite1h = Math.min(finalCacheWrite, resolved1h);
  }

  const finalIn = finalInBase + finalCached + finalCacheWrite;

  // P1-R2-06 + P1-R3-03 + P1-R3-04 + P1-R4-02 + P1-R5-04:
  // Reconcile each base field across sub-models against resolved top-level totals:
  // - For cacheWriteTokens, count each sub-model's known lower bound (explicit 5m + 1h) before computing the remaining gap!
  // - If remainingGap === 0, every sub-model's cacheWriteTokens is already satisfied by its known lower bound.
  // - If exactly 1 sub-model is missing a field, impute its exact remainder `knownFloor + remainingGap`.
  // - If >= 2 sub-models are missing a field and remainingGap > 0, mark breakdown ambiguous so caller falls back to top-level pricing!
  let hasAmbiguousBreakdownGap = false;
  if (parsedModelEntries.length > 0) {
    const reconcileField = (
      topTotal: number,
      getVal: (e: ParsedModelEntry) => number,
      setVal: (e: ParsedModelEntry, v: number) => void,
      getHas: (e: ParsedModelEntry) => boolean,
      setHas: (e: ParsedModelEntry, h: boolean) => void,
    ): void => {
      const missing: ParsedModelEntry[] = [];
      let sumPresent = 0;
      for (const e of parsedModelEntries) {
        if (getHas(e)) {
          sumPresent += getVal(e);
        } else {
          missing.push(e);
        }
      }
      const gap = Math.max(0, topTotal - sumPresent);
      if (missing.length === 1) {
        setVal(missing[0]!, gap);
        setHas(missing[0]!, true);
      } else if (missing.length > 1 && gap > 0) {
        hasAmbiguousBreakdownGap = true;
      }
    };

    reconcileField(
      finalInBase,
      (e) => e.inBase,
      (e, v) => {
        e.inBase = v;
      },
      (e) => e.hasIn,
      (e, h) => {
        e.hasIn = h;
      },
    );
    reconcileField(
      finalOut,
      (e) => e.outputTokens,
      (e, v) => {
        e.outputTokens = v;
      },
      (e) => e.hasOut,
      (e, h) => {
        e.hasOut = h;
      },
    );
    reconcileField(
      finalCached,
      (e) => e.cachedTokens,
      (e, v) => {
        e.cachedTokens = v;
      },
      (e) => e.hasRead,
      (e, h) => {
        e.hasRead = h;
      },
    );

    // P1-R4-02 + P1-R5-04: Floor-aware cacheWriteTokens reconciliation
    {
      const missingWrite: ParsedModelEntry[] = [];
      let sumKnownFloors = 0;
      for (const e of parsedModelEntries) {
        const floor = e.hasCreate
          ? Math.max(e.cacheWriteTokens, e.cacheWrite5mTokens + e.cacheWrite1hTokens)
          : e.cacheWrite5mTokens + e.cacheWrite1hTokens;
        sumKnownFloors += floor;
        if (!e.hasCreate) {
          missingWrite.push(e);
        }
      }
      const remainingWriteGap = Math.max(0, finalCacheWrite - sumKnownFloors);
      if (missingWrite.length === 1) {
        const target = missingWrite[0]!;
        const floor = target.cacheWrite5mTokens + target.cacheWrite1hTokens;
        target.cacheWriteTokens = floor + remainingWriteGap;
        target.hasCreate = true;
      } else if (missingWrite.length > 1) {
        if (remainingWriteGap === 0) {
          for (const e of missingWrite) {
            e.cacheWriteTokens = e.cacheWrite5mTokens + e.cacheWrite1hTokens;
            e.hasCreate = true;
          }
        } else {
          hasAmbiguousBreakdownGap = true;
        }
      }
    }

    // P1-R3-04 + P1-R4-02 + P1-R5-04: Normalize per-model 5m & 1h TTL values cleanly
    for (const e of parsedModelEntries) {
      if (e.hasCreate5m) {
        e.cacheWrite5mTokens = Math.min(e.cacheWriteTokens, e.cacheWrite5mTokens);
      }
      if (e.hasCreate1h) {
        e.cacheWrite1hTokens = Math.min(e.cacheWriteTokens, e.cacheWrite1hTokens);
      } else if (e.hasCreate5m && e.hasCreate) {
        // Explicit 5m + normalized total cacheWriteTokens uniquely determines missing 1h when 5m covers 100% OR single model / positive top 1h!
        if (e.cacheWrite5mTokens >= e.cacheWriteTokens) {
          e.cacheWrite1hTokens = 0;
          e.hasCreate1h = true;
        } else if (parsedModelEntries.length === 1) {
          e.cacheWrite1hTokens = Math.max(0, e.cacheWriteTokens - e.cacheWrite5mTokens);
          e.hasCreate1h = true;
        }
      }
    }
    if (parsedModelEntries.length === 1) {
      const only = parsedModelEntries[0]!;
      if (!only.hasCreate5m && hasResolvedExact5m) {
        only.cacheWrite5mTokens = Math.min(only.cacheWriteTokens, resolvedKnown5m);
        only.hasCreate5m = true;
      }
      if (!only.hasCreate1h) {
        if (finalCacheWrite1h > 0) {
          only.cacheWrite1hTokens = Math.min(only.cacheWriteTokens, finalCacheWrite1h);
          only.hasCreate1h = true;
        } else if (only.hasCreate5m && only.hasCreate) {
          only.cacheWrite1hTokens = Math.max(0, only.cacheWriteTokens - only.cacheWrite5mTokens);
          only.hasCreate1h = true;
        }
      }
    }
  }

  const rawBreakdown: ModelUsageBreakdownItem[] = [];
  for (const e of parsedModelEntries) {
    const mTotalIn = e.inBase + e.cachedTokens + e.cacheWriteTokens;
    if (mTotalIn > 0 || e.outputTokens > 0 || e.cachedTokens > 0 || e.cacheWriteTokens > 0) {
      rawBreakdown.push({
        model: e.model,
        inputTokens: mTotalIn,
        outputTokens: e.outputTokens,
        cachedTokens: e.cachedTokens,
        ...(e.cacheWriteTokens > 0 ? { cacheWriteTokens: e.cacheWriteTokens } : {}),
        ...(e.hasCreate5m
          ? { cacheWrite5mTokens: Math.min(e.cacheWriteTokens, e.cacheWrite5mTokens) }
          : {}),
        ...(e.hasCreate1h
          ? { cacheWrite1hTokens: Math.min(e.cacheWriteTokens, e.cacheWrite1hTokens) }
          : {}),
      });
    }
  }

  let finalBreakdown: ModelUsageBreakdownItem[] | undefined;
  if (rawBreakdown.length > 0 && !hasAmbiguousBreakdownGap) {
    const inherited = inheritTopLevelCacheWrite1h(rawBreakdown, finalCacheWrite1h);
    if (inherited && inherited.length > 0) {
      finalBreakdown = inherited;
    }
  }

  return {
    model,
    inputTokens: finalIn,
    outputTokens: finalOut,
    cachedTokens: finalCached,
    cacheWriteTokens: finalCacheWrite,
    cacheWrite1hTokens: finalCacheWrite1h,
    totalTokens: finalIn + finalOut,
    ...(finalBreakdown ? { modelUsageBreakdown: finalBreakdown } : {}),
    isAllZeroPlaceholder,
  };
}

export function priceUsageRecord(input: {
  engine: AgentEngineKind | string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens?: number;
  /** Optional subset of cacheWriteTokens written at Anthropic's 1-hour ephemeral TTL (2.0x input vs 1.25x for 5m) */
  cacheWrite1hTokens?: number;
  contextTokens?: number;
  /** P1-12: Optional per-model usage breakdown for multi-model turns (e.g. Claude Sonnet + Haiku in one turn) */
  modelUsageBreakdown?: ReadonlyArray<ModelUsageBreakdownItem>;
}): RequestCostBreakdown {
  if (Array.isArray(input.modelUsageBreakdown) && input.modelUsageBreakdown.length > 0) {
    const effectiveBreakdown = inheritTopLevelCacheWrite1h(
      input.modelUsageBreakdown,
      input.cacheWrite1hTokens ?? 0,
    );
    if (!effectiveBreakdown || effectiveBreakdown.length === 0) {
      return priceSingleModelRecord(input);
    }
    let anyPriced = false;
    let allPriced = true;
    let anyLong = false;
    let inferred = false;
    let uncachedInputTokens = 0;
    let cachedTokens = 0;
    let cacheWriteTokens = 0;
    let outputTokens = 0;
    let inputCostUsd = 0;
    let cachedCostUsd = 0;
    let cacheWriteCostUsd = 0;
    let outputCostUsd = 0;
    let totalCostUsd = 0;
    let grossCostUsd = 0;
    let primaryTier: RequestCostBreakdown | null = null;
    for (const part of effectiveBreakdown) {
      const sub = priceSingleModelRecord({
        engine: input.engine,
        model: part.model,
        inputTokens: part.inputTokens,
        outputTokens: part.outputTokens,
        cachedTokens: part.cachedTokens,
        ...(part.cacheWriteTokens !== undefined ? { cacheWriteTokens: part.cacheWriteTokens } : {}),
        ...(part.cacheWrite1hTokens !== undefined
          ? { cacheWrite1hTokens: part.cacheWrite1hTokens }
          : {}),
        ...(part.contextTokens !== undefined ? { contextTokens: part.contextTokens } : {}),
      });
      if (!primaryTier || part.model === input.model) primaryTier = sub;
      if (sub.priced) anyPriced = true;
      else allPriced = false;
      if (sub.longContext) anyLong = true;
      if (sub.pricingSource === "inferred") inferred = true;
      uncachedInputTokens += sub.uncachedInputTokens;
      cachedTokens += sub.cachedTokens;
      cacheWriteTokens += sub.cacheWriteTokens;
      outputTokens += sub.outputTokens;
      inputCostUsd += sub.inputCostUsd;
      cachedCostUsd += sub.cachedCostUsd;
      cacheWriteCostUsd += sub.cacheWriteCostUsd;
      outputCostUsd += sub.outputCostUsd;
      totalCostUsd += sub.totalCostUsd;
      grossCostUsd += sub.grossCostUsd;
    }
    return {
      priced: anyPriced,
      pricingSource: !anyPriced
        ? "unknown"
        : !allPriced
          ? "partial"
          : inferred
            ? "inferred"
            : "exact",
      rateVersion: RATE_VERSION,
      longContext: anyLong,
      rateInputPerM: primaryTier?.rateInputPerM ?? 0,
      rateOutputPerM: primaryTier?.rateOutputPerM ?? 0,
      rateCachedPerM: primaryTier?.rateCachedPerM ?? 0,
      rateCacheWritePerM: primaryTier?.rateCacheWritePerM ?? 0,
      uncachedInputTokens,
      cachedTokens,
      cacheWriteTokens,
      outputTokens,
      inputCostUsd,
      cachedCostUsd,
      cacheWriteCostUsd,
      outputCostUsd,
      totalCostUsd,
      savedCostUsd: grossCostUsd - totalCostUsd,
      grossCostUsd,
    };
  }
  return priceSingleModelRecord(input);
}
