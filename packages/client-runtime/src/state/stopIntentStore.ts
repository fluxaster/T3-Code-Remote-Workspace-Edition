import { deadlineAfter, deadlineStore } from "../clock.ts";

export function stopIntentKey(environmentId: string, threadId: string, runId: string | null) {
  return { scope: JSON.stringify([environmentId, threadId]), runId };
}

type StopKey = ReturnType<typeof stopIntentKey>;
type StopIntent = {
  readonly runId: string | null;
  readonly phase: "pending" | "landed";
  readonly clicked: boolean;
  readonly cancel: () => void;
};

export function createStopIntentStore() {
  const intents = new Map<string, StopIntent>();
  const listeners = new Set<() => void>();
  function replace(key: StopKey, phase: StopIntent["phase"] | null, clicked: boolean) {
    intents.get(key.scope)?.cancel();
    if (phase === null) {
      intents.delete(key.scope);
    } else {
      const deadline = deadlineStore(deadlineAfter(phase === "pending" ? 10_000 : 500));
      const record: StopIntent = {
        runId: key.runId,
        phase,
        clicked,
        cancel: deadline.subscribe(() => {
          if (intents.get(key.scope) === record) replace(key, null, false);
        }),
      };
      intents.set(key.scope, record);
    }
    for (const listener of listeners) listener();
  }
  function read(key: StopKey) {
    const current = intents.get(key.scope);
    return current && (key.runId === null || current.runId === key.runId) ? current : null;
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read,
    observeRun(key: StopKey) {
      const intent = intents.get(key.scope);
      if (intent && key.runId !== null && intent.runId !== key.runId) {
        replace(key, null, false);
      }
    },
    request(key: StopKey, clicked: boolean) {
      if (read(key)?.phase === "pending") return false;
      replace(key, "pending", clicked);
      return true;
    },
    settle(key: StopKey, expected = read(key)) {
      if (expected?.phase !== "pending" || read(key) !== expected) return;
      replace(
        { ...key, runId: expected.runId },
        expected.clicked ? "landed" : null,
        expected.clicked,
      );
    },
  };
}

export const sharedStopIntentStore = createStopIntentStore();
