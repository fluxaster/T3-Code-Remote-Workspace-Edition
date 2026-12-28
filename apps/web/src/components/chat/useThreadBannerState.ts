import type { ThreadStructureRuntime } from "@t3tools/client-runtime/state/models";
import { useState } from "react";
import { resolveThreadErrorBanner } from "../ChatView.logic";
import {
  getThreadErrorBannerKey,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
} from "./ThreadErrorBanner";

export function useThreadBannerState({
  isServerThread,
  routeThreadKey,
  localServerError,
  localDraftError,
  serverRuntime,
}: {
  isServerThread: boolean;
  routeThreadKey: string;
  localServerError: string | null;
  localDraftError: string | null;
  serverRuntime: ThreadStructureRuntime | null;
}) {
  const { threadError, sessionDismissal: threadErrorSessionDismissal } = resolveThreadErrorBanner({
    isServerThread,
    localServerError,
    localDraftError,
    runtimeError: serverRuntime?.lastError ?? null,
    runtimeErrorSource: serverRuntime?.lastErrorSource ?? null,
  });
  const threadErrorBannerKey =
    threadErrorSessionDismissal === null
      ? null
      : getThreadErrorBannerKey(
          routeThreadKey,
          threadErrorSessionDismissal.error,
          threadErrorSessionDismissal.source,
        );
  const visibleThreadError = shouldShowThreadErrorBanner(
    routeThreadKey,
    threadError,
    isThreadErrorBannerDismissedForSession(threadErrorBannerKey),
  )
    ? threadError
    : null;
  const [, setThreadErrorBannerDismissTick] = useState(0);
  const threadErrorIsServerRuntimeError =
    localServerError === null && visibleThreadError === serverRuntime?.lastError;
  return {
    threadError,
    visibleThreadError,
    threadErrorBannerKey,
    threadErrorIsServerRuntimeError,
    setThreadErrorBannerDismissTick,
  };
}
