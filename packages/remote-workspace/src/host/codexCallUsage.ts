import { withCallPricing, type ModelUsageBreakdownItem } from "./pricing.ts";

import type { CodexStepTracker } from "./turnPerformance.ts";
export interface CodexCumulativeSnapshot {
  input: number;
  output: number;
  cached: number;
  total: number;
}

type Fields = Record<string, unknown>;
export type CodexCallUsage = Pick<
  ModelUsageBreakdownItem,
  "inputTokens" | "outputTokens" | "cachedTokens" | "contextTokens"
> & { model?: string };

export function deductUsage(
  rows: Array<{ inputTokens: number; outputTokens: number; cachedTokens: number }>,
  amount: Pick<CodexCumulativeSnapshot, "input" | "output" | "cached">,
): void {
  const remaining = {
    inputTokens: amount.input,
    outputTokens: amount.output,
    cachedTokens: amount.cached,
  };
  for (const row of rows) {
    for (const field of ["inputTokens", "outputTokens", "cachedTokens"] as const) {
      const take = Math.min(row[field], remaining[field]);
      row[field] -= take;
      remaining[field] -= take;
    }
  }
}

/** Split the billed envelope by model before grouping measured calls by tier.
 * Only the residual belongs to the primary model. Both live and journal replay
 * use these same per-model totals, even after a signed overlap adjustment. */
export function codexBreakdown(
  total: ModelUsageBreakdownItem,
  parts: readonly ModelUsageBreakdownItem[],
): ModelUsageBreakdownItem[] {
  const primary = { ...total };
  const others: ModelUsageBreakdownItem[] = [];
  for (const part of parts) {
    if (!part.inputTokens && !part.outputTokens && !part.cachedTokens) continue;
    if (part.model === total.model) continue;
    primary.inputTokens -= part.inputTokens;
    primary.outputTokens -= part.outputTokens;
    primary.cachedTokens -= part.cachedTokens;
    others.push(part);
  }
  if (primary.inputTokens < 0 || primary.outputTokens < 0 || primary.cachedTokens < 0) {
    throw new Error("Codex child usage exceeds billed totals");
  }
  const totals =
    primary.inputTokens || primary.outputTokens || !others.length ? [primary, ...others] : others;
  return withCallPricing("codex", totals, parts);
}

export function readNum(obj: Fields | undefined, ...keys: string[]): number {
  if (!obj) return 0;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  }
  return 0;
}

export function codexSnapshot(raw: Fields): CodexCumulativeSnapshot {
  const input = readNum(raw, "inputTokens", "input_tokens");
  const output = readNum(raw, "outputTokens", "output_tokens");
  return {
    input,
    output,
    cached: readNum(raw, "cachedInputTokens", "cached_input_tokens", "cachedTokens"),
    total: Math.max(input + output, readNum(raw, "totalTokens", "total_tokens")),
  };
}

export function subtractSnapshot(current: CodexCumulativeSnapshot, prior: CodexCumulativeSnapshot) {
  return {
    input: Math.max(0, current.input - prior.input),
    output: Math.max(0, current.output - prior.output),
    cached: Math.max(0, current.cached - prior.cached),
    total: Math.max(0, current.total - prior.total),
  };
}

export function attributeStep(
  tracker: CodexStepTracker | undefined,
  thread: string | undefined,
  turn: string | undefined,
  output: number,
  last: Fields | undefined,
  total: Fields | undefined,
) {
  if (!tracker || !thread || !turn || output <= 0) return;
  const lastOutput =
    last && ("outputTokens" in last || "output_tokens" in last)
      ? readNum(last, "outputTokens", "output_tokens")
      : undefined;
  const reasoning =
    last && ("reasoningOutputTokens" in last || "reasoning_output_tokens" in last)
      ? readNum(last, "reasoningOutputTokens", "reasoning_output_tokens")
      : readNum(total, "reasoningOutputTokens", "reasoning_output_tokens");
  return tracker.usage(thread, turn, output, lastOutput, reasoning);
}

interface Observation {
  thread: string;
  childTurnId?: string;
  coordinate?: string;
  usage: CodexCallUsage;
}

/** Keep individual calls separate from the monotone thread watermark. An out-of-order
 * absolute sample can identify the tier of an already billed interval. */
export class CodexCallEvidence {
  private readonly observations: Observation[] = [];
  private readonly seen = new Set<string>();

