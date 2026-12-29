import {
  compareRuntimeModes,
  compareInteractionModes,
  evaluatePermissionMonotonicity,
  intersectRuntimeModes,
  resolveInheritedRuntimeMode,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Ref from "effect/Ref";

export interface DispatchModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface DispatchModeRefusal extends DispatchModes {
  readonly threadId: ThreadId;
  readonly mode: "runtime" | "interaction";
}

/** Recheck target modes under the command lock; the user can raise them after preflight. */
export interface DispatchModeLimitValue extends DispatchModes {
  readonly refused?: Ref.Ref<DispatchModeRefusal | undefined>;
}

export const DispatchModeLimit = Context.Reference<DispatchModeLimitValue | undefined>(
  "t3/orchestration-v2/DispatchModeLimit",
  { defaultValue: () => undefined },
);

export const exceededDispatchModeLimit = (
  limit: DispatchModes,
  modes: DispatchModes,
): "runtime" | "interaction" | undefined => {
  const decision = evaluatePermissionMonotonicity(limit, modes);
  if (decision.ok) return undefined;
  return decision.reasonCode === "PERMISSION_ESCALATION_BLOCKED" ? "runtime" : "interaction";
};

/** The administrator's `limits.maxRuntimeMode`, which applies to every caller, the user included. */
export interface RuntimeModeCeiling {
  readonly organization: string;
  readonly maxRuntimeMode: RuntimeMode;
}

/** A caller's limit, lowered to the ceiling when the caller may otherwise go above it. */
export const narrowToCeiling = <Limit extends DispatchModes>(
  limit: Limit | undefined,
  ceiling: RuntimeModeCeiling | undefined,
): Limit | undefined => {
  if (limit === undefined) return;
  const runtimeMode = intersectRuntimeModes(limit.runtimeMode, ceiling?.maxRuntimeMode);
  return runtimeMode === limit.runtimeMode ? limit : { ...limit, runtimeMode };
};

export function delegationPermission(
  parent: Pick<OrchestrationV2AppThread, "linkOrigin" | keyof DispatchModes>,
  requested: { readonly [Key in keyof DispatchModes]?: DispatchModes[Key] | undefined },
  limit: DispatchModes | undefined,
  ceiling: RuntimeModeCeiling | undefined,
  started?: DispatchModes,
) {
  const access = parent.linkOrigin?.adopted ? undefined : parent.linkOrigin?.access;
  if (access === "read-only") {
    return {
      ok: false,
      reasonCode: "PERMISSION_ESCALATION_BLOCKED",
      stage: "permission",
      commitState: "not_submitted",
      retryable: false,
    } as const;
  }
  const resolved = resolveInheritedRuntimeMode({
    callerMode: intersectRuntimeModes(parent.runtimeMode, started?.runtimeMode),
    taskCeiling: limit?.runtimeMode,
    peerCeiling: access,
    organizationCeiling: ceiling?.maxRuntimeMode,
    requestedMode: requested.runtimeMode,
  });
  if (!resolved.ok) return resolved;
  let interactionMode = parent.interactionMode;
  for (const candidate of [limit, started]) {
    if (candidate && compareInteractionModes(candidate.interactionMode, interactionMode) < 0)
      interactionMode = candidate.interactionMode;
  }
  return evaluatePermissionMonotonicity(
    { runtimeMode: resolved.effectiveCeiling, interactionMode },
    {
      runtimeMode: resolved.runtimeMode,
      interactionMode: requested.interactionMode ?? interactionMode,
    },
  );
}

export interface RuntimeModeCeilingRefusal {
  readonly threadId: ThreadId;
  readonly runtimeMode: RuntimeMode;
  /** `mode`: a thread would be created in or switched to the mode. `turn`: a turn would run in it. */
  readonly refused: "mode" | "turn";
}

/**
 * What a planned command would do above the ceiling, judged by its events so every command that
 * creates a thread, switches its mode, or starts or steers a turn is covered. `runtimeModes` holds
 * the committed mode of each thread a planned run belongs to. Lowering a mode, and commands that
 * start no work, stay open on a thread above the ceiling: they are how its user gets back under.
 */
export const runtimeModeCeilingRefusal = (
  maxRuntimeMode: RuntimeMode,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
  runtimeModes: ReadonlyMap<ThreadId, RuntimeMode>,
): RuntimeModeCeilingRefusal | undefined => {
  const planned = new Map(runtimeModes);
  for (const event of events) {
    if (event.type === "thread.created" || event.type === "thread.runtime-mode-updated") {
      const { runtimeMode } = event.payload;
      planned.set(event.threadId, runtimeMode);
      if (compareRuntimeModes(runtimeMode, maxRuntimeMode) > 0) {
        return { threadId: event.threadId, runtimeMode, refused: "mode" };
      }
    } else if (event.type === "run.created" || event.type === "run-attempt.created") {
      const runtimeMode = planned.get(event.threadId);
      if (runtimeMode !== undefined && compareRuntimeModes(runtimeMode, maxRuntimeMode) > 0) {
        return { threadId: event.threadId, runtimeMode, refused: "turn" };
      }
    }
  }
  return undefined;
};

/** Threads whose committed mode `runtimeModeCeilingRefusal` needs: those a planned run belongs to. */
export const threadsStartingWork = (
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
): ReadonlySet<ThreadId> => {
  const created = new Set<ThreadId>();
  const starting = new Set<ThreadId>();
  for (const event of events) {
    if (event.type === "thread.created") created.add(event.threadId);
    else if (
      (event.type === "run.created" || event.type === "run-attempt.created") &&
      !created.has(event.threadId)
    ) {
      starting.add(event.threadId);
    }
  }
  return starting;
};
