import type { AgentScope, ModelStep } from "../protocol/types.ts";
export type { AgentScope, ModelStep, TimingQuality, TurnEndReason } from "../protocol/types.ts";

export interface RpcTiming {
  startedAtMs: number;
  rpcIntervals: Array<[number, number]>;
  /** P2-05: Tracks start timestamps of currently in-flight RPCs so >500 interval compaction never prematurely settles intervals overlapped by a long RPC */
  activeRpcStarts: Map<string, number>;
  /** P2-09: Accumulated wall-clock duration from earliest merged intervals when >500 disjoint intervals occur */
  settledToolRpcWallMs: number;
}

export interface StepRates {
  p50: number | null;
  p95: number | null;
  peak: number | null;
  validStepCount: number;
}

export function nearestRankIndex(count: number, percentile: number): number {
  return Math.max(0, Math.ceil(count * percentile) - 1);
}

export function nearestRank(sorted: readonly number[], percentile: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[nearestRankIndex(sorted.length, percentile)]!;
}

export function validStep(step: ModelStep): boolean {
  return (
    step.durationMs >= 1000 &&
    step.outputTokens >= 64 &&
    Number.isFinite(step.outputTokens) &&
    Number.isFinite(step.durationMs)
  );
}

export function stepRates(steps: readonly ModelStep[], agent: AgentScope): StepRates {
  const rates = steps
    .filter((step) => step.agent === agent && validStep(step))
    .map((step) => (step.outputTokens * 1000) / step.durationMs)
    .sort((left, right) => left - right);
  return {
    p50: nearestRank(rates, 0.5),
    p95: nearestRank(rates, 0.95),
    peak: rates.at(-1) ?? null,
    validStepCount: rates.length,
  };
}

export function effectiveMs(durationMs: number, rpcWallMs = 0): number {
  return Math.max(0, durationMs - Math.min(durationMs, Math.max(0, rpcWallMs)));
}

function mergeIntervals(intervals: Array<[number, number]>): void {
  intervals.sort((left, right) => left[0] - right[0]);
  let count = 0;
  for (const item of intervals) {
    const previous = intervals[count - 1];
    if (previous && previous[1] >= item[0]) previous[1] = Math.max(item[1], previous[1]);
    else intervals[count++] = item;
  }
  intervals.length = count;
}

export function addRpcInterval(turn: RpcTiming, start: number, end: number): void {
  const intervals = turn.rpcIntervals;
  intervals.push([start, end]);
  mergeIntervals(intervals);
  if (intervals.length <= 500) return;
  // Commit only intervals that no still-open operation can overlap.
  let earliest = Infinity;
  for (const active of turn.activeRpcStarts.values()) earliest = Math.min(earliest, active);
  while (intervals.length > 500 && intervals[0]![1] <= earliest) {
    const [left, right] = intervals.shift()!;
    turn.settledToolRpcWallMs += right - left;
  }
}

export function settleRpcTime(turn: RpcTiming | undefined, now: number) {
  if (!turn) return { toolRpcWallMs: 0, unfinishedRpcCount: 0, unfinishedRpcSumMs: 0 };
  let unfinishedRpcSumMs = 0;
  const unfinishedRpcCount = turn.activeRpcStarts.size;
  for (const start of turn.activeRpcStarts.values()) {
    const left = Math.min(now, Math.max(turn.startedAtMs, start));
    turn.rpcIntervals.push([left, now]);
    unfinishedRpcSumMs += now - left;
  }
  mergeIntervals(turn.rpcIntervals);
  turn.activeRpcStarts.clear();
  const toolRpcWallMs = turn.rpcIntervals.reduce(
    (sum, [left, right]) => sum + Math.max(0, right - left),
    turn.settledToolRpcWallMs,
  );
  return { toolRpcWallMs, unfinishedRpcCount, unfinishedRpcSumMs };
}

type Frame = Record<string, unknown>;
interface Window {
  first?: number;
  last?: number;
  output: number;
  agent: AgentScope;
  model: string;
  closed?: boolean;
}

function mark(window: Window, at: number): void {
  window.first ??= at;
  window.last = at;
}

function sample(window: Window): ModelStep | undefined {
  if (!window.closed || window.first === undefined || window.last === undefined) return;
  const step = {
    model: window.model,
    agent: window.agent,
    outputTokens: window.output,
    durationMs: window.last - window.first,
  };
  if (validStep(step)) return step;
}

export function claudeAgentId(obj: Frame): string {
  for (const key of ["parent_tool_use_id", "agent_id", "agentId"]) {
    if (typeof obj[key] === "string" && obj[key]) return String(obj[key]);
  }
  return "";
}

