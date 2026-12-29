import { optionalFields } from "../optionalFields.ts";
import { normalizeAgyAcpUsage, type ActiveLease, type ActiveTurnTracker } from "./serverTypes.ts";
import type { TurnSettlement } from "./turnState.ts";

type RpcId = string | number;
interface AgyRequest {
  seq: number;
  clientId: RpcId;
  upstreamId: RpcId;
  rewritten: boolean;
  method: string;
  sessionId?: string;
  requestedModel?: string;
  prompt?: ActiveTurnTracker;
}

interface AgyRpcState {
  nextUpstreamSeq: number;
  usedClientIds: Set<RpcId>;
  activeByUpstreamId: Map<RpcId, AgyRequest>;
}

const AGY_REWRITE_PREFIX = "__t3_agy_";

interface TurnSink {
  appendLeaseResponse(
    lease: ActiveLease,
    text: string,
    item: undefined,
    turn: ActiveTurnTracker,
  ): void;
  flushLeaseTurn(
    lease: ActiveLease,
    status: "error" | "ok" | "interrupted",
    settlement: TurnSettlement,
    turn: ActiveTurnTracker,
  ): void;
}

/**
 * The host owns a current slot per session and enumerates the map on teardown.
 * Move a displaced prompt to a request slot in that same map until its receipt arrives.
 */
export function retainAgyPrompt(lease: ActiveLease, turn: ActiveTurnTracker): boolean {
  const { agySessionId, agyPromptRpcId } = turn;
  if (!agySessionId || agyPromptRpcId === undefined || lease.destroyed) return false;
  const turns = (lease.agyActiveTurnsBySession ??= new Map());
  delete turn.endReason;
  if (turns.get(agySessionId) === turn) turns.delete(agySessionId);
  turns.set(JSON.stringify([agySessionId, agyPromptRpcId, turn.billableTurnId]), turn);
  return true;
}

export function releaseAgyPrompt(lease: ActiveLease, turn: ActiveTurnTracker): void {
  const turns = lease.agyActiveTurnsBySession;
  if (!turns) return;
  for (const [key, value] of turns) {
    if (value === turn) turns.delete(key);
  }
}

function pending(lease: ActiveLease, sid?: string): ActiveTurnTracker[] {
  const turns = new Set(lease.agyActiveTurnsBySession?.values());
  if (lease.activeTurn) turns.add(lease.activeTurn);
  return [...turns].filter((turn) => !turn.flushed && (!sid || turn.agySessionId === sid));
}

export function findAgyPrompt(
  lease: ActiveLease,
  id: RpcId,
  sid?: string,
): ActiveTurnTracker | undefined {
  const matches = pending(lease, sid).filter((turn) => turn.agyPromptRpcId === id);
  // A response without sessionId must identify exactly one outstanding JSON-RPC request.
  return matches.length === 1 ? matches[0] : undefined;
}

export class AgyTurnAccounting {
  private readonly sink: TurnSink;
  private readonly states = new WeakMap<ActiveLease, AgyRpcState>();

  constructor(sink: TurnSink) {
    this.sink = sink;
  }

  private getState(lease: ActiveLease): AgyRpcState {
    let state = this.states.get(lease);
    if (!state) {
      state = { nextUpstreamSeq: 0, usedClientIds: new Set(), activeByUpstreamId: new Map() };
      this.states.set(lease, state);
    }
    return state;
  }

