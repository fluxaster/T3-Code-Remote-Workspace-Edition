import { useAtomValue } from "@effect/atom-react";
import { resolvePendingHandoff } from "@t3tools/client-runtime/handoff";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ModelSelection } from "@t3tools/contracts";
import { EMPTY_SERVER_PROVIDERS, providersIgnoringCheckedAtAtom } from "../../state/server";
import { HandoffRow } from "./V2LifecycleRow";

// Keep a standalone handoff footer stable when provider checks only change timestamps.
export function usePendingHandoffRow(
  environmentId: EnvironmentId,
  providerEnvironmentId: EnvironmentId | undefined,
  cwd: string | null,
  projection: ThreadStructure | null,
  selection: ModelSelection | null | undefined,
  freshSession: boolean,
) {
  const providers = useAtomValue(
    providersIgnoringCheckedAtAtom(providerEnvironmentId ?? environmentId),
  );
  const available = providerEnvironmentId === undefined ? EMPTY_SERVER_PROVIDERS : providers;
  const endpoints = resolvePendingHandoff(projection, selection, available, freshSession);
  if (endpoints === null) return null;
  return (
    <div className="chat-content-lane">
      <HandoffRow
        environmentId={environmentId}
        endpoints={endpoints}
        providers={resolveProvidersForCwd(available, cwd)}
        pending
      />
    </div>
  );
}
