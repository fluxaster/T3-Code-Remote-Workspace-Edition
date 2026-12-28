import type { WsServerRefreshProvidersRpc, ServerProviderUpdatedPayload } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import type { UsageLimitSources } from "./UsageLimitSources.ts";

export const refreshUsageLimits = Effect.fn("refreshUsageLimits")(function* (
  input: typeof WsServerRefreshProvidersRpc.payloadSchema.Type,
  providerRegistry: Pick<ProviderRegistry["Service"], "refreshUsageLimits">,
  usageLimitSources: Pick<UsageLimitSources["Service"], "refresh">,
): Effect.fn.Return<ServerProviderUpdatedPayload> {
  const [, failedUsageInstanceIds] = yield* Effect.all(
    [
      input.instanceId === undefined ? usageLimitSources.refresh : Effect.void,
      providerRegistry.refreshUsageLimits(input.instanceId, {
        fresh: input.fresh === true,
        ...(input.instanceId && input.fresh && input.recoverFromFailedAt
          ? { recoverFromFailedAt: input.recoverFromFailedAt }
          : {}),
        ...(input.excludeInstanceIds?.length
          ? { excludeInstanceIds: input.excludeInstanceIds }
          : {}),
      }),
    ],
    { concurrency: "unbounded" },
  );
  return { providers: [], ...(failedUsageInstanceIds.length ? { failedUsageInstanceIds } : {}) };
});
