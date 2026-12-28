import type { ProviderInstanceId } from "@t3tools/contracts";
import type { ThreadDetailsProviderLimitsEntry } from "@t3tools/client-runtime/state/provider-limit-summary";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

export type ThreadDetailsUsageSectionOrderItem =
  | { readonly kind: "access"; readonly instanceId: ProviderInstanceId }
  | { readonly kind: "notice"; readonly instanceId: ProviderInstanceId }
  | { readonly kind: "limits"; readonly instanceId: ProviderInstanceId };

/**
 * Produces the ordered render sequence for provider usage sections so each provider's
 * status notice and limit rows remain grouped in `entries` order (active provider first).
 */
export function resolveThreadDetailsUsageRenderOrder(
  entries: ReadonlyArray<ThreadDetailsProviderLimitsEntry>,
): ReadonlyArray<ThreadDetailsUsageSectionOrderItem> {
  const items: ThreadDetailsUsageSectionOrderItem[] = [];
  for (const entry of entries) {
    const limits = entry.resolved?.kind === "instance" ? entry.resolved.limits : undefined;
    const notice = limits ? limitsNotice(limits) : null;
    if (limits?.needsUsageAccess) {
      items.push({ kind: "access", instanceId: entry.provider.instanceId });
    } else if (notice && entry.quotas.length === 0) {
      items.push({ kind: "notice", instanceId: entry.provider.instanceId });
    }
    const hasLimitRows =
      entry.quotas.length > 0 ||
      (entry.resolved?.kind === "pool"
        ? entry.resolved.windows.length > 0
        : !notice && (limits?.windows.length ?? 0) > 0);
    if (hasLimitRows) {
      items.push({ kind: "limits", instanceId: entry.provider.instanceId });
    }
  }
  return items;
}
