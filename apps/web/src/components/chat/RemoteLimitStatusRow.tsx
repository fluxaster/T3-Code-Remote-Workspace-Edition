import type { ProviderDriverKind, ServerProviderUsageLimits } from "@t3tools/contracts";
import { RefreshCwIcon } from "lucide-react";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

export function RemoteLimitStatusRow({
  driver,
  label,
  status,
  limits,
  expanded,
  refreshing,
}: {
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly status: string | null | undefined;
  readonly limits: ServerProviderUsageLimits | undefined;
  readonly expanded: boolean;
  readonly refreshing: boolean;
}) {
  const height = expanded && !limits ? "min-h-[4.5rem]" : "min-h-8";
  return (
    <div className={`col-span-3 min-w-0 ${height}`} role="status">
      <div className="flex min-h-8 flex-wrap items-center gap-x-2.5 px-2.5 text-muted-foreground">
        <ProviderInstanceIcon driverKind={driver} displayName={label} iconClassName="size-4" />
        <span className="min-w-0 flex-auto wrap-anywhere">{label}</span>
        {limits && refreshing ? (
          <span className="inline-flex shrink-0 items-center">
            <RefreshCwIcon aria-hidden className="size-3.5 motion-safe:animate-spin" />
            <span className="sr-only">{status}</span>
          </span>
        ) : (
          <span className="text-2xs wrap-anywhere">{status}</span>
        )}
      </div>
    </div>
  );
}
