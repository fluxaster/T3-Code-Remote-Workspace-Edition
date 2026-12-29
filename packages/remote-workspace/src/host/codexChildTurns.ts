import type {
  ActiveTurnTracker,
  RecentCompletedCodexTurn,
  CodexCumulativeSnapshot,
} from "./turnTypes.ts";
import type { UsageAmendment } from "./usageLedgerJournal.ts";

interface ParentState {
  activeTurn?: ActiveTurnTracker;
  pendingCodexTurn?: ActiveTurnTracker;
  recentCompletedCodexTurns?: RecentCompletedCodexTurn[];
}
type Frame = Record<string, unknown>;

interface Owner {
  billableTurnId: string;
  receipt?: RecentCompletedCodexTurn;
}

interface ChildModel {
  name: string;
  source: "inherited" | "requested" | "observed";
}

export interface ChildTurn extends Owner {
  thread: string;
  model?: ChildModel;
  nativeId?: string;
  start?: CodexCumulativeSnapshot;
  end?: CodexCumulativeSnapshot;
}

type Counters = CodexCumulativeSnapshot;
const fields = ["input", "output", "cached", "total"] as const;

function advance(target: Counters, high: Counters): void {
  for (const field of fields) target[field] = Math.max(target[field], high[field]);
  target.total = Math.max(target.total, target.input + target.output);
}

interface Intent {
  parentId?: string;
  sender?: string;
  owner?: Owner;
  model?: ChildModel;
}

interface DeferredChild {
  thread: string;
  nativeId?: string;
  parentId?: string;
  sender?: string;
  frames: ChildEvent[];
}

interface ChildEvent {
  method: string;
  params: Frame;
  observedAt: number;
}

const pair = (thread: string, nativeId?: string) => JSON.stringify([thread, nativeId]);
const identifier = (value: unknown) => (typeof value === "string" && value ? value : undefined);

export function codexChildDeclaration(params: Frame) {
  const item = params.item as Frame | undefined;
  if (item?.type === "collabAgentToolCall" || item?.type === "subAgentActivity") return item;
}

function parentReference(metadata: Frame) {
  const source = metadata.source as Frame | undefined;
  const agent = (source?.subAgent ?? source?.sub_agent) as Frame | undefined;
  const spawn = (agent?.thread_spawn ?? agent?.threadSpawn) as Frame | undefined;
  return {
    thread: identifier(
      metadata.parentThreadId ??
        metadata.parent_thread_id ??
        spawn?.parentThreadId ??
        spawn?.parent_thread_id,
    ),
    turn: identifier(
      metadata.parentTurnId ??
        metadata.parent_turn_id ??
        spawn?.parentTurnId ??
        spawn?.parent_turn_id,
    ),
  };
}

function retain<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  if (map.size >= 1024) map.delete(map.keys().next().value!);
  map.set(key, value);
}

/** A thread may receive many jobs. Declarations affect its next native turn,
 * while an already bound pair retains its original parent and model. */
export class CodexChildTurns {
  private readonly amend: (changes: UsageAmendment[]) => void;
  private readonly history = new Map<string, ChildTurn>();
  private readonly current = new Map<string, ChildTurn>();
  private readonly intents = new Map<string, Intent>();
  private readonly waiting = new Map<string, DeferredChild>();
  private readonly seenCalls = new Map<string, true>();
  private readonly spawns = new Map<string, Intent>();

  observeCall(
    state: ParentState,
    method: string,
    thread: string | undefined,
    parentId: string | undefined,
    item: Frame,
  ) {
    const sender = identifier(item.senderThreadId) ?? thread;
    const children = Array.isArray(item.receiverThreadIds)
      ? item.receiverThreadIds
      : [item.agentThreadId];
    const receivers = children.filter((value): value is string => !!identifier(value));
    let declaration = item;
    if (item.tool === "spawnAgent" && item.id) {
      const key = JSON.stringify([sender, parentId, item.id]);
      const pending = this.spawns.get(key);
      if (
        !receivers.length &&
        method === "item/started" &&
        item.status !== "failed" &&
        item.status !== "cancelled"
      ) {
        const model = identifier(item.model);
        retain(this.spawns, key, {
          ...(sender ? { sender } : {}),
          ...(parentId ? { parentId } : {}),
          ...(model ? { model: { name: model, source: "requested" } } : {}),
        });
        return;
      }
      this.spawns.delete(key);
      if (pending?.model && !identifier(item.model))
        declaration = { ...item, model: pending.model.name };
    }
    for (const child of receivers) this.declare(state, child, parentId, declaration, sender);
  }

