import { useContext } from "react";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useComposerDraftStore } from "../composerDraftStore";
import { useWorkingThreadPopout } from "../threadPopoutStore";
import { useQuietThreadShellSelector } from "./entities";
import {
  usageLimitsRefreshPolicyAtom,
  type UsageEnvironment,
} from "@t3tools/client-runtime/state/usage-limits-refresh-policy";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

export function useUsageLimitsRefreshPolicy() {
  const registry = useContext(RegistryContext);
  const route = useThreadRouteTarget();
  const popout = useWorkingThreadPopout();
  const threadRef = popout?.threadRef ?? (route?.kind === "server" ? route.threadRef : null);
  const projectId = useQuietThreadShellSelector(threadRef, (shell) => shell?.projectId);
  const draft = useComposerDraftStore((store) =>
    threadRef
      ? store.getDraftThread(threadRef)
      : route?.kind === "draft"
        ? store.getDraftSession(route.draftId)
        : null,
  );
  const policy = useAtomValue(usageLimitsRefreshPolicyAtom);
  const dispatch = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const environments: UsageEnvironment[] = Array.from(
    presentations,
    ([environmentId, presentation]) => ({
      environmentId,
      projectId:
        environmentId === (threadRef?.environmentId ?? draft?.environmentId)
          ? (projectId ?? draft?.projectId ?? null)
          : null,
      connected:
        presentation.connection.phase === "connected" && presentation.serverConfig !== null,
      settings: presentation.serverConfig?.settings,
      providers: presentation.serverConfig?.providers ?? [],
      readConfig: () => registry.get(serverEnvironment.configValueAtom(environmentId)),
    }),
  );
  return { policy, dispatch, environments, presentations };
}

export function isAnyAppWindowFocused(
  popouts: ReadonlyArray<{ readonly window: Window }>,
): boolean {
  if (document.visibilityState === "visible" && document.hasFocus()) return true;
  return popouts.some((entry) => {
    try {
      return (
        !entry.window.closed &&
        entry.window.document.visibilityState === "visible" &&
        entry.window.document.hasFocus()
      );
    } catch {
      return false;
    }
  });
}
