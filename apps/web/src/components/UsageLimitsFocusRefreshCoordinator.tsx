import { refreshRemoteUsage } from "@t3tools/client-runtime/state/usage-limits-refresh-policy";
import { usageLimitsClock } from "@t3tools/client-runtime/clock";
import { useEffect, useEffectEvent, useSyncExternalStore } from "react";
import {
  isAnyAppWindowFocused,
  useUsageLimitsRefreshPolicy,
} from "../state/usageLimitsRefreshPolicy";
import { useThreadPopoutStore } from "../threadPopoutStore";

export function UsageLimitsFocusRefreshCoordinator() {
  const { policy, dispatch, environments } = useUsageLimitsRefreshPolicy();
  const popouts = useThreadPopoutStore((state) => state.popouts);
  const activity = useSyncExternalStore(policy.subscribe, policy.activity);
  function observe(focused: boolean, resumed = false) {
    const entering = focused && (resumed || policy.foreground() === 0);
    if (entering || resumed) usageLimitsClock.refresh();
    policy.setFocused(focused, resumed);
    const retries = policy.settle(environments);
    if (!focused) return;
    for (const target of retries) {
      void refreshRemoteUsage(policy, dispatch, target, "recovery");
    }
    for (const target of policy.focusIntent.consume(environments, entering, policy)) {
      void refreshRemoteUsage(policy, dispatch, target, "focus");
    }
  }
  const syncFocus = useEffectEvent(() =>
    observe(isAnyAppWindowFocused(useThreadPopoutStore.getState().popouts)),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Recheck a pending save, RPC handoff or one failed foreground read against the live binding.
  useEffect(() => {
    observe(isAnyAppWindowFocused(popouts));
    const deadline = activity.wakeAt;
    if (!Number.isFinite(deadline)) return;
    const timer = window.setTimeout(syncFocus, Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [observe, popouts, activity]);

  const onResume = useEffectEvent(() => {
    observe(isAnyAppWindowFocused(useThreadPopoutStore.getState().popouts), true);
  });

  const onBlur = useEffectEvent(() => {
    // Switching between the main window and a pop-out is one continuous foreground.
    queueMicrotask(() => {
      if (!isAnyAppWindowFocused(useThreadPopoutStore.getState().popouts)) policy.setFocused(false);
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observe the app's real visibility and focus transitions.
  useEffect(() => {
    const unsubscribe = window.desktopBridge?.onSystemResume?.(onResume);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", syncFocus);
    document.addEventListener("visibilitychange", syncFocus);
    return () => {
      unsubscribe?.();
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", syncFocus);
      document.removeEventListener("visibilitychange", syncFocus);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A pop-out shares the main window's registry and counts as foreground.
  useEffect(() => {
    const views = popouts.map((entry) => entry.window).filter((view) => !view.closed);
    for (const view of views) {
      view.addEventListener("blur", onBlur);
      view.addEventListener("focus", syncFocus);
      view.addEventListener("pagehide", onBlur);
    }
    return () => {
      for (const view of views) {
        view.removeEventListener("blur", onBlur);
        view.removeEventListener("focus", syncFocus);
        view.removeEventListener("pagehide", onBlur);
      }
    };
  }, [popouts]);

  return null;
}