  private waitingForParent(sender: string): boolean {
    if (this.intents.has(sender)) return true;
    for (const job of this.waiting.values()) {
      if (job.thread === sender && job.nativeId && !this.history.has(pair(sender, job.nativeId)))
        return true;
    }
    for (const spawn of this.spawns.values()) if (spawn.sender === sender) return true;
    return false;
  }

  constructor(amend: (changes: UsageAmendment[]) => void) {
    this.amend = amend;
  }

  /** Native turn IDs are scoped to their sender. Every bound child already
   * carries the root receipt, so this lookup works at any nesting depth. */
  private ownerOf(state: ParentState, id?: string, sender?: string): Owner | undefined {
    if (sender) {
      // A thread-only link cannot disambiguate a new job from the previous one.
      if (!id && this.waitingForParent(sender)) return;
      const child = id ? this.history.get(pair(sender, id)) : this.current.get(sender);
      if (child) return child;
    }
    const current = state.activeTurn;
    if (
      current?.billableTurnId &&
      (!id || current.nativeTurnId === id) &&
      (!sender || !current.primaryThreadId || current.primaryThreadId === sender)
    ) {
      return { billableTurnId: current.billableTurnId };
    }
    const recent = state.recentCompletedCodexTurns ?? [];
    for (let index = recent.length - 1; index >= 0; index--) {
      const receipt = recent[index]!;
      if (sender && receipt.threadId !== sender) continue;
      if (
        id ? receipt.nativeTurnId !== id : current || Date.now() - receipt.completedAtMs > 120_000
      )
        continue;
      if (receipt.billableTurnId) return { billableTurnId: receipt.billableTurnId, receipt };
    }
    if (!sender && id) {
      let candidate: ChildTurn | undefined;
      for (const child of this.history.values()) {
        if (child.nativeId !== id) continue;
        if (candidate) return;
        candidate = child;
      }
      return candidate;
    }
  }

  declareThread(state: ParentState, thread: string, metadata: Frame): void {
    const parent = parentReference(metadata);
    this.declare(state, thread, parent.turn, metadata, parent.thread);
  }

  /** Activity metadata can follow the usage or even the parent's completion.
   * Move the measured calls only, leaving the ledger and all watermarks intact. */
  private resolveModel(state: ParentState, turn: ChildTurn, model: ChildModel): void {
    if (turn.model && turn.model.source !== "inherited" && model.source !== "observed") return;
    const previous = turn.model?.name;
    turn.model = model;
    if (previous === model.name) return;
    const receipt = turn.receipt;
    const parent =
      receipt ??
      (state.activeTurn?.billableTurnId === turn.billableTurnId ? state.activeTurn : undefined);
    const moves = parent?.codexPricingCalls?.resolveChildModel(
      turn.thread,
      turn.nativeId,
      model.name,
    );
    if (!receipt?.usageRecordId || !moves?.length) return;
    this.amend(
      moves.map((move) => ({
        ...move,
        recordId: receipt.usageRecordId,
        day: receipt.day,
        keyId: receipt.keyId,
        deltaInputTokens: 0,
        deltaOutputTokens: 0,
        deltaCachedTokens: 0,
        deltaTotalTokens: 0,
      })),
    );
  }

  declare(
    state: ParentState,
    thread: string,
    parentId?: string,
    item?: Frame,
    sender?: string,
  ): void {
    const previous = this.current.get(thread);
    const prior = this.intents.get(thread);
    const model: ChildModel | undefined =
      typeof item?.model === "string" && item.model.trim()
        ? {
            name: item.model.trim(),
            source: item.type === "collabAgentToolCall" ? "requested" : "observed",
          }
        : undefined;
    const nextTask =
      item?.type === "collabAgentToolCall"
        ? ["spawnAgent", "followupTask", "sendInput"].includes(String(item.tool))
        : item?.type === "subAgentActivity" &&
          ["started", "interacted"].includes(String(item.kind));
    if (item?.status === "failed" || item?.status === "cancelled") return;
    const owner = this.ownerOf(state, parentId, sender);
    if (previous && owner) {
      const target =
        previous.billableTurnId === owner.billableTurnId
          ? previous
          : [...this.history.values()]
              .reverse()
              .find(
                (turn) => turn.thread === thread && turn.billableTurnId === owner.billableTurnId,
              );
      if (target) {
        if (model) this.resolveModel(state, target, model);
        return;
      }
    }
    const sameParent =
      prior &&
      (!sender || !prior.sender || prior.sender === sender) &&
      (!parentId || !prior.parentId || prior.parentId === parentId);
    if (model && sameParent && (!prior.model || model.source === "observed")) prior.model = model;
    if (!nextTask && (item?.type === "subAgentActivity" || item?.type === "collabAgentToolCall"))
      return;
    if (item?.id) {
      const call = JSON.stringify([thread, sender, parentId, item.id]);
      if (this.seenCalls.has(call)) return;
      retain(this.seenCalls, call, true);
    }
    if (!nextTask && previous && !parentId) return;
    if (sameParent) {
      if (sender) prior.sender ??= sender;
      if (parentId && !prior.parentId) {
        prior.parentId = parentId;
        delete prior.owner;
      }
      if (owner && prior.parentId === parentId && parentId) prior.owner = owner;
      return;
    }
    if (prior && !nextTask) return;
    retain(this.intents, thread, {
      ...(parentId ? { parentId } : {}),
      ...(owner ? { owner } : {}),
      ...(sender ? { sender } : {}),
      ...(model ? { model } : {}),
    });
  }

