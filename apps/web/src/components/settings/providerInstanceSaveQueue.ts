import type {
  EnvironmentId,
  ProjectId,
  ProjectSettingsOverrides,
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

const TOP_LEVEL_KEYS = [
  "enabled",
  "usageAccess",
  "displayName",
  "accentColor",
  "environment",
] as const;
type TopLevelInstanceKey = (typeof TOP_LEVEL_KEYS)[number];

export interface ProviderInstanceFieldDelta {
  readonly key: string;
  readonly hasKey: boolean;
  readonly value: unknown;
}

export interface ProviderInstanceTopLevelDelta {
  readonly key: TopLevelInstanceKey;
  readonly hasKey: boolean;
  readonly value: unknown;
}

export interface ProviderInstancePatch {
  readonly topLevel: ReadonlyArray<ProviderInstanceTopLevelDelta>;
  readonly config: ReadonlyArray<ProviderInstanceFieldDelta>;
}

export interface ProviderInstancePersistOutcome {
  readonly ok: boolean;
  readonly confirmedInstance?: ProviderInstanceConfig | undefined;
}

export type ProviderInstancePersistExecutor = (
  previous: ProviderInstanceConfig,
  next: ProviderInstanceConfig,
) => Promise<ProviderInstancePersistOutcome>;

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(",")}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(rec[k])}`).join(",")}}`;
}

