import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import { useAssetUrlRefresh, useAssetUrlState } from "./assetUrls";

interface AssetAttempt {
  readonly key: string;
  readonly previous: string | null;
}
type AssetRetry = AssetAttempt &
  (
    | { readonly phase: "loading" }
    | { readonly phase: "failed"; readonly error?: string }
    | { readonly phase: "ready"; readonly url: string }
  );

/** The revision cache can retain a decoded file across mints. A failed decoder needs the new URL itself. */
export function useRetryableAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
  unchangedFile?: "keep" | "replace",
) {
  const state = useAssetUrlState(environmentId, resource, revision, unchangedFile);
  const refresh = useAssetUrlRefresh(environmentId, resource);
  const key = JSON.stringify([environmentId, resource, revision]);
  const [attempt, setAttempt] = useState<AssetRetry | null>(null);
  const current = attempt?.key === key ? attempt : null;
  if (attempt && !current) setAttempt(null);
  const live = state._tag === "Success" ? state.url : null;
  const blocked = state._tag === "Failure" && state.reason === "missing-file-access";
  const canRetry = !!resource && !!environmentId && !blocked;
  const retry = async () => {
    if (!canRetry || current?.phase === "loading") return;
    const ticket: AssetRetry = { key, previous: live, phase: "loading" };
    setAttempt(ticket);
    const result = await refresh().then(
      (url): AssetRetry =>
        url ? { ...ticket, phase: "ready", url } : { ...ticket, phase: "failed" },
      (error: unknown): AssetRetry => ({
        ...ticket,
        phase: "failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    setAttempt((latest) => (latest === ticket ? result : latest));
  };
  const retained = current?.phase === "ready" && current.previous === live ? current.url : null;
  return {
    url: blocked ? null : (retained ?? live),
    fileRevision: state._tag === "Success" ? state.fileRevision : undefined,
    failed:
      (state._tag === "Failure" && !retained) ||
      (current?.phase === "failed" && live === current.previous),
    error: current?.phase === "failed" ? current.error : undefined,
    retrying: current?.phase === "loading",
    retried: current !== null,
    retry: canRetry ? retry : undefined,
  };
}
