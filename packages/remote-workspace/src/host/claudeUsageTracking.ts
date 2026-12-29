import { optionalFields } from "../optionalFields.ts";
import {
  parseClaudeResultUsage,
  withCallPricing,
  type ModelUsageBreakdownItem,
  type ParsedClaudeResultUsage,
} from "./pricing.ts";
import {
  claudeAgentId,
  ClaudeStepTracker,
  type ModelStep,
  type TurnEndReason,
} from "./turnPerformance.ts";
import { MessageTranscript } from "./turnTranscript.ts";

type Frame = Record<string, unknown>;
const object = (value: unknown): Frame | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Frame) : undefined;
const asId = (value: unknown) =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const fields = {
  inputTokens: "input_tokens",
  outputTokens: "output_tokens",
  cacheReadInputTokens: "cache_read_input_tokens",
  cacheCreationInputTokens: "cache_creation_input_tokens",
  cacheCreationEphemeral5mInputTokens: "cache_creation_ephemeral_5m_input_tokens",
  cacheCreationEphemeral1hInputTokens: "cache_creation_ephemeral_1h_input_tokens",
} as const;
type Metric = keyof typeof fields;
type Counters = Partial<Record<Metric, number>>;
type ModelSnapshot = Record<string, Counters>;
export interface ClaudeCheckpoint {
  key: string;
  models: ModelSnapshot;
  unconfirmed?: boolean;
}

function snapshot(raw: unknown): ModelSnapshot {
  const models: ModelSnapshot = Object.create(null);
  for (const [name, value] of Object.entries(object(raw) ?? {})) {
    const row = object(value);
    if (!row) continue;
    const split = object(row.cache_creation) ?? object(row.cacheCreation);
    const counters: Counters = {};
    for (const field of Object.keys(fields) as Metric[]) {
      let count = row[field] ?? row[fields[field]];
      if (count == null && field === "cacheCreationEphemeral5mInputTokens") {
        count = split?.ephemeral_5m_input_tokens ?? split?.ephemeral5mInputTokens;
      }
      if (count == null && field === "cacheCreationEphemeral1hInputTokens") {
        count = split?.ephemeral_1h_input_tokens ?? split?.ephemeral1hInputTokens;
      }
      if (typeof count === "number" && Number.isFinite(count))
        counters[field] = Math.max(0, Math.floor(count));
    }
    if (Object.keys(counters).length) models[name] = counters;
  }
  return models;
}

function snapshotRestarted(previous: Counters | undefined, current: Counters): boolean {
  if (!previous) return false;
  const keys = (["inputTokens", "outputTokens"] as const).filter(
    (key) => previous[key] !== undefined && current[key] !== undefined,
  );
  return (
    keys.some((key) => current[key]! < previous[key]!) &&
    keys.every((key) => current[key]! <= previous[key]!)
  );
}

function difference(previous: ModelSnapshot, next: ModelSnapshot): ModelSnapshot {
  const delta: ModelSnapshot = Object.create(null);
  for (const [name, current] of Object.entries(next)) {
    const prior = previous[name];
    const keys = Object.keys(current) as Metric[];
    const restarted = snapshotRestarted(prior, current);
    const result: Counters = {};
    for (const key of keys) {
      const previousValue = prior?.[key] ?? 0;
      result[key] =
        current[key]! - (restarted || current[key]! < previousValue ? 0 : previousValue);
    }
    if (Object.values(result).some((value) => value > 0) || !prior) delta[name] = result;
  }
  return delta;
}

/** A partial cumulative frame may omit a field whose current-turn increment was
 * independently established by usage. Retain that boundary across restarts. */
