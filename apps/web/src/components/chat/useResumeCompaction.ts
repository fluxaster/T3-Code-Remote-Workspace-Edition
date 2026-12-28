import {
  type EnvironmentId,
  type ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2ProviderTurnTokenUsage,
  resolveIdleCompaction,
  resolveIdleCompactionMinTokens,
} from "@t3tools/contracts";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  type ContextWindowSnapshot,
  hasDismissedResumeCompaction,
  matchingPromptCacheExpiresAt,
  resumeCompactionAvailableAtMs,
} from "@t3tools/client-runtime/state/context-window";
import * as Schema from "effect/Schema";
import { useEffect } from "react";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useLocalStorage } from "~/hooks/useLocalStorage";

export function useResumeCompaction({
  environmentId,
  instanceId,
  driver,
  projection,
  settings,
  usage,
  contextWindow,
  available,
}: {
  environmentId: EnvironmentId;
  instanceId: ProviderInstanceId | null;
  driver: ProviderDriverKind;
  projection: ThreadStructure | null;
  settings: Parameters<typeof resolveIdleCompaction>[0] &
    Parameters<typeof resolveIdleCompactionMinTokens>[0];
  usage: OrchestrationV2ProviderTurnTokenUsage | null;
  contextWindow: ContextWindowSnapshot | null;
  available: boolean;
}) {
  const [resumeCompactionPermanentlyDismissed, setResumeCompactionPermanentlyDismissed] =
    useLocalStorage(
      `t3code:resume-compaction-dismissed:${environmentId}:${instanceId ?? "claudeAgent"}`,
      false,
      Schema.Boolean,
    );
  const nativeResumeCompactionDismissed = hasDismissedResumeCompaction(
    (projection?.runtimeRequests ?? [])
      .filter((request) => request.kind === "user_input" && request.status === "resolved")
      .map((request) => ({
        kind: "user-input.resolved",
        payload: { answers: request.answers },
      })),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the server-reported resume compaction dismissal to localStorage
  useEffect(() => {
    if (nativeResumeCompactionDismissed && !resumeCompactionPermanentlyDismissed) {
      setResumeCompactionPermanentlyDismissed(true);
    }
  }, [
    nativeResumeCompactionDismissed,
    resumeCompactionPermanentlyDismissed,
    setResumeCompactionPermanentlyDismissed,
  ]);
  const provider = instanceId ?? ProviderInstanceId.make("claudeAgent");
  const deadline =
    contextWindow &&
    available &&
    !resumeCompactionPermanentlyDismissed &&
    !nativeResumeCompactionDismissed &&
    resolveIdleCompaction(settings, provider) !== "off"
      ? resumeCompactionAvailableAtMs({
          provider: driver,
          usedTokens: contextWindow.usedTokens,
          updatedAt: contextWindow.updatedAt,
          promptCacheExpiresAt: matchingPromptCacheExpiresAt(contextWindow, usage),
          promptCacheTtlMs: usage?.promptCacheTtlMs,
          minContextTokens: resolveIdleCompactionMinTokens(settings, provider),
        })
      : null;
  const passed = useDeadlinePassed(deadline);
  return contextWindow && passed ? contextWindow.usedTokens : null;
}