  /**
   * Registers an outbound ACP JSON-RPC request and ensures every upstream request ID is unique
   * across the lease lifetime: first-seen client IDs pass through unchanged (preserving protocol
   * fixtures), while any reused client ID is rewritten to a monotonic `__t3_agy_<n>` ID and
   * translated back on its single matching response.
   */
  rewriteOutgoingAgyLine(lease: ActiveLease, line: string): string {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return line;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const clientId =
        typeof obj.id === "string" || typeof obj.id === "number" ? obj.id : undefined;
      const method = typeof obj.method === "string" ? obj.method : "";
      if (clientId === undefined || !method) return line;

      const state = this.getState(lease);
      const needsRewrite =
        state.usedClientIds.has(clientId) ||
        state.activeByUpstreamId.has(clientId) ||
        (typeof clientId === "string" && clientId.startsWith(AGY_REWRITE_PREFIX));
      const upstreamId: RpcId = needsRewrite
        ? `${AGY_REWRITE_PREFIX}${++state.nextUpstreamSeq}`
        : clientId;
      state.usedClientIds.add(clientId);

      const params =
        obj.params && typeof obj.params === "object"
          ? (obj.params as Record<string, unknown>)
          : null;
      const sessionId =
        typeof params?.sessionId === "string" && params.sessionId.trim()
          ? params.sessionId.trim()
          : undefined;
      let requestedModel: string | undefined;
      if (method === "session/set_model") {
        const m =
          typeof params?.modelId === "string"
            ? params.modelId.trim()
            : typeof params?.model === "string"
              ? params.model.trim()
              : "";
        if (m) requestedModel = m;
      } else if (method === "session/set_config_option") {
        const cfgId =
          typeof params?.configId === "string"
            ? params.configId.trim().toLowerCase()
            : typeof params?.id === "string"
              ? params.id.trim().toLowerCase()
              : "";
        if (cfgId === "model" && typeof params?.value === "string" && params.value.trim()) {
          requestedModel = params.value.trim();
        }
      }
      const prompt =
        method === "session/prompt" ? findAgyPrompt(lease, clientId, sessionId) : undefined;
      if (prompt && needsRewrite) {
        prompt.agyPromptRpcId = upstreamId;
      }
      const seq = (lease.agyModelSeqCounter ?? 0) + 1;
      lease.agyModelSeqCounter = seq;
      state.activeByUpstreamId.set(upstreamId, {
        seq,
        clientId,
        upstreamId,
        rewritten: needsRewrite,
        method,
        ...optionalFields({ sessionId, requestedModel, prompt }),
      });
      if (!needsRewrite) return line;
      const rewrittenObj = { ...obj, id: upstreamId };
      return JSON.stringify(rewrittenObj);
    } catch {
      return line;
    }
  }

  observeAgyStdinModelRequest(lease: ActiveLease, line: string): void {
    this.rewriteOutgoingAgyLine(lease, line);
  }

  inspectAgyStdinPrompt(
    line: string,
  ): { prompt: string; model: string; rpcId?: string | number; sessionId?: string } | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj.method !== "session/prompt") return null;
      const params =
        obj.params && typeof obj.params === "object"
          ? (obj.params as Record<string, unknown>)
          : null;
      const parts: string[] = [];
      if (params) {
        const promptField = params.prompt;
        if (typeof promptField === "string") {
          parts.push(promptField);
        } else if (Array.isArray(promptField)) {
          for (const item of promptField) {
            if (typeof item === "string") parts.push(item);
            else if (item && typeof item === "object") {
              const it = item as Record<string, unknown>;
              if (typeof it.text === "string") parts.push(it.text);
            }
          }
        }
      }
      const rpcId = typeof obj.id === "string" || typeof obj.id === "number" ? obj.id : undefined;
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
      return {
        prompt: parts.join("\n").trim(),
        model: typeof params?.model === "string" && params.model.trim() ? params.model.trim() : "",
        ...optionalFields({ rpcId, sessionId }),
      };
    } catch {
      return null;
    }
  }

  /** P1-06 + P1-13 + P2-13: Scopes Agy updates by sessionId, tracks confirmed ACP model per session, and maps stopReason=cancelled -> interrupted! */
  observeAgyStdoutLine(lease: ActiveLease, line: string): void {
    this.observeAndRewriteAgyStdoutLine(lease, line);
  }

  /**
   * Observes an upstream ACP stdout line for usage/model accounting and translates rewritten
   * upstream RPC IDs back to original client IDs. Returns `null` when a duplicate receipt for
   * an already-consumed upstream RPC ID is dropped.
   */
  observeAndRewriteAgyStdoutLine(lease: ActiveLease, line: string): string | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return line;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return line;
    }
    // P1-06 + P1-R2-05: Strictly bind confirmed models ONLY to an explicit non-empty sessionId, guarded by monotonic seq!
    const rememberAgyModel = (
      sessionId: string | undefined,
      modelId: string | undefined,
      seq?: number,
    ) => {
      const sid = typeof sessionId === "string" ? sessionId.trim() : "";
      const m = typeof modelId === "string" ? modelId.trim() : "";
      if (!sid || !m) return;
      if (!lease.agyConfirmedModelSeqBySession) lease.agyConfirmedModelSeqBySession = new Map();
      const confirmedSeq = lease.agyConfirmedModelSeqBySession.get(sid) ?? 0;
      if (seq !== undefined) {
        if (seq < confirmedSeq) {
          // Late/out-of-order response (e.g. stale session/load arriving after session/set_model or config_option_update): ignore!
          return;
        }
        lease.agyConfirmedModelSeqBySession.set(sid, seq);
      } else {
        const nextSeq = Math.max(confirmedSeq, lease.agyModelSeqCounter ?? 0) + 1;
        lease.agyModelSeqCounter = nextSeq;
        lease.agyConfirmedModelSeqBySession.set(sid, nextSeq);
      }
      if (!lease.agyConfirmedModelBySession) lease.agyConfirmedModelBySession = new Map();
      lease.agyConfirmedModelBySession.set(sid, m);
    };

    const extractAgyModelFromResult = (
      resObj: Record<string, unknown> | null,
    ): string | undefined => {
      if (!resObj) return undefined;
      const modelsObj =
        resObj.models && typeof resObj.models === "object"
          ? (resObj.models as Record<string, unknown>)
          : null;
      if (typeof modelsObj?.currentModelId === "string" && modelsObj.currentModelId.trim()) {
        return modelsObj.currentModelId.trim();
      }
      if (Array.isArray(resObj.configOptions)) {
        for (const opt of resObj.configOptions) {
          if (
            opt &&
            typeof opt === "object" &&
            (opt as Record<string, unknown>).id === "model" &&
            typeof (opt as Record<string, unknown>).currentValue === "string" &&
            ((opt as Record<string, unknown>).currentValue as string).trim()
          ) {
            return ((opt as Record<string, unknown>).currentValue as string).trim();
          }
        }
      }
      if (typeof resObj.currentModelId === "string" && resObj.currentModelId.trim()) {
        return resObj.currentModelId.trim();
      }
      if (typeof resObj.modelId === "string" && resObj.modelId.trim()) {
        return resObj.modelId.trim();
      }
      if (typeof resObj.model === "string" && resObj.model.trim()) {
        return resObj.model.trim();
      }
      return undefined;
    };

    let matchedTurn: ActiveTurnTracker | undefined;
    let outboundLine: string = line;
    if (
      (typeof obj.id === "string" || typeof obj.id === "number") &&
      !obj.method &&
      ("result" in obj || "error" in obj)
    ) {
      const id = obj.id;
      const result =
        obj.result && typeof obj.result === "object" && !Array.isArray(obj.result)
          ? (obj.result as Record<string, unknown>)
          : undefined;
      const sid = result?.sessionId ?? obj.sessionId;
      const sessionId = typeof sid === "string" ? sid.trim() : undefined;
      const sessionResult =
        result && ("models" in result || "configOptions" in result || "sessions" in result);
      const promptResult =
        !sessionResult &&
        (typeof result?.stopReason === "string" ||
          Boolean(
            result?.usage && typeof result.usage === "object" && !Array.isArray(result.usage),
          ));
      const state = this.states.get(lease);
      const request = state?.activeByUpstreamId.get(id);
      if (request && state) {
        // Consume once — any later duplicate receipt for this upstream ID will be dropped!
        state.activeByUpstreamId.delete(id);
        if (request.rewritten) {
          outboundLine = JSON.stringify({ ...obj, id: request.clientId });
        }
        const isModelMethod =
          request.method === "session/new" ||
          request.method === "session/resume" ||
          request.method === "session/fork" ||
          request.method === "session/load" ||
          request.method === "session/set_model" ||
          (request.method === "session/set_config_option" && Boolean(request.requestedModel));
        if (request.method === "session/prompt") {
          matchedTurn = request.prompt ?? findAgyPrompt(lease, id, sessionId);
        } else if (isModelMethod) {
          if (!obj.error) {
            rememberAgyModel(
              sessionId || request.sessionId,
              extractAgyModelFromResult(result ?? null) || request.requestedModel,
              request.seq,
            );
          }
          return outboundLine;
        } else {
          return outboundLine;
        }
      } else if (
        state &&
        (state.usedClientIds.has(id) ||
          (typeof id === "string" && id.startsWith(AGY_REWRITE_PREFIX)))
      ) {
        // Duplicate or late receipt for an already-consumed upstream request ID: drop cleanly!
        return null;
      } else if (promptResult || obj.error) {
        // Runner-created turns (no stdio envelope) still settle via their unique prompt RPC ID.
        matchedTurn = findAgyPrompt(lease, id, sessionId);
      }
      if (!matchedTurn || matchedTurn.flushed) return outboundLine;
    }

    if (obj.method === "session/update") {
      const params =
        obj.params && typeof obj.params === "object"
          ? (obj.params as Record<string, unknown>)
          : null;
      const updSessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
      const upd =
        params?.update && typeof params.update === "object"
          ? (params.update as Record<string, unknown>)
          : null;
      if (upd?.sessionUpdate === "config_option_update" && Array.isArray(upd.configOptions)) {
        for (const opt of upd.configOptions) {
          if (
            opt &&
            typeof opt === "object" &&
            (opt as Record<string, unknown>).id === "model" &&
            typeof (opt as Record<string, unknown>).currentValue === "string"
          ) {
            rememberAgyModel(updSessionId, (opt as Record<string, unknown>).currentValue as string);
          }
        }
      }
      const rpcId = upd?.promptRpcId ?? upd?.rpcId ?? params?.promptRpcId ?? params?.rpcId;
      const directed = typeof rpcId === "string" || typeof rpcId === "number";
      // Untagged chunks belong to the oldest outstanding request in this session.
      const targetTurn = directed
        ? findAgyPrompt(lease, rpcId, updSessionId)
        : !updSessionId
          ? lease.activeTurn
          : pending(lease, updSessionId)[0];
      if (!targetTurn || targetTurn.flushed) return outboundLine;
      // ACP size is the capacity, used is the observation. Neither is billable input.
      if (
        upd?.sessionUpdate === "usage_update" &&
        typeof upd.used === "number" &&
        Number.isFinite(upd.used) &&
        upd.used >= 0
      ) {
        targetTurn.contextTokens = Math.floor(upd.used);
      }
      if (upd?.sessionUpdate === "agent_message_chunk") {
        const content =
          upd.content && typeof upd.content === "object"
            ? (upd.content as Record<string, unknown>)
            : null;
        if (typeof content?.text === "string") {
          this.sink.appendLeaseResponse(lease, content.text, undefined, targetTurn);
        }
      }
      // Capture streaming usage updates using unified T3 native ACP semantics (never double-counting cachedWrite or thoughtTokens)
      const uObj = (upd?.usage ?? upd?.tokenUsage ?? params?.usage) as
        | Record<string, unknown>
        | undefined;
      if (uObj && typeof uObj === "object") {
        const norm = normalizeAgyAcpUsage(uObj);
        if (norm.totalTokens > 0 || norm.inputTokens > 0 || norm.outputTokens > 0) {
          targetTurn.inputTokens = Math.max(targetTurn.inputTokens, norm.inputTokens);
          targetTurn.outputTokens = Math.max(targetTurn.outputTokens, norm.outputTokens);
          targetTurn.cachedTokens = Math.max(targetTurn.cachedTokens, norm.cachedTokens);
          targetTurn.cacheWriteTokens = Math.max(
            targetTurn.cacheWriteTokens,
            norm.cacheWriteTokens,
          );
          targetTurn.totalTokens = Math.max(
            targetTurn.totalTokens,
            Math.max(norm.totalTokens, targetTurn.inputTokens + targetTurn.outputTokens),
          );
        }
      }
      return outboundLine;
    }

    if (matchedTurn) {
      const resObj =
        obj.result && typeof obj.result === "object"
          ? (obj.result as Record<string, unknown>)
          : null;
      const usage =
        resObj?.usage && typeof resObj.usage === "object"
          ? (resObj.usage as Record<string, unknown>)
          : null;
      const norm = usage ? normalizeAgyAcpUsage(usage) : null;
      const inputTokens =
        norm && norm.hasExplicitInput ? norm.inputTokens : matchedTurn.inputTokens;
      const outputTokens =
        norm && norm.hasExplicitOutput ? norm.outputTokens : matchedTurn.outputTokens;
      const cachedTokens =
        norm && norm.hasExplicitCachedRead
          ? norm.cachedTokens
          : Math.min(inputTokens, matchedTurn.cachedTokens);
      const cacheWriteTokens =
        norm && norm.hasExplicitCachedWrite
          ? norm.cacheWriteTokens
          : Math.min(Math.max(0, inputTokens - cachedTokens), matchedTurn.cacheWriteTokens);
      const computedSum = inputTokens + outputTokens;
      const hasExplicitFinalCounts = Boolean(
        norm && (norm.hasExplicitInput || norm.hasExplicitOutput),
      );
      const totalTokens =
        norm && norm.hasExplicitTotal
          ? Math.max(norm.totalTokens, computedSum)
          : hasExplicitFinalCounts
            ? computedSum
            : computedSum > 0
              ? computedSum
              : matchedTurn.totalTokens;
      // P2-13: Map native ACP stopReason="cancelled" / "canceled" to "interrupted" instead of "ok"!
      const rawStopReason =
        typeof resObj?.stopReason === "string" ? resObj.stopReason.trim().toLowerCase() : "";
      const status: "ok" | "error" | "interrupted" = obj.error
        ? "error"
        : rawStopReason === "cancelled" ||
            rawStopReason === "canceled" ||
            rawStopReason === "interrupted"
          ? "interrupted"
          : rawStopReason === "error" || rawStopReason === "failed"
            ? "error"
            : "ok";
      const finalModel =
        extractAgyModelFromResult(resObj) ||
        (matchedTurn.model && matchedTurn.model !== "agy" ? matchedTurn.model : "") ||
        (matchedTurn.agySessionId
          ? lease.agyConfirmedModelBySession?.get(matchedTurn.agySessionId)
          : undefined) ||
        "agy";
      this.sink.flushLeaseTurn(
        lease,
        status,
        {
          model: finalModel,
          inputTokens,
          outputTokens,
          cachedTokens,
          // P1-06: Always pass explicit cacheWriteTokens (including 0) so flushLeaseTurn never falls back to stale streaming value!
          cacheWriteTokens,
          totalTokens,
        },
        matchedTurn,
      );
    }
    return outboundLine;
  }
}