function advanceSnapshot(
  previous: ModelSnapshot,
  current: ModelSnapshot,
  billed: readonly ModelUsageBreakdownItem[],
): ModelSnapshot {
  const next: ModelSnapshot = Object.assign(Object.create(null), previous);
  for (const [model, counters] of Object.entries(current)) {
    const prior = snapshotRestarted(previous[model], counters) ? undefined : previous[model];
    next[model] = { ...prior, ...counters };
  }
  for (const part of billed) {
    const model = part.model;
    if (!model || !next[model]) continue;
    const row = { ...next[model] };
    const write = part.cacheWriteTokens ?? 0;
    const observed: Counters = {
      inputTokens: Math.max(0, part.inputTokens - part.cachedTokens - write),
      outputTokens: part.outputTokens,
      cacheReadInputTokens: part.cachedTokens,
      cacheCreationInputTokens: write,
      ...optionalFields({
        cacheCreationEphemeral5mInputTokens:
          part.cacheWrite5mTokens ??
          (part.cacheWrite1hTokens !== undefined ? write - part.cacheWrite1hTokens : undefined),
        cacheCreationEphemeral1hInputTokens: part.cacheWrite1hTokens,
      }),
    };
    for (const field of Object.keys(observed) as Metric[]) {
      if (current[model]?.[field] === undefined && observed[field] !== undefined) {
        row[field] = (row[field] ?? 0) + observed[field]!;
      }
    }
    next[model] = row;
  }
  return next;
}

export function claudeResumeId(args?: readonly string[]): string | undefined {
  if (!args) return;
  const index = args.indexOf("--resume");
  if (index >= 0) return args[index + 1] || "unknown";
  return args.find((arg) => arg.startsWith("--resume="))?.slice("--resume=".length);
}

export interface ClaudeInput {
  uuid?: string;
  prompt: string;
  model: string;
  arrivedAtMs: number;
  reset: boolean;
  captureTranscript?: boolean;
}

export function isClaudeReset(prompt: string): boolean {
  return /^\/(?:clear|new|reset)(?:\s|$)/i.test(prompt.trim());
}

export function inspectClaudeInput(line: string, now: number): ClaudeInput | null {
  if (!line.trimStart().startsWith("{")) return null;
  let obj: Frame;
  try {
    obj = JSON.parse(line);
  } catch {
    return null; // Non-JSON stdio is passed through.
  }
  if (obj.type !== "user") return null;
  const message = object(obj.message);
  const content = message?.content ?? obj.content;
  const prompt = (
    Array.isArray(content)
      ? content
          .map((part) => (typeof part === "string" ? part : object(part)?.text))
          .filter((text): text is string => typeof text === "string")
          .join("\n")
      : typeof content === "string"
        ? content
        : ""
  ).trim();
  return {
    ...optionalFields({
      uuid: asId(obj.uuid) ?? asId(obj.user_message_uuid) ?? asId(message?.uuid),
    }),
    prompt,
    model: asId(obj.model) ?? "",
    arrivedAtMs: now,
    reset: isClaudeReset(prompt),
  };
}

export function claudeTermination(frame: Frame): {
  status: "ok" | "interrupted" | "error";
  endReason: TurnEndReason;
} {
  const reason = frame.terminal_reason;
  if (
    ["aborted_streaming", "aborted_tools", "cancelled", "canceled", "user_interrupt"].includes(
      String(reason),
    )
  ) {
    return { status: "interrupted", endReason: "user_interrupt" };
  }
  if (
    reason === "superseded" ||
    reason === "process_exit" ||
    reason === "disconnect_timeout" ||
    reason === "host_shutdown"
  ) {
    return { status: "interrupted", endReason: reason };
  }
  if (
    frame.is_error ||
    frame.startup_failure_reason ||
    String(frame.subtype).startsWith("error_") ||
    reason === "api_error" ||
    reason === "provider_error"
  ) {
    return { status: "error", endReason: "provider_error" };
  }
  return { status: "ok", endReason: "completed" };
}

export type ClaudeTotals = Pick<
  ParsedClaudeResultUsage,
  | "inputTokens"
  | "outputTokens"
  | "cachedTokens"
  | "cacheWriteTokens"
  | "cacheWrite1hTokens"
  | "totalTokens"