  private accept(sample: Observation): CodexCallUsage | undefined {
    if (this.observations.length >= 4096) return;
    const { thread, coordinate } = sample;
    if (coordinate !== undefined) {
      const key = JSON.stringify([thread, coordinate]);
      if (this.seen.has(key)) return;
      this.seen.add(key);
    }
    this.observations.push(sample);
    return sample.usage;
  }

  observe(thread: string, last: Fields, total?: Fields): CodexCallUsage | undefined {
    const inputTokens = readNum(last, "inputTokens", "input_tokens");
    if (!inputTokens) return;
    const outputTokens = readNum(last, "outputTokens", "output_tokens");
    const cachedTokens = readNum(last, "cachedInputTokens", "cached_input_tokens", "cachedTokens");
    const coordinate =
      total &&
      [
        readNum(total, "inputTokens", "input_tokens"),
        readNum(total, "outputTokens", "output_tokens"),
      ].join("/");
    return this.accept({
      thread,
      ...(coordinate !== undefined ? { coordinate } : {}),
      usage: { inputTokens, outputTokens, cachedTokens },
    });
  }

  observeChild(
    thread: string,
    model: string | undefined,
    inputTokens: number,
    outputTokens: number,
    cachedTokens: number,
    last?: Fields,
    childTurnId?: string,
  ): CodexCallUsage {
    // Child totals are cumulative across native turns. Bill the actual increment,
    // never the full last call a second time. The latter selects the rate tier.
    const contextTokens = readNum(last, "inputTokens", "input_tokens") || inputTokens;
    const usage = {
      model: model || "unknown",
      inputTokens,
      outputTokens,
      cachedTokens,
      contextTokens,
    };
    this.accept({ thread, ...(childTurnId ? { childTurnId } : {}), usage });
    return usage;
  }

  resolveChildModel(thread: string, childTurnId: string | undefined, model: string) {
    const moves: Array<{ replacesModel: string; pricingCall: CodexCallUsage }> = [];
    for (const sample of this.observations) {
      if (sample.thread !== thread || sample.childTurnId !== childTurnId) continue;
      const usage = sample.usage;
      if (!usage.model || usage.model === model) continue;
      const replacesModel = usage.model;
      usage.model = model;
      if (usage.inputTokens || usage.outputTokens || usage.cachedTokens) {
        moves.push({ replacesModel, pricingCall: { ...usage } });
      }
    }
    return moves;
  }

  deductChild(
    thread: string,
    childTurnId: string | undefined,
    overlap: CodexCumulativeSnapshot,
  ): void {
    const samples = this.observations.filter(
      (row) => row.thread === thread && row.childTurnId === childTurnId && row.usage.model,
    );
    deductUsage(
      samples.map((row) => row.usage),
      overlap,
    );
  }

  absorb(other: CodexCallEvidence, confirmedThread: string): void {
    for (const sample of other.observations) {
      this.accept({ ...sample, thread: sample.thread || confirmedThread });
    }
  }

  breakdown(total: ModelUsageBreakdownItem): ModelUsageBreakdownItem[] {
    const absolute = new Map<string, number>();
    const signature = ({ thread, usage }: Observation) =>
      JSON.stringify([thread, usage.inputTokens, usage.outputTokens, usage.cachedTokens]);
    let excess = -total.inputTokens;
    for (const sample of this.observations) {
      excess += sample.usage.inputTokens;
      if (sample.coordinate !== undefined) {
        const key = signature(sample);
        absolute.set(key, (absolute.get(key) ?? 0) + 1);
      }
    }
    const parts: ModelUsageBreakdownItem[] = [];
    for (const sample of this.observations) {
      // A last-only increment may subsequently acquire an absolute coordinate. Pair
      // duplicates one-for-one only when they exceed the actual billed envelope.
      if (
        !sample.usage.model &&
        sample.coordinate === undefined &&
        excess >= sample.usage.inputTokens
      ) {
        const key = signature(sample);
        const matches = absolute.get(key) ?? 0;
        if (matches) {
          excess -= sample.usage.inputTokens;
          absolute.set(key, matches - 1);
          continue;
        }
      }
      parts.push({
        ...sample.usage,
        model: sample.usage.model ?? total.model,
        contextTokens: sample.usage.contextTokens ?? sample.usage.inputTokens,
      });
    }
    return codexBreakdown(total, parts);
  }
}
