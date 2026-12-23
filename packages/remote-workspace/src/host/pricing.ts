import type { AgentEngineKind } from "../protocol/types.ts";

export interface ModelRateTier {
  readonly inputPerM: number;
  readonly outputPerM: number;
  readonly cachedPerM: number;
  readonly longContext: boolean;
  readonly priced: boolean;
  readonly matchedPrefix: string;
}

export interface RequestCostBreakdown {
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
    ["claude-opus-5-5", 4.0, 20.0, 0.2],
    ["claude-opus-5", 5.0, 25.0, 0.5],
    ["claude-opus-4-8", 5.0, 25.0, 0.5],
    ["claude-opus-4-7", 5.0, 25.0, 0.5],
    ["claude-opus-4-6", 5.0, 25.0, 0.5],
    ["claude-opus-4-5", 5.0, 25.0, 0.5],
    ["claude-opus-4", 15.0, 75.0, 1.5],
    ["claude-sonnet-5-5", 2.0, 10.0, 0.1],
    ["claude-sonnet-5", 2.0, 10.0, 0.2],
    ["claude-sonnet-4-6", 3.0, 15.0, 0.3],
    ["claude-sonnet-4-5", 3.0, 15.0, 0.3],
    ["claude-sonnet-4", 3.0, 15.0, 0.3],
    ["claude-3-7-sonnet", 3.0, 15.0, 0.3],
    ["claude-3-5-sonnet", 3.0, 15.0, 0.3],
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
    ["gpt-5.6-luna", 1.0, 5.0, 0.05],
    ["gpt-5.4-mini", 0.75, 4.5, 0.075],
    ["gpt-5.4-nano", 0.2, 1.25, 0.02],
    ["gpt-5.4", 2.5, 15.0, 0.25],
    ["gpt-5.3-codex", 2.0, 12.0, 0.2],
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
    ["gemini-3.5-pro", 1.25, 10.0, 0.125],
    ["gemini-3.1-pro", 1.25, 10.0, 0.125],
    ["gemini-3-pro", 1.25, 10.0, 0.125],
    ["gemini-2.5-pro", 1.25, 10.0, 0.125],
    ["gemini-3-flash-lite", 0.1, 0.4, 0.01],
    ["gemini-2.5-flash-lite", 0.1, 0.4, 0.01],
    ["gemini-3-flash", 0.3, 2.5, 0.03],
    ["gemini-2.5-flash", 0.3, 2.5, 0.03],
    ["gemini-neon", 1.25, 10.0, 0.125],
    ["gemini-helium", 1.25, 10.0, 0.125],
    ["gemini-carbon", 0.3, 2.5, 0.03],
    ["gemini-hydrogen", 0.1, 0.4, 0.01],
  ] as RateTuple[]
).sort((a, b) => b[0].length - a[0].length);

const OPENAI_LONG_INPUT_THRESHOLD = 272_000;
const CLAUDE_HAIKU55_LONG_THRESHOLD = 100_000;
const GEMINI_PRO_LONG_THRESHOLD = 200_000;