  claim(
    state: ParentState,
    thread: string,
    nativeId: string | undefined,
    params: Frame,
  ): ChildTurn | undefined {
    const parent = parentReference(params);
    const earlier = this.waiting.get(pair(thread, nativeId));
    return this.bind(
      state,
      thread,
      nativeId,
      parent.turn ?? earlier?.parentId,
      parent.thread ?? earlier?.sender,
    );
  }

  private bind(
    state: ParentState,
    thread: string,
    nativeId?: string,
    parentId?: string,
    sender?: string,
  ) {
    const key = pair(thread, nativeId);
    const bound = nativeId ? this.history.get(key) : undefined;
    if (bound) return bound;
    const previous = this.current.get(thread);
    const pending = this.intents.get(thread);
    if (!nativeId && !parentId && !sender && previous) return previous;
    // Metadata may predate the new parent start. Recheck that inference at
    // consumption time, leaving the job queued for the explicit declaration.
    if (
      !parentId &&
      !pending?.parentId &&
      pending?.sender &&
      this.waitingForParent(pending.sender)
    ) {
      delete pending.owner;
      return;
    }
    const intended =
      pending?.owner ??
      (pending ? this.ownerOf(state, pending.parentId, pending.sender) : undefined);
    // A new native ID on a reused thread can precede its task declaration.
    // Only continue implicitly inside the very same live root turn.
    const continued =
      previous &&
      !state.pendingCodexTurn &&
      previous.billableTurnId === state.activeTurn?.billableTurnId;
    let owner: Owner | undefined;
    if (parentId || (sender && !pending && !previous)) {
      const origin = sender ?? (pending?.parentId === parentId ? pending?.sender : undefined);
      owner = this.ownerOf(state, parentId, origin);
    } else if (pending) owner = intended;
    else if (!previous) {
      // The receiver may be announced after its first usage. Wait for the call
      // result instead of charging whichever root happens to be active.
      for (const spawn of this.spawns.values()) if (spawn.sender !== thread) return;
      owner = this.ownerOf(state);
    } else if (continued) owner = previous;
    if (!owner) return;
    const consumes = pending && intended?.billableTurnId === owner.billableTurnId;
    const model: ChildModel | undefined =
      (consumes ? pending.model : undefined) ??
      (previous?.model ? { name: previous.model.name, source: "inherited" } : undefined);
    const turn: ChildTurn = {
      thread,
      billableTurnId: owner.billableTurnId,
      ...(nativeId ? { nativeId } : {}),
      ...(owner.receipt ? { receipt: owner.receipt } : {}),
      ...(model ? { model } : {}),
    };
    if (consumes) this.intents.delete(thread);
    if (nativeId) retain(this.history, key, turn);
    retain(this.current, thread, turn);
    return turn;
  }