/** Per-agent stream cursors keep interleaved child streams independent. */
export class ClaudeStepTracker {
  private readonly open = new Map<string, string>();
  private readonly windows = new Map<string, Window>();

  observe(obj: Frame, now: number): { key: string; output: number } | undefined {
    const agent = claudeAgentId(obj);
    const event = (obj.type === "stream_event" ? obj.event : obj) as Frame | undefined;
    if (!event) return;
    const message = event.message as Frame | undefined;
    const id = message?.id ?? event.message_id ?? obj.message_id;
    const key = typeof id === "string" && id ? JSON.stringify([agent, id]) : this.open.get(agent);
    if (!key) return;
    const window = this.windows.get(key);
    if (event.type === "message_start") {
      if (!id || window || this.windows.size >= 4096) return;
      this.open.set(agent, key);
      this.windows.set(key, {
        output: 0,
        agent: agent ? "subagent" : "main",
        model: typeof message?.model === "string" ? message.model : "",
      });
      return;
    }
    if (!window || (window.closed && event.type !== "assistant")) return;
    if (event.type === "content_block_delta") {
      const delta = event.delta as Frame | undefined;
      if (
        delta &&
        ["text", "thinking", "partial_json"].some(
          (field) => typeof delta[field] === "string" && delta[field] !== "",
        )
      )
        mark(window, now);
    } else if (event.type === "message_delta" || event.type === "assistant") {
      const usage = (event.type === "assistant" ? message?.usage : event.usage) as
        | Frame
        | undefined;
      const output = usage?.output_tokens ?? usage?.outputTokens;
      if (typeof output === "number" && Number.isFinite(output)) {
        window.output = Math.max(Math.floor(output), window.output);
        return { key, output: window.output };
      }
    } else if (event.type === "message_stop") {
      window.closed = true;
      if (this.open.get(agent) === key) this.open.delete(agent);
    }
  }

  samples(): ModelStep[] {
    return [...this.windows.values()]
      .map(sample)
      .filter((step): step is ModelStep => Boolean(step));
  }

  transfer(key: string, agent: string, target: ClaudeStepTracker): void {
    const stream = this.windows.get(key);
    if (!stream) return;
    target.windows.set(key, stream);
    this.windows.delete(key);
    if (this.open.get(agent) === key) {
      this.open.delete(agent);
      target.open.set(agent, key);
    }
  }
}

/** A cumulative increment spanning several items has no identifiable model output window. */
export class CodexStepTracker {
  private readonly intervals = new Map<string, Map<string, Window>>();
  private readonly finished: ModelStep[] = [];

  delta(
    threadId: string,
    turnId: string,
    itemId: string,
    agent: AgentScope,
    model: string,
    at: number,
  ): void {
    if (!threadId || !turnId || !itemId) return;
    const stream = JSON.stringify([threadId, turnId]);
    let items = this.intervals.get(stream);
    if (!items) {
      if (this.intervals.size >= 512) return;
      items = new Map();
      this.intervals.set(stream, items);
    }
    if (items.size >= 2) return;
    const current = items.get(itemId) ?? { output: 0, agent, model };
    mark(current, at);
    items.set(itemId, current);
  }

  usage(
    threadId: string,
    turnId: string,
    output: number,
    lastOutput?: number,
    reasoning = 0,
  ): ModelStep | undefined {
    const stream = JSON.stringify([threadId, turnId]);
    const items = this.intervals.get(stream);
    if (!items || output <= 0) return;
    this.intervals.delete(stream);
    if (items.size !== 1 || (lastOutput !== undefined && output !== lastOutput) || reasoning > 0)
      return;
    const window = items.values().next().value!;
    const step = sample({ ...window, output, closed: true });
    if (!step || this.finished.length >= 4096) return;
    this.finished.push(step);
    return step;
  }

  absorb(buffered: CodexStepTracker, billedOutput: number): void {
    const measured = buffered.finished.reduce((sum, step) => sum + step.outputTokens, 0);
    if (measured <= billedOutput) {
      for (const step of buffered.finished)
        if (this.finished.length < 4096) this.finished.push(step);
    }
    for (const [stream, items] of buffered.intervals) {
      if (this.intervals.size < 512) this.intervals.set(stream, items);
    }
  }

  retire(): CodexStepTracker | undefined {
    this.finished.length = 0;
    return this.intervals.size > 0 ? this : undefined;
  }

  samples(): ModelStep[] {
    return this.finished.slice();
  }
}