function normalizeModelName(raw: string): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^openai\//, "")
    .replace(/^anthropic\//, "")
    .replace(/^google\//, "")
    // Strip known context window tags like `[1m]`, `[200k]` used by T3 ClaudeModelCatalog
    .replace(/\[(?:1m|200k|256k|512k|2m)\]/gi, "")
    .replace(/(?:-\d{8}|-\d{4}-\d{2}-\d{2}|-latest|-preview)$/g, "")
    .trim();
}

function matchesExactOrEffortSuffix(norm: string, prefix: string): boolean {
  if (norm === prefix) return true;
  if (!norm.startsWith(prefix + "-") && !norm.startsWith(prefix + "@")) return false;
  const tail = norm.slice(prefix.length + 1);
  // Allow only known non-pricing suffixes (dates, reasoning effort, thinking tags) — NEVER match `-mini`/`-nano` to base!
  return /^(?:low|medium|high|xhigh|max|ultra|minimal|none|thinking|fast|v\d+(?:\.\d+)?|\d{4,8})$/.test(tail);
}

export function resolveModelRateTier(
  engine: AgentEngineKind | string,
  model: string,
  promptTokens: number,
): ModelRateTier {
  const norm = normalizeModelName(model);
  const prompt = Math.max(0, Math.floor(promptTokens || 0));

  // 1. Claude models (exact/effort match FIRST, then apply long-context tier for matched model!)
  if (norm.startsWith("claude") || (engine === "claude" && norm)) {
    for (const [prefix, inp, out, cache] of CLAUDE_RATES) {
      if (matchesExactOrEffortSuffix(norm, prefix)) {
        if (prefix === "claude-haiku-5-5" && prompt > CLAUDE_HAIKU55_LONG_THRESHOLD) {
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
    // Exact shorthand aliases only (e.g. "opus", "sonnet", "haiku", "claude-opus")
    if (norm === "opus" || norm === "claude-opus") {
      return { inputPerM: 5.0, outputPerM: 25.0, cachedPerM: 0.5, longContext: false, priced: true, matchedPrefix: "claude-opus" };
    }
    if (norm === "sonnet" || norm === "claude-sonnet") {
      return { inputPerM: 3.0, outputPerM: 15.0, cachedPerM: 0.3, longContext: false, priced: true, matchedPrefix: "claude-sonnet" };
    }
    if (norm === "haiku" || norm === "claude-haiku") {
      return { inputPerM: 1.0, outputPerM: 5.0, cachedPerM: 0.1, longContext: false, priced: true, matchedPrefix: "claude-haiku" };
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
        const isLong = prompt > OPENAI_LONG_INPUT_THRESHOLD && prefix.startsWith("gpt-6");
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
      .replace(/\s+/g, "-");
    for (const [prefix, inp, out, cache] of GEMINI_RATES) {
      if (matchesExactOrEffortSuffix(collapsed, prefix)) {
        const isPro = prefix.includes("pro") || prefix.includes("neon") || prefix.includes("helium");
        const isLong = isPro && prompt > GEMINI_PRO_LONG_THRESHOLD;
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

export function priceUsageRecord(input: {
  engine: AgentEngineKind | string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens?: number;
  contextTokens?: number;
}): RequestCostBreakdown {
  const rawIn = Math.max(0, Math.floor(input.inputTokens || 0));
  const rawOut = Math.max(0, Math.floor(input.outputTokens || 0));
  const cached = Math.min(rawIn, Math.max(0, Math.floor(input.cachedTokens || 0)));
  const maxRemainingAfterRead = Math.max(0, rawIn - cached);
  const cacheWrite = Math.min(maxRemainingAfterRead, Math.max(0, Math.floor(input.cacheWriteTokens || 0)));
  const uncachedIn = Math.max(0, rawIn - cached - cacheWrite);
  const promptTokens =
    typeof input.contextTokens === "number" && Number.isFinite(input.contextTokens) && input.contextTokens > 0
      ? Math.floor(input.contextTokens)
      : rawIn;

  const tier = resolveModelRateTier(input.engine, input.model, promptTokens);
  if (!tier.priced) {
    return {
      priced: false,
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

  // Anthropic 5-minute ephemeral cache write rate is 1.25x base input; other providers bill cache writes at 1x input
  const isClaude = input.engine === "claude" || tier.matchedPrefix.startsWith("claude");
  const rateCacheWritePerM = isClaude ? tier.inputPerM * 1.25 : tier.inputPerM;

  const m = 1e-6;
  const inputCostUsd = uncachedIn * tier.inputPerM * m;
  const cachedCostUsd = cached * tier.cachedPerM * m;
  const cacheWriteCostUsd = cacheWrite * rateCacheWritePerM * m;
  const outputCostUsd = rawOut * tier.outputPerM * m;
  const totalCostUsd = inputCostUsd + cachedCostUsd + cacheWriteCostUsd + outputCostUsd;
  const savedCostUsd = Math.max(0, cached * (tier.inputPerM - tier.cachedPerM) * m);
  const grossCostUsd = totalCostUsd + savedCostUsd;

  return {
    priced: true,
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