function normalizeConfigObj(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const rec = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (v !== undefined) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function diffProviderInstancePatch(
  previous: ProviderInstanceConfig,
  next: ProviderInstanceConfig,
): ProviderInstancePatch {
  const topLevel: ProviderInstanceTopLevelDelta[] = [];
  const prevRec = previous as unknown as Record<string, unknown>;
  const nextRec = next as unknown as Record<string, unknown>;
  for (const key of TOP_LEVEL_KEYS) {
    const prevHas =
      Object.prototype.hasOwnProperty.call(prevRec, key) && prevRec[key] !== undefined;
    const nextHas =
      Object.prototype.hasOwnProperty.call(nextRec, key) && nextRec[key] !== undefined;
    if (
      prevHas !== nextHas ||
      (prevHas && stableSerialize(prevRec[key]) !== stableSerialize(nextRec[key]))
    ) {
      topLevel.push({ key, hasKey: nextHas, value: nextHas ? nextRec[key] : undefined });
    }
  }

  const config: ProviderInstanceFieldDelta[] = [];
  const prevCfg = normalizeConfigObj(previous.config) ?? {};
  const nextCfg = normalizeConfigObj(next.config) ?? {};
  const allConfigKeys = new Set([...Object.keys(prevCfg), ...Object.keys(nextCfg)]);
  for (const key of allConfigKeys) {
    const prevHas = Object.prototype.hasOwnProperty.call(prevCfg, key);
    const nextHas = Object.prototype.hasOwnProperty.call(nextCfg, key);
    if (
      prevHas !== nextHas ||
      (prevHas && stableSerialize(prevCfg[key]) !== stableSerialize(nextCfg[key]))
    ) {
      config.push({ key, hasKey: nextHas, value: nextHas ? nextCfg[key] : undefined });
    }
  }
  return { topLevel, config };
}

export function applyProviderInstancePatch(
  base: ProviderInstanceConfig,
  patch: ProviderInstancePatch,
): ProviderInstanceConfig {
  const nextRec: Record<string, unknown> = { ...(base as unknown as Record<string, unknown>) };
  for (const delta of patch.topLevel) {
    if (delta.hasKey) {
      nextRec[delta.key] = delta.value;
    } else {
      delete nextRec[delta.key];
    }
  }
  if (patch.config.length > 0) {
    const nextCfg: Record<string, unknown> = { ...normalizeConfigObj(base.config) };
    for (const delta of patch.config) {
      if (delta.hasKey) {
        nextCfg[delta.key] = delta.value;
      } else {
        delete nextCfg[delta.key];
      }
    }
    if (Object.keys(nextCfg).length > 0) {
      nextRec.config = nextCfg;
    } else {
      delete nextRec.config;
    }
  }
  return nextRec as unknown as ProviderInstanceConfig;
}

export type ProviderInstancePatchOutcome = "saved" | "superseded" | "failed";

type QueuedPatchItem = {
  readonly kind: "patch";
  readonly patch: ProviderInstancePatch;
  readonly execute: ProviderInstancePersistExecutor;
  readonly shouldCommit?: () => Promise<boolean>;
  readonly resolve: (outcome: ProviderInstancePatchOutcome) => void;
};

type QueuedRemoveItem = {
  readonly kind: "remove";
  readonly mode: "reset" | "delete";
  readonly driver: ProviderDriverKind;
  readonly execute: () => Promise<boolean>;
  readonly resolve: (ok: boolean) => void;
  readonly promise: Promise<boolean>;
  readonly supersededWaiters: Array<(outcome: ProviderInstancePatchOutcome) => void>;
};

type QueuedLaneItem = QueuedPatchItem | QueuedRemoveItem;

type InFlightLaneItem =
  | {
      readonly kind: "patch";
      readonly patch: ProviderInstancePatch;
      readonly submitted: ProviderInstanceConfig;
    }
  | {
      readonly kind: "remove";
      readonly mode: "reset" | "delete";
      readonly driver: ProviderDriverKind;
    };

interface InstanceSaveLane {
  serverInstance: ProviderInstanceConfig;
  latestConfirmed: ProviderInstanceConfig | null;
  /** FIFO list of serialized confirmed instances awaiting their config-stream echoes (R19-P1-02). */
  ackEchoKeys: string[];
  inFlight: InFlightLaneItem | null;
  queued: QueuedLaneItem[];
  generation: number;
  version: number;
  cachedServerRef: ProviderInstanceConfig | undefined;
  cachedVersion: number;
  cachedOptimistic: ProviderInstanceConfig | undefined;
}

const lanes = new Map<string, InstanceSaveLane>();
const listeners = new Map<string, Set<() => void>>();

function notifyLane(laneKey: string) {
  const lane = lanes.get(laneKey);
  if (lane) lane.version += 1;
  const subs = listeners.get(laneKey);
  if (!subs) return;
  for (const listener of subs) {
    listener();
  }
}

function subscribeLane(laneKey: string, listener: () => void): () => void {
  let subs = listeners.get(laneKey);
  if (!subs) {
    subs = new Set();
    listeners.set(laneKey, subs);
  }
  subs.add(listener);
  return () => {
    subs.delete(listener);
    if (subs.size === 0) {
      listeners.delete(laneKey);
    }
  };
}

export function providerInstanceSaveLaneKey(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
): string {
  return `${environmentId}\0${instanceId}`;
}

function confirmedBaseOf(lane: InstanceSaveLane): ProviderInstanceConfig {
  return lane.latestConfirmed ?? lane.serverInstance;
}

function computeOptimisticInstance(
  lane: InstanceSaveLane,
  fallbackServer: ProviderInstanceConfig,
): ProviderInstanceConfig {
  const base = lane.latestConfirmed ?? fallbackServer;
  let current = base;
  if (lane.inFlight !== null) {
    current =
      lane.inFlight.kind === "patch"
        ? applyProviderInstancePatch(current, lane.inFlight.patch)
        : lane.inFlight.mode === "reset"
          ? { driver: lane.inFlight.driver }
          : current;
  }
  for (const item of lane.queued) {
    current =
      item.kind === "patch"
        ? applyProviderInstancePatch(current, item.patch)
        : item.mode === "reset"
          ? { driver: item.driver }
          : current;
  }
  return current;
}

function maybeCleanupIdleLane(laneKey: string) {
  const lane = lanes.get(laneKey);
  if (
    lane &&
    lane.inFlight === null &&
    lane.queued.length === 0 &&
    lane.latestConfirmed === null &&
    lane.ackEchoKeys.length === 0
  ) {
    lanes.delete(laneKey);
  }
}

/**
 * Reconciles an incoming server settings stream snapshot with the lane's acknowledged echo FIFO.
 * Intermediate echoes (e.g. Echo A arriving after ACK B on local -> remote -> local) never revert
 * `latestConfirmed` back to stale state (R19-P1-02).
 */
export function reconcileProviderInstanceServerSnapshot(
  laneKey: string,
  serverInstance: ProviderInstanceConfig,
): void {
  const lane = lanes.get(laneKey);
  if (!lane) return;
  if (serverInstance === lane.serverInstance) {
    return;
  }
  const incomingKey = stableSerialize(serverInstance);
  const prevServerKey = stableSerialize(lane.serverInstance);
  lane.serverInstance = serverInstance;

  if (lane.ackEchoKeys.length > 0) {
    const matchIndex = lane.ackEchoKeys.indexOf(incomingKey);
    if (matchIndex >= 0) {
      // Consume this echo and any older echoes skipped by coalescing.
      lane.ackEchoKeys.splice(0, matchIndex + 1);
      if (lane.ackEchoKeys.length === 0) {
        lane.latestConfirmed = null;
      }
      notifyLane(laneKey);
      maybeCleanupIdleLane(laneKey);
      return;
    }
    if (incomingKey === prevServerKey) {
      return;
    }
    // Genuine external edit from another client/tab: adopt it as the new authoritative server base.
    lane.ackEchoKeys = [];
    lane.latestConfirmed = null;
    notifyLane(laneKey);
    maybeCleanupIdleLane(laneKey);
    return;
  }

  if (incomingKey === prevServerKey) {
    return;
  }
  lane.latestConfirmed = null;
  notifyLane(laneKey);
  maybeCleanupIdleLane(laneKey);
}

/**
 * Reconciles all active save lanes for an environment against the latest server
 * `settings.providerInstances` map, including instances that reverted to defaults.
 */
export function reconcileEnvironmentProviderInstanceSnapshots(
  environmentId: EnvironmentId,
  providerInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
): void {
  const prefix = `${environmentId}\0`;
  for (const [laneKey, lane] of lanes) {
    if (!laneKey.startsWith(prefix)) continue;
    const instanceId = laneKey.slice(prefix.length);
    const serverInstance = providerInstances?.[instanceId] ?? {
      driver: lane.serverInstance.driver,
    };
    reconcileProviderInstanceServerSnapshot(laneKey, serverInstance);
  }
}

function pumpLane(laneKey: string) {
  const lane = lanes.get(laneKey);
  if (!lane || lane.inFlight !== null) return;
  const nextItem = lane.queued.shift();
  if (!nextItem) {
    maybeCleanupIdleLane(laneKey);
    return;
  }

  const generation = lane.generation;

  if (nextItem.kind === "remove") {
    lane.inFlight = {
      kind: "remove",
      mode: nextItem.mode,
      driver: nextItem.driver,
    };
    notifyLane(laneKey);

    void nextItem
      .execute()
      .then(
        (ok) => ok,
        () => false,
      )
      .then((ok) => {
        // Check exact lane object identity so stale callbacks from a replaced lane can never touch a new lane (R20-P1-02).
        const activeLane = lanes.get(laneKey);
        if (activeLane !== lane || activeLane.generation !== generation) {
          nextItem.resolve(false);
          for (const notifyPatch of nextItem.supersededWaiters) {
            notifyPatch("failed");
          }
          return;
        }
        activeLane.inFlight = null;
        if (ok) {
          if (nextItem.mode === "delete") {
            activeLane.generation += 1;
            const dropped = activeLane.queued.splice(0);
            for (const item of dropped) {
              if (item.kind === "patch") {
                item.resolve("superseded");
              } else {
                item.resolve(item.mode === "delete");
                for (const notifyPatch of item.supersededWaiters) {
                  notifyPatch("superseded");
                }
              }
            }
            lanes.delete(laneKey);
            nextItem.resolve(true);
            for (const notifyPatch of nextItem.supersededWaiters) {
              notifyPatch("superseded");
            }
            notifyLane(laneKey);
            return;
          }
          // Reset succeeded: shift confirmed baseline to fresh default instance so queued edits never resurrect old fields (R20-P1-02).
          const defaultInstance: ProviderInstanceConfig = { driver: nextItem.driver };
          const defaultKey = stableSerialize(defaultInstance);
          const serverKey = stableSerialize(activeLane.serverInstance);
          if (activeLane.ackEchoKeys.length === 0 && defaultKey === serverKey) {
            activeLane.latestConfirmed = null;
          } else {
            activeLane.latestConfirmed = defaultInstance;
            activeLane.ackEchoKeys.push(defaultKey);
          }
        }
        nextItem.resolve(ok);
        for (const notifyPatch of nextItem.supersededWaiters) {
          notifyPatch(ok ? "superseded" : "failed");
        }
        notifyLane(laneKey);
        pumpLane(laneKey);
      });
    return;
  }

  const initialBase = confirmedBaseOf(lane);
  const initialSubmitted = applyProviderInstancePatch(initialBase, nextItem.patch);
  lane.inFlight = { kind: "patch", patch: nextItem.patch, submitted: initialSubmitted };
  notifyLane(laneKey);

  const runPatch = async (): Promise<{
    readonly skipped: boolean;
    readonly submitted: ProviderInstanceConfig;
    readonly outcome: ProviderInstancePersistOutcome;
  }> => {
    if (nextItem.shouldCommit) {
      let allow = false;
      try {
        allow = await nextItem.shouldCommit();
      } catch {
        allow = false;
      }
      const activeBeforeExec = lanes.get(laneKey);
      if (activeBeforeExec !== lane || activeBeforeExec.generation !== generation) {
        return { skipped: false, submitted: initialSubmitted, outcome: { ok: false } };
      }
      if (!allow) {
        return { skipped: true, submitted: initialSubmitted, outcome: { ok: true } };
      }
    }
    const base = confirmedBaseOf(lane);
    const submitted = applyProviderInstancePatch(base, nextItem.patch);
    lane.inFlight = { kind: "patch", patch: nextItem.patch, submitted };
    const outcome = await nextItem.execute(base, submitted).then(
      (res) => res,
      () => ({ ok: false }) satisfies ProviderInstancePersistOutcome,
    );
    return { skipped: false, submitted, outcome };
  };

  void runPatch().then(({ skipped, submitted, outcome }) => {
    const activeLane = lanes.get(laneKey);
    if (activeLane !== lane || activeLane.generation !== generation) {
      nextItem.resolve("failed");
      return;
    }
    activeLane.inFlight = null;
    if (skipped) {
      nextItem.resolve("saved");
      notifyLane(laneKey);
      pumpLane(laneKey);
      return;
    }
    if (outcome.ok) {
      const confirmed = outcome.confirmedInstance ?? submitted;
      const confirmedKey = stableSerialize(confirmed);
      const serverKey = stableSerialize(activeLane.serverInstance);
      // Only treat as already echoed when NO earlier acknowledged echoes are still in flight (R19-P1-02).
      if (activeLane.ackEchoKeys.length === 0 && confirmedKey === serverKey) {
        activeLane.latestConfirmed = null;
      } else {
        activeLane.latestConfirmed = confirmed;
        activeLane.ackEchoKeys.push(confirmedKey);
      }
    }
    nextItem.resolve(outcome.ok ? "saved" : "failed");
    notifyLane(laneKey);
    pumpLane(laneKey);
  });
}

function getOrCreateLane(
  laneKey: string,
  serverInstance: ProviderInstanceConfig,
): InstanceSaveLane {
  let lane = lanes.get(laneKey);
  if (!lane) {
    lane = {
      serverInstance,
      latestConfirmed: null,
      ackEchoKeys: [],
      inFlight: null,
      queued: [],
      generation: 0,
      version: 0,
      cachedServerRef: undefined,
      cachedVersion: -1,
      cachedOptimistic: undefined,
    };
    lanes.set(laneKey, lane);
  }
  return lane;
}

/**
 * Detailed variant distinguishing real save failure (`"failed"`) from being cleanly superseded
 * by a succeeding reset/delete barrier (`"superseded"`, R22-P2-02).
 */
export function enqueueProviderInstancePatchDetailed(input: {
  readonly laneKey: string;
  readonly serverInstance: ProviderInstanceConfig;
  readonly patch: ProviderInstancePatch;
  readonly execute: ProviderInstancePersistExecutor;
  readonly shouldCommit?: () => Promise<boolean>;
}): Promise<ProviderInstancePatchOutcome> {
  if (input.patch.topLevel.length === 0 && input.patch.config.length === 0) {
    return Promise.resolve("saved");
  }
  const lane = getOrCreateLane(input.laneKey, input.serverInstance);
  return new Promise<ProviderInstancePatchOutcome>((resolve) => {
    lane.queued.push({
      kind: "patch",
      patch: input.patch,
      execute: input.execute,
      ...(input.shouldCommit ? { shouldCommit: input.shouldCommit } : {}),
      resolve,
    });
    notifyLane(input.laneKey);
    pumpLane(input.laneKey);
  });
}

/**
 * Enqueues an instance-level field patch on a module-scoped serial lane keyed by
 * `(environmentId, instanceId)`. Survives editor unmount / card switching (R19-P1-01),
 * serializes config + enabled + usageAccess + displayName + environment uniformly (R19-P1-03),
 * and re-applies queued patches against confirmed server state after any failure.
 */
export function enqueueProviderInstancePatch(input: {
  readonly laneKey: string;
  readonly serverInstance: ProviderInstanceConfig;
  readonly patch: ProviderInstancePatch;
  readonly execute: ProviderInstancePersistExecutor;
}): Promise<boolean> {
  return enqueueProviderInstancePatchDetailed(input).then((outcome) => outcome === "saved");
}

/**
 * Enqueues a serial reset/delete barrier on the instance save lane (R20-P1-02).
 * Resets advance the confirmed baseline to `{ driver }`; deletes cancel trailing edits.
 */
export function enqueueProviderInstanceRemoveBarrier(input: {
  readonly laneKey: string;
  readonly driver: ProviderDriverKind;
  readonly serverInstance: ProviderInstanceConfig;
  readonly mode: "reset" | "delete";
  readonly execute: () => Promise<boolean>;
}): Promise<boolean> {
  const lane = getOrCreateLane(input.laneKey, input.serverInstance);

  // R23-P2-02: Coalesce duplicate pending same-mode barriers so cleanup executes once and
  // previously superseded patches NEVER receive a premature `"failed"` while the barrier is still pending!
  const existingSameModeIdx = lane.queued.findIndex(
    (item): item is QueuedRemoveItem => item.kind === "remove" && item.mode === input.mode,
  );
  if (existingSameModeIdx >= 0) {
    const existingBarrier = lane.queued[existingSameModeIdx] as QueuedRemoveItem;
    const extraDropped = lane.queued.splice(0);
    for (const item of extraDropped) {
      if (item === existingBarrier) continue;
      if (item.kind === "patch") {
        existingBarrier.supersededWaiters.push(item.resolve);
      } else {
        existingBarrier.supersededWaiters.push(...item.supersededWaiters);
        void existingBarrier.promise.then((ok) => item.resolve(ok));
      }
    }
    lane.queued.push(existingBarrier);
    notifyLane(input.laneKey);
    pumpLane(input.laneKey);
    return existingBarrier.promise;
  }

  const dropped = lane.queued.splice(0);
  const supersededWaiters: Array<(outcome: ProviderInstancePatchOutcome) => void> = [];
  const supersededBarriers: Array<(ok: boolean) => void> = [];
  for (const item of dropped) {
    if (item.kind === "patch") {
      supersededWaiters.push(item.resolve);
    } else {
      supersededWaiters.push(...item.supersededWaiters);
      supersededBarriers.push(item.resolve);
    }
  }

  let resolveBarrier!: (ok: boolean) => void;
  const barrierPromise = new Promise<boolean>((resolve) => {
    resolveBarrier = resolve;
  });
  const barrierItem: QueuedRemoveItem = {
    kind: "remove",
    mode: input.mode,
    driver: input.driver,
    execute: input.execute,
    resolve: (ok) => {
      resolveBarrier(ok);
      for (const resolvePrev of supersededBarriers) {
        resolvePrev(ok);
      }
    },
    promise: barrierPromise,
    supersededWaiters,
  };
  lane.queued.push(barrierItem);
  notifyLane(input.laneKey);
  pumpLane(input.laneKey);
  return barrierPromise;
}

/** Cancels queued saves and clears state when an instance is explicitly deleted or reset. */
export function clearProviderInstanceSaveLane(laneKey: string): void {
  const lane = lanes.get(laneKey);
  if (!lane) return;
  lane.generation += 1;
  const dropped = lane.queued.splice(0);
  for (const item of dropped) {
    if (item.kind === "patch") {
      item.resolve("failed");
    } else {
      item.resolve(false);
      for (const notifyPatch of item.supersededWaiters) {
        notifyPatch("failed");
      }
    }
  }
  lanes.delete(laneKey);
  notifyLane(laneKey);
}

/** Reads the current optimistic instance snapshot (for tests and non-React callers). */
export function getOptimisticProviderInstance(
  laneKey: string,
  serverInstance: ProviderInstanceConfig,
): ProviderInstanceConfig {
  const lane = lanes.get(laneKey);
  if (!lane) return serverInstance;
  if (
    lane.cachedServerRef === serverInstance &&
    lane.cachedVersion === lane.version &&
    lane.cachedOptimistic
  ) {
    return lane.cachedOptimistic;
  }
  const optimistic = computeOptimisticInstance(lane, serverInstance);
  lane.cachedServerRef = serverInstance;
  lane.cachedVersion = lane.version;
  lane.cachedOptimistic = optimistic;
  return optimistic;
}

/**
 * Returns the effective instance map for an environment by overlaying every active save lane's
 * optimistic snapshot onto the latest server snapshot (R21-P1-01).
 */
export function readEffectiveEnvironmentProviderInstances(
  environmentId: EnvironmentId,
  serverProviderInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
): Record<string, ProviderInstanceConfig> {
  const effective: Record<string, ProviderInstanceConfig> = {
    ...serverProviderInstances,
  };
  const prefix = `${environmentId}\0`;
  for (const [laneKey, lane] of lanes) {
    if (!laneKey.startsWith(prefix)) continue;
    const instanceId = laneKey.slice(prefix.length);
    const serverInstance = serverProviderInstances?.[instanceId] ?? lane.serverInstance;
    effective[instanceId] = getOptimisticProviderInstance(laneKey, serverInstance);
  }
  return effective;
}

export function useOptimisticProviderInstance(
  laneKey: string,
  serverInstance: ProviderInstanceConfig,
): ProviderInstanceConfig {
  return useSyncExternalStore(
    (onStoreChange) => subscribeLane(laneKey, onStoreChange),
    () => getOptimisticProviderInstance(laneKey, serverInstance),
    () => serverInstance,
  );
}

export type TrackedProjectProviderOverrides = Readonly<
  Record<
    string,
    {
      readonly providerInstances?: Readonly<
        Record<string, { readonly enabled?: boolean | undefined }>
      >;
    }
  >
>;

interface InFlightProjectOverrideWrite {
  readonly desiredEnabled: boolean | undefined;
  readonly promise: Promise<boolean>;
  readonly settle: (ok: boolean) => void;
}

interface ProjectOverrideTrack {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly instanceId: ProviderInstanceId;
  lastServerValue: boolean | undefined;
  confirmedPendingEcho: { readonly value: boolean | undefined } | null;
  /** FIFO list of confirmed values awaiting their settings-stream echoes (R28-P1-03). */
  ackEchoValues: Array<boolean | undefined>;
  inFlight: InFlightProjectOverrideWrite[];
}

const projectOverrideTracks = new Map<string, ProjectOverrideTrack>();

function projectOverrideTrackKey(
  environmentId: EnvironmentId,
  projectId: string,
  instanceId: ProviderInstanceId,
): string {
  return `${environmentId}\0${projectId}\0${instanceId}`;
}

function readServerProjectOverrideValue(
  serverOverrides: TrackedProjectProviderOverrides | undefined,
  projectId: string,
  instanceId: string,
): boolean | undefined {
  return serverOverrides?.[projectId]?.providerInstances?.[instanceId]?.enabled;
}

function maybeCleanupProjectOverrideTrack(key: string) {
  const track = projectOverrideTracks.get(key);
  if (
    track &&
    track.inFlight.length === 0 &&
    track.confirmedPendingEcho === null &&
    track.ackEchoValues.length === 0
  ) {
    projectOverrideTracks.delete(key);
  }
}

/**
 * Registers an in-flight project-level provider enable/disable write so shared host Connect/Disconnect
 * immediately sees both unacknowledged in-flight writes and confirmed-but-not-yet-echoed writes (R23-P1-01).
 */
export function trackEnvironmentProjectProviderOverrideWrite(input: {
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<string>;
  readonly instanceId: ProviderInstanceId;
  readonly desiredEnabled: boolean | undefined;
  readonly serverOverrides: TrackedProjectProviderOverrides | undefined;
}): { readonly onSaved: () => void; readonly onFailed: () => void } {
  const entries: Array<{ readonly key: string; readonly write: InFlightProjectOverrideWrite }> = [];

  for (const projectId of input.projectIds) {
    const key = projectOverrideTrackKey(input.environmentId, projectId, input.instanceId);
    const serverVal = readServerProjectOverrideValue(
      input.serverOverrides,
      projectId,
      input.instanceId,
    );
    let track = projectOverrideTracks.get(key);
    if (!track) {
      track = {
        environmentId: input.environmentId,
        projectId,
        instanceId: input.instanceId,
        lastServerValue: serverVal,
        confirmedPendingEcho: null,
        ackEchoValues: [],
        inFlight: [],
      };
      projectOverrideTracks.set(key, track);
    } else {
      track.lastServerValue = serverVal;
    }

    let settle!: (ok: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const write: InFlightProjectOverrideWrite = {
      desiredEnabled: input.desiredEnabled,
      promise,
      settle,
    };
    track.inFlight.push(write);
    entries.push({ key, write });
  }

  let finished = false;
  const finish = (ok: boolean) => {
    if (finished) return;
    finished = true;
    for (const { key, write } of entries) {
      const track = projectOverrideTracks.get(key);
      if (track) {
        const idx = track.inFlight.indexOf(write);
        if (idx >= 0) track.inFlight.splice(idx, 1);
        if (ok) {
          if (track.ackEchoValues.length === 0 && track.lastServerValue === write.desiredEnabled) {
            track.confirmedPendingEcho = null;
          } else {
            track.confirmedPendingEcho = { value: write.desiredEnabled };
            if (
              track.ackEchoValues.length === 0 ||
              track.ackEchoValues[track.ackEchoValues.length - 1] !== write.desiredEnabled
            ) {
              track.ackEchoValues.push(write.desiredEnabled);
            }
          }
        }
        maybeCleanupProjectOverrideTrack(key);
      }
      write.settle(ok);
    }
  };

  return {
    onSaved: () => finish(true),
    onFailed: () => finish(false),
  };
}

/** Reconciles server settings stream echoes for tracked project provider overrides (R23-P1-01 / R28-P1-03). */
export function reconcileEnvironmentProjectProviderOverrides(
  environmentId: EnvironmentId,
  serverOverrides: TrackedProjectProviderOverrides | undefined,
): void {
  const prefix = `${environmentId}\0`;
  for (const [key, track] of projectOverrideTracks) {
    if (!key.startsWith(prefix)) continue;
    const incoming = readServerProjectOverrideValue(
      serverOverrides,
      track.projectId,
      track.instanceId,
    );
    const prevServer = track.lastServerValue;
    if (incoming === prevServer) {
      continue;
    }
    track.lastServerValue = incoming;
    if (track.ackEchoValues.length > 0) {
      const matchIndex = track.ackEchoValues.indexOf(incoming);
      if (matchIndex >= 0) {
        track.ackEchoValues.splice(0, matchIndex + 1);
        if (track.ackEchoValues.length === 0) {
          track.confirmedPendingEcho = null;
        }
      } else {
        track.ackEchoValues.length = 0;
        track.confirmedPendingEcho = null;
      }
    } else if (track.confirmedPendingEcho !== null) {
      track.confirmedPendingEcho = null;
    }
    maybeCleanupProjectOverrideTrack(key);
  }
  const legacyQueue = legacyProjectOverrideQueues.get(environmentId);
  if (legacyQueue) {
    for (const [key, overlay] of legacyQueue.confirmedOverlays) {
      const incoming = readServerProjectOverrideValue(
        serverOverrides,
        overlay.projectId,
        overlay.instanceId,
      );
      const prevServer = overlay.lastServerValue;
      if (incoming === prevServer) {
        continue;
      }
      overlay.lastServerValue = incoming;
      const matchIndex = overlay.ackEchoValues.indexOf(incoming);
      if (matchIndex >= 0) {
        overlay.ackEchoValues.splice(0, matchIndex + 1);
        if (overlay.ackEchoValues.length === 0) {
          legacyQueue.confirmedOverlays.delete(key);
        }
      } else {
        // Genuine external edit from another client/tab: adopt server state.
        legacyQueue.confirmedOverlays.delete(key);
      }
    }
    maybeCleanupLegacyProjectOverrideQueue(environmentId);
  }
}

interface LegacyProjectOverrideOverlay {
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  /** Latest confirmed value awaiting final stream echo (`undefined` = reset/deleted). */
  latestConfirmed: boolean | undefined;
  /** Ordered FIFO queue of confirmed values awaiting settings-stream echoes (R28-P1-03). */
  ackEchoValues: Array<boolean | undefined>;
  lastServerValue: boolean | undefined;
}

interface LegacyProjectOverrideQueueItem {
  readonly projectIds: ReadonlyArray<ProjectId>;
  readonly instanceId: ProviderInstanceId;
  readonly desiredEnabled: boolean | undefined;
  readonly readLatestServerOverrides: () =>
    | Readonly<Record<ProjectId, ProjectSettingsOverrides>>
    | undefined;
  readonly dispatch: (
    confirmedBase: Readonly<Record<ProjectId, ProjectSettingsOverrides>>,
    callbacks: { readonly onSaved: () => void; readonly onFailed: () => void },
  ) => void;
}

interface LegacyProjectOverrideQueue {
  inFlight: LegacyProjectOverrideQueueItem | null;
  queued: LegacyProjectOverrideQueueItem[];
  confirmedOverlays: Map<string, LegacyProjectOverrideOverlay>;
}

const legacyProjectOverrideQueues = new Map<EnvironmentId, LegacyProjectOverrideQueue>();

function maybeCleanupLegacyProjectOverrideQueue(environmentId: EnvironmentId): void {
  const queue = legacyProjectOverrideQueues.get(environmentId);
  if (
    queue &&
    queue.inFlight === null &&
    queue.queued.length === 0 &&
    queue.confirmedOverlays.size === 0
  ) {
    legacyProjectOverrideQueues.delete(environmentId);
  }
}

function buildConfirmedLegacyProjectOverrides(
  queue: LegacyProjectOverrideQueue,
  serverOverrides: Readonly<Record<ProjectId, ProjectSettingsOverrides>> | undefined,
): Record<ProjectId, ProjectSettingsOverrides> {
  const result = {} as Record<ProjectId, ProjectSettingsOverrides>;
  for (const [projectId, entry] of Object.entries(serverOverrides ?? {})) {
    if (!entry) continue;
    const providerInstances: Record<string, { readonly enabled?: boolean }> = {};
    for (const [instId, instEntry] of Object.entries(entry.providerInstances ?? {})) {
      if (instEntry) {
        providerInstances[instId] = { ...instEntry };
      }
    }
    result[projectId as ProjectId] = {
      ...entry,
      ...(entry.providerInstances !== undefined ? { providerInstances } : {}),
    };
  }
  for (const overlay of queue.confirmedOverlays.values()) {
    const existing = result[overlay.projectId];
    const nextInstances: Record<string, { readonly enabled?: boolean }> = {
      ...existing?.providerInstances,
    };
    if (overlay.latestConfirmed === undefined) {
      delete nextInstances[overlay.instanceId];
    } else {
      nextInstances[overlay.instanceId] = { enabled: overlay.latestConfirmed };
    }
    result[overlay.projectId] = {
      ...existing,
      providerInstances: nextInstances,
    };
  }
  return result;
}

function pumpLegacyProjectOverrideQueue(environmentId: EnvironmentId): void {
  const queue = legacyProjectOverrideQueues.get(environmentId);
  if (!queue || queue.inFlight !== null) return;
  const nextItem = queue.queued.shift();
  if (!nextItem) {
    maybeCleanupLegacyProjectOverrideQueue(environmentId);
    return;
  }
  queue.inFlight = nextItem;
  const latestServer = nextItem.readLatestServerOverrides();
  const confirmedBase = buildConfirmedLegacyProjectOverrides(queue, latestServer);
  let settled = false;
  const finish = (saved: boolean) => {
    if (settled) return;
    settled = true;
    const activeQueue = legacyProjectOverrideQueues.get(environmentId);
    if (!activeQueue || activeQueue !== queue) return;
    if (saved) {
      const currentServer = nextItem.readLatestServerOverrides();
      for (const projectId of nextItem.projectIds) {
        const key = `${projectId}\0${nextItem.instanceId}`;
        const serverVal = readServerProjectOverrideValue(
          currentServer as TrackedProjectProviderOverrides | undefined,
          projectId,
          nextItem.instanceId,
        );
        const existingOverlay = activeQueue.confirmedOverlays.get(key);
        if (existingOverlay) {
          existingOverlay.latestConfirmed = nextItem.desiredEnabled;
          existingOverlay.lastServerValue = serverVal;
          if (
            existingOverlay.ackEchoValues.length === 0 ||
            existingOverlay.ackEchoValues[existingOverlay.ackEchoValues.length - 1] !==
              nextItem.desiredEnabled
          ) {
            existingOverlay.ackEchoValues.push(nextItem.desiredEnabled);
          }
        } else if (serverVal !== nextItem.desiredEnabled) {
          activeQueue.confirmedOverlays.set(key, {
            projectId,
            instanceId: nextItem.instanceId,
            latestConfirmed: nextItem.desiredEnabled,
            ackEchoValues: [nextItem.desiredEnabled],
            lastServerValue: serverVal,
          });
        }
      }
    }
    if (activeQueue.inFlight === nextItem) {
      activeQueue.inFlight = null;
    }
    pumpLegacyProjectOverrideQueue(environmentId);
  };
  try {
    nextItem.dispatch(confirmedBase, {
      onSaved: () => finish(true),
      onFailed: () => finish(false),
    });
  } catch {
    finish(false);
  }
}

/**
 * R27-P1-02: Serializes legacy whole-entry `projectSettingsOverrides` writes per environment
 * using confirmed project overrides only, so sequential disables/resets never drop and failed
 * writes are never re-submitted by subsequent edits.
 */
export function enqueueLegacyProjectProviderOverrideWrite(params: {
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<ProjectId>;
  readonly instanceId: ProviderInstanceId;
  readonly desiredEnabled: boolean | undefined;
  readonly readLatestServerOverrides: () =>
    | Readonly<Record<ProjectId, ProjectSettingsOverrides>>
    | undefined;
  readonly dispatch: (
    confirmedBase: Readonly<Record<ProjectId, ProjectSettingsOverrides>>,
    callbacks: { readonly onSaved: () => void; readonly onFailed: () => void },
  ) => void;
}): void {
  let queue = legacyProjectOverrideQueues.get(params.environmentId);
  if (!queue) {
    queue = {
      inFlight: null,
      queued: [],
      confirmedOverlays: new Map(),
    };
    legacyProjectOverrideQueues.set(params.environmentId, queue);
  }
  queue.queued.push({
    projectIds: params.projectIds,
    instanceId: params.instanceId,
    desiredEnabled: params.desiredEnabled,
    readLatestServerOverrides: params.readLatestServerOverrides,
    dispatch: params.dispatch,
  });
  pumpLegacyProjectOverrideQueue(params.environmentId);
}

export interface EffectiveEnvironmentProjectOverridesResult {
  readonly effectiveOverrides: TrackedProjectProviderOverrides;
  readonly confirmedProjectEnabledIds: ReadonlySet<string>;
  readonly pendingOnlyProjectEnablePromises: ReadonlyMap<string, ReadonlyArray<Promise<boolean>>>;
}

/**
 * Computes the effective project overrides map by overlaying confirmed-pending-echo writes and
 * in-flight enables onto server overrides, separating confirmed enables from in-flight-only enables (R23-P1-01).
 */
export function readEffectiveEnvironmentProjectOverrides(
  environmentId: EnvironmentId,
  serverOverrides: TrackedProjectProviderOverrides | undefined,
): EffectiveEnvironmentProjectOverridesResult {
  const merged: Record<
    string,
    { providerInstances: Record<string, { enabled?: boolean | undefined }> }
  > = {};
  const confirmedProjectEnabledIds = new Set<string>();

  for (const [projectId, projectEntry] of Object.entries(serverOverrides ?? {})) {
    const instMap: Record<string, { enabled?: boolean | undefined }> = {};
    for (const [instanceId, instEntry] of Object.entries(projectEntry.providerInstances ?? {})) {
      instMap[instanceId] = { ...instEntry };
      if (instEntry?.enabled === true) {
        confirmedProjectEnabledIds.add(instanceId);
      }
    }
    merged[projectId] = { providerInstances: instMap };
  }

  const prefix = `${environmentId}\0`;
  // First pass: apply confirmedPendingEcho overrides (authoritative even before stream echo).
  for (const [key, track] of projectOverrideTracks) {
    if (!key.startsWith(prefix)) continue;
    if (track.confirmedPendingEcho === null) continue;
    const targetProject = (merged[track.projectId] ??= { providerInstances: {} });
    targetProject.providerInstances[track.instanceId] = {
      enabled: track.confirmedPendingEcho.value,
    };
  }

  // Recompute confirmedProjectEnabledIds after confirmedPendingEcho overrides so a confirmed disable clears it.
  confirmedProjectEnabledIds.clear();
  for (const projectEntry of Object.values(merged)) {
    for (const [instanceId, instEntry] of Object.entries(projectEntry.providerInstances)) {
      if (instEntry?.enabled === true) {
        confirmedProjectEnabledIds.add(instanceId);
      }
    }
  }

  // Second pass: overlay in-flight enable writes and record pending-only promises for conditional commit guards.
  const pendingEnablePromisesByInst = new Map<string, Array<Promise<boolean>>>();
  for (const [key, track] of projectOverrideTracks) {
    if (!key.startsWith(prefix)) continue;
    for (const write of track.inFlight) {
      if (write.desiredEnabled === true) {
        const targetProject = (merged[track.projectId] ??= { providerInstances: {} });
        targetProject.providerInstances[track.instanceId] = { enabled: true };
        let list = pendingEnablePromisesByInst.get(track.instanceId);
        if (!list) {
          list = [];
          pendingEnablePromisesByInst.set(track.instanceId, list);
        }
        list.push(write.promise);
      }
    }
  }

  const pendingOnlyProjectEnablePromises = new Map<string, ReadonlyArray<Promise<boolean>>>();
  for (const [instanceId, promises] of pendingEnablePromisesByInst) {
    if (!confirmedProjectEnabledIds.has(instanceId)) {
      pendingOnlyProjectEnablePromises.set(instanceId, promises);
    }
  }

  return {
    effectiveOverrides: merged,
    confirmedProjectEnabledIds,
    pendingOnlyProjectEnablePromises,
  };
}

/** Clears tracked project provider overrides for an environment (for unit test isolation). */
export function clearEnvironmentProjectProviderOverrides(environmentId: EnvironmentId): void {
  const prefix = `${environmentId}\0`;
  for (const [key, track] of projectOverrideTracks) {
    if (!key.startsWith(prefix)) continue;
    for (const write of track.inFlight) {
      write.settle(false);
    }
    projectOverrideTracks.delete(key);
  }
  legacyProjectOverrideQueues.delete(environmentId);
}
