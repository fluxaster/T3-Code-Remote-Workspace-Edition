import { minuteTick, usageLimitsClock } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

export function useNowMinute(): string {
  return useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot, minuteTick.getSnapshot);
}

export function useUsageLimitsNow() {
  return useSyncExternalStore(
    usageLimitsClock.subscribe,
    usageLimitsClock.getSnapshot,
    usageLimitsClock.getSnapshot,
  );
}