>;
export interface ClaudeTurnResult extends ParsedClaudeResultUsage {
  mainUsage?: ClaudeTotals;
  usageScope: "tree_delta" | "observed" | "history_unconfirmed" | "local";
  stepSamples: ModelStep[];
  checkpoint?: ClaudeCheckpoint;
}

function sumParts(parts: readonly ModelUsageBreakdownItem[]): ClaudeTotals {
  let inputTokens = 0,
    outputTokens = 0,
    cachedTokens = 0,
    cacheWriteTokens = 0,
    cacheWrite1hTokens = 0;
  for (const row of parts) {
    inputTokens += row.inputTokens;
    outputTokens += row.outputTokens;
    cachedTokens += row.cachedTokens;
    cacheWriteTokens += row.cacheWriteTokens ?? 0;
    cacheWrite1hTokens += row.cacheWrite1hTokens ?? 0;
  }
  return {
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheWriteTokens,
    cacheWrite1hTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

function idForMessage(frame: Frame): string | undefined {
  const event = frame.type === "stream_event" ? object(frame.event) : frame;
  const message = object(event?.message);
  const id =
    asId(message?.id) ??
    asId(event?.message_id) ??
    asId(frame.assistant_message_id) ??
    (frame.type === "assistant" ? asId(frame.uuid) : undefined);
  return id ? JSON.stringify([claudeAgentId(frame), id]) : undefined;
}

type Call = ModelUsageBreakdownItem & { agent: string; owners: readonly string[] };

export class ClaudeCalls {
  private readonly byMessage = new Map<string, Call>();
  private readonly accumulated = { ...sumParts([]) };
  private anonymous = 0;
  readonly steps = new ClaudeStepTracker();
  readonly transcript = new MessageTranscript();
  model = "";
  contextTokens?: number;

  private update(key: string, call: Call): void {
    const previous = this.byMessage.get(key);
    const old = previous ? sumParts([previous]) : sumParts([]);
    const next = sumParts([call]);
    for (const field of Object.keys(next) as (keyof ClaudeTotals)[]) {
      this.accumulated[field] += next[field] - old[field];
    }
    this.byMessage.set(key, call);
  }

  observe(
    frame: Frame,
    at: number,
    captureTranscript = false,
    inherited: readonly string[] = [],
  ): boolean {
    const measurement = this.steps.observe(frame, at);
    const event = frame.type === "stream_event" ? object(frame.event) : frame;
    if (event?.type === "message_delta" && measurement) {
      const old = this.byMessage.get(measurement.key);
      if (old && measurement.output > old.outputTokens) {
        this.update(measurement.key, { ...old, outputTokens: measurement.output });
        return true;
      }
    }
    if (event?.type !== "assistant" && event?.type !== "message_start") return false;
    const msg = object(event.message);
    if (!msg) return false;
    const agent = claudeAgentId(frame);
    const key = idForMessage(frame) ?? JSON.stringify([agent, "anonymous-" + ++this.anonymous]);
    const old = this.byMessage.get(key);
    const model = asId(msg.model) ?? old?.model ?? this.model;
    if (!agent && model && !this.model) this.model = model;
    const usage = parseClaudeResultUsage({ usage: msg.usage }, { model });
    const inputTokens = Math.max(old?.inputTokens ?? 0, usage.inputTokens);
    const ids = userIds(frame);
    if (captureTranscript && !agent && event.type === "assistant" && Array.isArray(msg.content)) {
      this.transcript.capture(key, asId(frame.uuid) ?? key, msg.content);
    }
    this.update(key, {
      agent,
      owners: inherited.length ? inherited : ids.length ? ids : (old?.owners ?? []),
      model,
      inputTokens,
      contextTokens: inputTokens,
      outputTokens: Math.max(old?.outputTokens ?? 0, usage.outputTokens),
      cachedTokens: Math.max(old?.cachedTokens ?? 0, usage.cachedTokens),
      cacheWriteTokens: Math.max(old?.cacheWriteTokens ?? 0, usage.cacheWriteTokens),
      cacheWrite1hTokens: Math.max(old?.cacheWrite1hTokens ?? 0, usage.cacheWrite1hTokens),
    });
    if (inputTokens && !agent) this.contextTokens = inputTokens;
    return true;
  }

  messageKeys() {
    return this.byMessage.keys();
  }

  get hasEvidence(): boolean {
    return this.byMessage.size > 0;
  }

  get hasUnassignedWork(): boolean {
    for (const row of this.byMessage.values()) if (!row.owners.length) return true;
    return false;
  }

  messageOwners(frame: Frame): readonly string[] {
    const key = idForMessage(frame);
    return key ? (this.byMessage.get(key)?.owners ?? []) : [];
  }

  owns(uuid: string): boolean {
    for (const row of this.byMessage.values()) if (row.owners.includes(uuid)) return true;
    return false;
  }

  /** Explicit ownership can arrive on message_start or only on the result.
   * Untagged calls stay with the FIFO head. */
  separate(match: InputMatch, frame: Frame): { settled: ClaudeCalls; remaining: ClaudeCalls } {
    const selected = new Set(match.inputs.map((input) => input.uuid).filter(Boolean));
    const messageKey = idForMessage(frame);
    const settled = new ClaudeCalls();
    const remaining = new ClaudeCalls();
    remaining.anonymous = this.anonymous;
    for (const [key, row] of this.byMessage) {
      const belongs =
        key === messageKey ||
        (row.owners.length
          ? row.owners.some((id) => selected.has(id))
          : (match.claimUnassigned ?? match.includesActive));
      const target = belongs ? settled : remaining;
      target.update(key, row);
      if (!row.agent) {
        target.model ||= row.model;
        if (row.contextTokens) target.contextTokens = row.contextTokens;
      }
      this.steps.transfer(key, row.agent, target.steps);
      this.transcript.transfer(key, target.transcript);
    }
    return { settled, remaining };
  }

  parts(scope: "main" | "subagent" | "all" = "all"): ModelUsageBreakdownItem[] {
    const parts: ModelUsageBreakdownItem[] = [];
    for (const { agent, owners, ...row } of this.byMessage.values()) {
      if (scope !== "all" && (agent ? "subagent" : "main") !== scope) continue;
      if (row.inputTokens || row.outputTokens) parts.push(row);
    }
    return parts;
  }

  totals(): ClaudeTotals {
    return { ...this.accumulated };
  }
}

function remember(set: Set<string>, id: string): void {
  set.add(id);
  if (set.size > 4096) set.delete(set.values().next().value!);
}

function userIds(result: Frame): string[] {
  const list = Array.isArray(result.user_message_uuids) ? result.user_message_uuids : [];
  const ids = new Set(list.filter((id): id is string => Boolean(asId(id))));
  const single = asId(result.user_message_uuid);
  if (ids.size === 0 && single) ids.add(single);
  if (ids.size === 0 && result.type === "stream_event") {
    const event = object(result.event);
    if (event) return userIds(event);
  }
  return [...ids];
}

function resultIds(frame: Frame): string[] {
  return [asId(frame.uuid), asId(frame.result_uuid)].filter((id): id is string => !!id);
}

export interface InputMatch {
  inputs: ClaudeInput[];
  includesActive: boolean;
  claimUnassigned?: boolean;
}

type QueuedInput = ClaudeInput & { state: "queued" | "observed" | { expiresAtMs: number } };
const UNCLAIMED_INPUT_TTL_MS = 120_000;

export class ClaudeUsageTracking {
  private readonly queue: QueuedInput[] = [];
  private active?: QueuedInput;
  private readonly reservations = new Map<QueuedInput, () => void>();
  private readonly expired = new Map<string, QueuedInput>();
  private readonly reply = new Map<string, readonly string[]>();
  private readonly seen = new Set<string>();
  private models: ModelSnapshot = Object.create(null);
  private unconfirmed = false;
  private session?: string;
  private sessionKey: string | undefined;
  private epoch = 0;
  private resume: string | undefined;

  constructor(resume?: string) {
    this.resume = resume;
    this.unconfirmed = Boolean(resume);
  }

  get sessionId(): string | undefined {
    return this.session;
  }

  hasInput(uuid: string): boolean {
    return (
      this.seen.has("input:" + uuid) ||
      this.expired.has(uuid) ||
      this.queue.some((item) => item.uuid === uuid)
    );
  }

  get head(): ClaudeInput | undefined {
    return this.queue[0];
  }

  private release(input: QueuedInput): void {
    this.reservations.get(input)?.();
    this.reservations.delete(input);
  }

  releaseWaiting(): void {
    for (const input of this.reservations.keys()) this.release(input);
  }

  enqueue(
    input: ClaudeInput,
    capture: boolean,
    admission?: "running" | (() => void),
    reserveWaiting?: () => () => void,
  ): boolean {
    this.expireWaiting(input.arrivedAtMs);
    if (input.uuid && this.hasInput(input.uuid)) return false;
    if (this.queue.length >= 1024) throw new Error("Claude input queue capacity exceeded");
    const queued: QueuedInput = {
      ...input,
      prompt: capture ? input.prompt.slice(0, 65536) : "",
      captureTranscript: capture,
      state: "queued",
    };
    if (admission) {
      if (typeof admission === "function") admission();
      this.active = queued;
    } else if (reserveWaiting) {
      this.reservations.set(queued, reserveWaiting());
    }
    this.queue.push(queued);
    return true;
  }

  expireWaiting(now: number): void {
    for (let index = this.queue.length - 1; index >= 0; index--) {
      const entry = this.queue[index]!;
      if (
        entry !== this.active &&
        typeof entry.state === "object" &&
        now >= entry.state.expiresAtMs
      ) {
        this.release(entry);
        this.queue.splice(index, 1);
        if (entry.uuid) {
          this.expired.set(entry.uuid, entry);
          if (this.expired.size > 1024) this.expired.delete(this.expired.keys().next().value!);
        }
      }
    }
  }

  /** A tagged stream can work on B while the execution slot belongs to C.
   * Observed inputs stay claimed across unrelated settlements and idle sweeps. */
  observeWork(frame: Frame, calls?: ClaudeCalls) {
    const event = frame.type === "stream_event" ? object(frame.event) : frame;
    const message =
      (event?.type === "assistant" || event?.type === "message_start") && object(event.message);
    const progress =
      event?.type === "thinking_tokens" ||
      event?.subtype === "thinking_tokens" ||
      typeof event?.thinking_tokens === "number";
    const explicit = userIds(frame);
    if (
      explicit.length &&
      (message ||
        progress ||
        frame.type === "result" ||
        frame.hook_event === "UserPromptSubmit" ||
        frame.hook_event_name === "UserPromptSubmit")
    ) {
      this.restore(explicit);
    }
    const agent = claudeAgentId(frame);
    const known = calls?.messageOwners(frame);
    const owners = explicit.length
      ? explicit
      : known?.length
        ? known
        : (this.reply.get(agent) ?? []);
    if (!message && !progress) return { capture: false, owners };
    if (
      explicit.length &&
      !known?.length &&
      this.queue.some((input) => input.uuid && explicit.includes(input.uuid))
    ) {
      this.reply.set(agent, explicit);
      if (this.reply.size > 1024) this.reply.delete(this.reply.keys().next().value!);
    }
    let capture = this.active?.captureTranscript !== false;
    for (const input of this.queue) {
      if (!input.uuid || !owners.includes(input.uuid)) continue;
      input.state = "observed";
      if (!input.captureTranscript) capture = false;
    }
    return { capture, owners };
  }

  private restore(ids: readonly string[]): void {
    for (const id of ids) {
      const input = this.expired.get(id);
      if (!input) continue;
      this.expired.delete(id);
      const index = this.queue.findIndex((other) => other.arrivedAtMs >= input.arrivedAtMs);
      this.queue.splice(index < 0 ? this.queue.length : index, 0, input);
    }
  }

  /** A blocking UserPromptSubmit can discard an interjection without a result.
   * An unrelated hook failure or a stop (continue:false) does not discard it. */
  rejectBlockedInput(frame: Frame, hasWork: boolean): false | "waiting" | "active" {
    if (frame.hook_event !== "UserPromptSubmit" && frame.hook_event_name !== "UserPromptSubmit")
      return false;
    const ids = userIds(frame);
    if (!ids.length) return false;
    let response = object(frame.hook_output);
    if (typeof frame.stdout === "string" && frame.stdout.trimStart().startsWith("{")) {
      try {
        response = object(JSON.parse(frame.stdout));
      } catch {
        return false;
      }
    }
    if (response?.continue === false || frame.continue === false) return false;
    const blocked =
      frame.exit_code === 2 ||
      frame.decision === "block" ||
      response?.decision === "block" ||
      frame.subtype === "hook_rejected" ||
      frame.subtype === "hook_blocked" ||
      frame.outcome === "blocked";
    if (!blocked) return false;
    let removed: false | "waiting" | "active" = false;
    for (const input of this.queue.slice()) {
      if (!input.uuid || !ids.includes(input.uuid) || input.state === "observed") continue;
      if (input === this.active) {
        if (hasWork) continue;
        delete this.active;
        removed = "active";
      }
      this.release(input);
      this.queue.splice(this.queue.indexOf(input), 1);
      remember(this.seen, "input:" + input.uuid);
      removed ||= "waiting";
    }
    return removed;
  }

  claimReply(frame: Frame): ClaudeInput | undefined {
    const ids = userIds(frame);
    return this.activate(
      this.queue.find((input) => input.uuid && ids.includes(input.uuid)) ?? this.queue[0],
    );
  }

  afterResult(calls: ClaudeCalls | undefined, now: number): ClaudeInput | undefined {
    if (this.active) return;
    for (const input of this.queue) {
      if (input.state === "queued") input.state = { expiresAtMs: now + UNCLAIMED_INPUT_TTL_MS };
    }
    if (!calls?.hasEvidence) return;
    return this.activate(
      this.queue.find((input) => input.uuid && calls.owns(input.uuid)) ?? this.queue[0],
    );
  }

  private activate(input: QueuedInput | undefined): ClaudeInput | undefined {
    if (input) {
      this.release(input);
      input.state = "observed";
      this.active = input;
    }
    return input;
  }

  forgetPrompts(): void {
    for (const input of [...this.queue, ...this.expired.values()]) {
      input.prompt = "";
      input.captureTranscript = false;
    }
  }

  /** A disconnect has no result frame. Split only identified work, leaving
   * silent or blocked interjections without a synthetic usage record. */
  interrupt(calls: ClaudeCalls) {
    const claimed: Array<{ input: ClaudeInput; calls: ClaudeCalls }> = [];
    let active = calls;
    for (const input of this.queue) {
      if (!input.uuid) continue;
      remember(this.seen, "input:" + input.uuid);
      if (input === this.active || input.state !== "observed" || !active.owns(input.uuid)) continue;
      const { settled, remaining } = active.separate(
        { inputs: [input], includesActive: false },
        {},
      );
      claimed.push({ input, calls: settled });
      active = remaining;
    }
    this.releaseWaiting();
    this.queue.length = 0;
    this.expired.clear();
    this.reply.clear();
    delete this.active;
    return { active, claimed };
  }

  isSettledFrame(frame: Frame): boolean {
    if (frame.type === "result" && resultIds(frame).some((id) => this.seen.has("result:" + id)))
      return true;
    if (
      frame.type === "result" ||
      frame.type === "assistant" ||
      frame.type === "stream_event" ||
      frame.type === "message_start"
    ) {
      const ids = userIds(frame);
      if (ids.length && ids.every((id) => this.seen.has("input:" + id))) return true;
    }
    const key = idForMessage(frame);
    return Boolean(key && this.seen.has("message:" + key));
  }

  setSession(id: string | undefined, key?: string, baseline?: ClaudeCheckpoint): void {
    if (!id || this.session === id) return;
    if (this.session) this.reset();
    this.session = id;
    this.sessionKey = key;
    if (this.resume) {
      if (baseline) {
        this.models = baseline.models;
        this.unconfirmed = Boolean(baseline.unconfirmed);
      }
      this.resume = undefined;
    }
  }

  private reset(): void {
    this.models = Object.create(null);
    this.unconfirmed = false;
    this.epoch++;
  }

  /** Claim the exact inputs when supported. An untagged CLI consumes one FIFO entry. */
  matchResult(frame: Frame, calls?: ClaudeCalls): InputMatch | undefined {
    const explicit = userIds(frame);
    const ids = explicit.length ? explicit : (calls?.messageOwners(frame) ?? []);
    const index = frame.result_index;
    if (this.isSettledFrame(frame)) return;
    this.restore(ids);
    const selected = ids.length
      ? this.queue.filter((input) => input.uuid && ids.includes(input.uuid))
      : [];
    if (ids.length && !selected.length && ids.some((id) => this.seen.has("input:" + id))) return;
    if (ids.length && !selected.length && this.head?.uuid) return;
    if (!selected.length && this.queue[0]) selected.push(this.queue[0]);
    const reset = selected.some((input) => input.reset);
    const positionKey = "position:" + this.epoch + ":" + index;
    if (!reset && index != null && this.seen.has(positionKey)) return;
    if (reset) this.reset();
    if (index != null) remember(this.seen, "position:" + this.epoch + ":" + index);
    for (const id of ids) remember(this.seen, "input:" + id);
    for (const resultId of resultIds(frame)) remember(this.seen, "result:" + resultId);
    const assistantKey = idForMessage(frame);
    if (assistantKey) remember(this.seen, "message:" + assistantKey);
    // An untagged legacy result completes the current execution slot in FIFO
    // order. A newer input behind the head still needs its own reply evidence.
    const includesActive = !ids.length || !this.active || selected.includes(this.active);
    const claimUnassigned =
      includesActive || Boolean(this.head && selected.includes(this.queue[0]!));
    if (includesActive) delete this.active;
    for (const [agent, owners] of this.reply) {
      if (owners.some((id) => selected.some((input) => input.uuid === id)))
        this.reply.delete(agent);
    }
    for (const input of selected) {
      this.release(input);
      if (input.uuid) remember(this.seen, "input:" + input.uuid);
      this.queue.splice(this.queue.indexOf(input), 1);
    }
    return { inputs: selected, includesActive, claimUnassigned };
  }

  settle(frame: Frame, calls: ClaudeCalls, model: string, match: InputMatch): ClaudeTurnResult {
    for (const key of calls.messageKeys()) remember(this.seen, "message:" + key);
    const modelName = model || calls.model;
    const observed = calls.totals().totalTokens > 0;
    const local = frame.num_turns === 0 && !observed;
    const mainParts = calls.parts("main");
    const main = parseClaudeResultUsage(
      { usage: frame.usage },
      {
        model: modelName,
        ...(!local ? sumParts(mainParts) : {}),
      },
    );
    const current = snapshot(frame.modelUsage ?? frame.model_usage);
    const hasSnapshot = Object.keys(current).length > 0;
    const reset = match.inputs.some((input) => input.reset);
    const placeholder =
      frame.is_error &&
      main.isAllZeroPlaceholder &&
      !Object.values(current).some((row) => Object.values(row).some((value) => value > 0));
    const history = this.unconfirmed;
    const delta = difference(this.models, current);
    const tree = !local && !history && !placeholder && Object.keys(delta).length > 0;
    const allCalls = local ? [] : calls.parts();
    let parsed: ParsedClaudeResultUsage;
    let parts: ModelUsageBreakdownItem[] | undefined;
    if (local) {
      parsed = parseClaudeResultUsage({}, { model: modelName });
    } else if (tree) {
      // The existing TTL solver fills missing model fields from known top-level constraints.
      // Complete model rows, including child spend, own all billable dimensions.
      parsed = parseClaudeResultUsage(
        { usage: frame.usage, modelUsage: delta },
        {
          model: modelName,
          ...sumParts(allCalls),
        },
      );
      parts = parsed.modelUsageBreakdown;
      // A new process may reset counters while retaining the same session ID.
      // Accept a fresh interval only when current-turn measurements explain it in full.
      if (parts && Object.keys(this.models).length) {
        const known = sumParts([main, ...calls.parts("subagent")]);
        if (sumParts(parts).totalTokens < known.totalTokens) {
          const fresh = parseClaudeResultUsage({ modelUsage: current }, { model: modelName });
          const rows = fresh.modelUsageBreakdown;
          if (rows) {
            const totals = sumParts(rows);
            if (
              totals.inputTokens === known.inputTokens &&
              totals.outputTokens === known.outputTokens &&
              totals.cachedTokens === known.cachedTokens &&
              totals.cacheWriteTokens === known.cacheWriteTokens
            ) {
              this.models = Object.create(null);
              parsed = fresh;
              parts = rows;
            }
          }
        }
      }
    } else {
      parsed = main;
      const children = calls.parts("subagent");
      if (children.length || (main.totalTokens > 0 && main.model)) {
        const mainRows = sumParts(mainParts);
        const consistent =
          mainRows.inputTokens === main.inputTokens &&
          mainRows.outputTokens === main.outputTokens &&
          mainRows.cachedTokens === main.cachedTokens &&
          mainRows.cacheWriteTokens === main.cacheWriteTokens &&
          mainRows.cacheWrite1hTokens === main.cacheWrite1hTokens;
        parts = [
          ...(consistent ? mainParts : [{ model: main.model, ...sumParts([main]) }]),
          ...children,
        ];
      }
    }
    const priced = parts?.length ? withCallPricing("claude", parts, allCalls) : undefined;
    const historyAnchor =
      local &&
      history &&
      !reset &&
      Object.values(current).some((row) => Object.values(row).some((value) => value > 0));
    if (hasSnapshot && !placeholder && (!local || historyAnchor)) {
      this.models = advanceSnapshot(this.models, current, priced ?? []);
      this.unconfirmed = false;
    } else if (!local && (main.totalTokens || observed)) {
      // The next cumulative snapshot would span an already billed turn.
      this.unconfirmed = true;
    }
    const checkpoint = this.sessionKey
      ? {
          key: this.sessionKey,
          models: this.models,
          ...(this.unconfirmed ? { unconfirmed: true } : {}),
        }
      : undefined;
    return {
      ...parsed,
      ...(priced?.length ? { ...sumParts(priced), modelUsageBreakdown: priced } : {}),
      ...(frame.usage && !local ? { mainUsage: sumParts([main]) } : {}),
      usageScope: local
        ? "local"
        : history
          ? "history_unconfirmed"
          : tree
            ? "tree_delta"
            : "observed",
      stepSamples: local ? [] : calls.steps.samples(),
      ...(checkpoint ? { checkpoint } : {}),
    };
  }
}