  hold(thread: string, nativeId: string | undefined, method: string, params: Frame): void {
    const key = pair(thread, nativeId);
    let pending = this.waiting.get(key);
    if (!pending) {
      pending = { thread, ...(nativeId ? { nativeId } : {}), frames: [] };
      retain(this.waiting, key, pending);
    }
    const parent = parentReference(params);
    const intent = this.intents.get(thread);
    const origin = parent.turn ?? intent?.parentId;
    const sender = parent.thread ?? intent?.sender;
    if (origin) pending.parentId ??= origin;
    if (sender) pending.sender ??= sender;
    // Lifecycle notifications only establish a boundary. Never retain child
    // transcripts or let a burst of text displace a pending token frame.
    if (method === "thread/tokenUsage/updated") {
      if (pending.frames.length >= 128) pending.frames.shift();
      pending.frames.push({ method, params, observedAt: Date.now() });
    } else if (method === "turn/started" && !pending.frames.length) {
      pending.frames.push({
        method,
        params: { threadId: thread, turnId: nativeId },
        observedAt: Date.now(),
      });
    } else if (method === "item/agentMessage/delta" || method === "item/outputText/delta") {
      if (pending.frames.length < 64 && typeof params.delta === "string" && params.delta) {
        pending.frames.push({
          method,
          observedAt: Date.now(),
          params: {
            threadId: thread,
            turnId: nativeId,
            itemId: params.itemId,
            model: params.model,
          },
        });
      }
    }
  }

  /** Resolve parents before descendants even if the deepest frames arrived
   * first. Each successful pass removes a node, including for malformed cycles. */
  ready(state: ParentState): ChildEvent[] {
    const ready: ChildEvent[] = [];
    let count: number;
    do {
      count = this.waiting.size;
      for (const [key, job] of this.waiting) {
        const bound = this.bind(state, job.thread, job.nativeId, job.parentId, job.sender);
        if (!bound || (!bound.receipt && bound.billableTurnId !== state.activeTurn?.billableTurnId))
          continue;
        this.waiting.delete(key);
        ready.push(...job.frames);
      }
    } while (this.waiting.size < count && this.waiting.size);
    return ready;
  }

  /** An absolute A frame may arrive after B already covered that interval.
   * Move only the overlap back to A and keep the shared thread watermark.
   * A settled successor participates in the same correction as A. */
  reconcile(
    state: ParentState,
    turn: ChildTurn,
    current: Counters,
    increment: Counters,
  ): UsageAmendment[] {
    const changes: UsageAmendment[] = [];
    if (!turn.start) throw new Error("Missing child turn boundary");
    const end = (turn.end ??= { ...turn.start });
    const old = { ...end };
    advance(end, current);
    if (this.current.get(turn.thread) === turn || !turn.receipt) return changes;
    let later = false;
    for (const successor of this.history.values()) {
      if (successor === turn) later = true;
      else if (later && successor.thread === turn.thread && successor.start) {
        const start = successor.start;
        const stop = (successor.end ??= { ...start });
        const overlap = { input: 0, output: 0, cached: 0, total: 0 };
        for (const field of fields) {
          const low = Math.max(old[field], start[field]);
          const high = Math.min(end[field], stop[field]);
          overlap[field] = Math.max(0, high - low);
        }
        advance(start, end);
        advance(stop, start);
        if (
          successor.billableTurnId === turn.billableTurnId ||
          !fields.some((field) => overlap[field])
        )
          continue;
        overlap.total = Math.max(overlap.total, overlap.input + overlap.output);
        const receipt = successor.receipt;
        if (receipt) {
          receipt.codexPricingCalls?.deductChild(turn.thread, successor.nativeId, overlap);
          changes.push({
            recordId: receipt.usageRecordId,
            day: receipt.day,
            keyId: receipt.keyId,
            deltaInputTokens: -overlap.input,
            deltaOutputTokens: -overlap.output,
            deltaCachedTokens: -overlap.cached,
            deltaTotalTokens: -overlap.total,
            overlapModel: successor.model?.name ?? "unknown",
          });
        } else if (state.activeTurn?.billableTurnId === successor.billableTurnId) {
          const active = state.activeTurn;
          active.inputTokens -= overlap.input;
          active.outputTokens -= overlap.output;
          active.cachedTokens -= overlap.cached;
          active.totalTokens -= overlap.total;
          active.codexPricingCalls?.deductChild(turn.thread, successor.nativeId, overlap);
        } else continue;
        for (const field of fields) increment[field] += overlap[field];
      }
    }
    return changes;
  }

  settled(receipt: RecentCompletedCodexTurn): void {
    const attach = (owner?: Owner) => {
      if (owner && owner.billableTurnId === receipt.billableTurnId) owner.receipt = receipt;
    };
    for (const turn of this.history.values()) attach(turn);
    for (const turn of this.current.values()) attach(turn);
    for (const intent of this.intents.values()) {
      if (
        !intent.owner &&
        receipt.billableTurnId &&
        receipt.nativeTurnId === intent.parentId &&
        intent.parentId &&
        (!intent.sender || intent.sender === receipt.threadId)
      ) {
        intent.owner = { billableTurnId: receipt.billableTurnId, receipt };
      }
      attach(intent.owner);
    }
  }
}
