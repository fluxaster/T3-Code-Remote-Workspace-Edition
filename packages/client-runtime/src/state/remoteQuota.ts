import { remoteHostEndpoint } from "@t3tools/shared/remoteWorkspace";
import { Atom } from "effect/reactivity";
import {
  REMOTE_USAGE_FOCUS_REFRESH_STALE_MS,
  USAGE_FAILURE_RETRY_MS,
} from "./usageLimitsRefreshPolicy.ts";

export interface RemoteHostQuotaSnapshot {
  readonly keyId: string;
  readonly keyName: string;
  readonly enforceQuotas: boolean;
  readonly todayTokens: number;
  readonly todayRequests: number;
  readonly monthTokens: number;
  readonly monthRequests: number;
  readonly dailyTokenLimit: number;
  readonly monthlyTokenLimit: number;
  readonly maxConcurrentSessions: number;
  readonly activeSessions: number;
  readonly globalTodayTokens: number;
  readonly globalMonthTokens: number;
  readonly globalDailyTokenLimit: number;
  readonly globalMonthlyTokenLimit: number;
  readonly avgTokensPerSec: number;
  readonly lastTurnTps: number;
  readonly cacheHitRate: number;
  readonly lastTurnCacheHitRate: number;
}

interface RemoteQuotaApiResponse {
  readonly hostUrl?: string;
  readonly ok: boolean;
  readonly configured?: boolean;
  readonly quota?: RemoteHostQuotaSnapshot | null;
}

export interface HostQuotaState {
  readonly key: string;
  readonly reading: {
    readonly quota: RemoteHostQuotaSnapshot;
    readonly updatedAtMs: number;
  } | null;
  readonly status: "loading" | "ready" | "failed";
  readonly error?: unknown;
}

interface HostQuotaTarget {
  readonly key: string;
  readonly host: string;
  readonly read: (signal: AbortSignal) => Promise<RemoteQuotaApiResponse>;
}

export function createHostQuotaReader(
  publish: (state: HostQuotaState | null) => void,
  now: () => number,
) {
  let target: HostQuotaTarget | null = null;
  let pending: AbortController | undefined;
  let flight: Promise<void> | undefined;
  let reading: HostQuotaState["reading"] = null;
  let working = false;
  let foreground = 0;
  let retryAt = 0;

  function pause() {
    pending?.abort();
    pending = undefined;
    flight = undefined;
    if (!reading) retryAt = 0;
    foreground = 0;
  }

  function disconnect() {
    pause();
    target = null;
    reading = null;
    working = false;
    retryAt = 0;
  }

  async function readQuota({ key, host, read }: HostQuotaTarget, controller: AbortController) {
    publish({ key, reading, status: "loading" });
    try {
      const result = await read(controller.signal);
      if (pending !== controller) return;
      if (!result.configured || !result.hostUrl || remoteHostEndpoint(result.hostUrl) !== host) {
        reading = null;
      } else if (result.ok && result.quota) {
        reading = { quota: result.quota, updatedAtMs: now() };
        retryAt = reading.updatedAtMs + REMOTE_USAGE_FOCUS_REFRESH_STALE_MS;
        publish({ key, reading, status: "ready" });
        return;
      }
      retryAt = now() + USAGE_FAILURE_RETRY_MS;
      publish({ key, reading, status: "failed" });
    } catch (error) {
      if (pending !== controller || controller.signal.aborted) return;
      retryAt = now() + USAGE_FAILURE_RETRY_MS;
      publish({ key, reading, status: "failed", error });
    }
  }

  function refresh() {
    if (!target) return Promise.resolve();
    if (flight) return flight;
    const controller = new AbortController();
    pending = controller;
    flight = readQuota(target, controller).finally(() => {
      if (pending !== controller) return;
      pending = undefined;
      flight = undefined;
    });
    return flight;
  }

  function observe(next: HostQuotaTarget | null, isWorking: boolean, activation = 1) {
    const changed = target?.key !== next?.key || target?.host !== next?.host;
    const ended = working && !isWorking;
    if (changed) disconnect();
    const entering = activation > 0 && foreground !== activation;
    if (entering) foreground = activation;
    target = next;
    working = isWorking;
    if (changed && (!target || !activation)) publish(null);
    if (target && activation > 0 && (changed || ended || (entering && now() >= retryAt))) {
      return refresh();
    }
    return Promise.resolve();
  }

  return { observe, refresh, disconnect, pause };
}

/** One reader per Host binding. A side-chat remount reuses the last reading and its age. */
export function createHostQuotaStore(now: () => number) {
  let state: HostQuotaState | null = null;
  const listeners = new Set<() => void>();
  const reader = createHostQuotaReader((next) => {
    state = next;
    for (const listener of listeners) listener();
  }, now);
  return {
    observe: reader.observe,
    refresh: reader.refresh,
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          reader.pause();
          if (state?.status === "loading") {
            state = state.reading ? { ...state, status: "ready" } : null;
          }
        }
      };
    },
  };
}

export const hostQuotaStoreAtom = Atom.family((_key: string | null) =>
  Atom.make(() => createHostQuotaStore(Date.now)).pipe(
    Atom.setIdleTTL(REMOTE_USAGE_FOCUS_REFRESH_STALE_MS),
  ),
);
