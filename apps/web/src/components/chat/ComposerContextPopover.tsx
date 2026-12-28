import { MISSING_USAGE_VALUE } from "~/lib/contextWindow";
import type {
  CompactAvailability,
  CompactBlockedReason,
} from "@t3tools/client-runtime/state/compaction-availability";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { msg, useGT, useMessages } from "gt-react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { useComposerMenuProps } from "./composerEventScope";
import { PopoverClose, PopoverPopup, PopoverTitle } from "../ui/popover";
import type { ComposerContextIndicatorMetrics } from "./ComposerContextIndicator";

const blocked = {
  empty: msg("Send a message first."),
  busy: msg("Wait until the session is idle."),
  "pending-request": msg("Resolve the pending request first."),
  unavailable: msg("This provider does not support compaction."),
  "read-only": msg("This session is read-only."),
  workspace: msg("Wait until the workspace is ready."),
  offline: msg("Reconnect to this environment first."),
  "model-transition": msg("Switch back to the active model to compact."),
  "server-version": msg("Update the server to use this action."),
} satisfies Record<CompactBlockedReason, string>;

export interface ComposerContextIndicatorProps {
  readonly usage: ContextWindowSnapshot | null | undefined;
  readonly availability: CompactAvailability;
  readonly onCompact: () => void;
  readonly className?: string;
}

export function ComposerContextPopover({
  usage,
  metrics,
  availability,
  onCompact,
}: ComposerContextIndicatorProps & { readonly metrics: ComposerContextIndicatorMetrics | null }) {
  const gt = useGT();
  const menuProps = useComposerMenuProps();
  const m = useMessages();
  const locale = useFormattingLocale();
  const format = (amount: number | null | undefined) =>
    amount?.toLocaleString(locale) ?? MISSING_USAGE_VALUE;
  const threshold = metrics?.autoCompactThreshold;
  const tick = threshold && metrics?.maxTokens ? threshold / metrics.maxTokens : null;
  const reserve = usage?.claudeReserveTokens;
  const ratio = metrics?.ringFraction ?? 0;
  const percent = metrics?.usedPercent;
  const cache = metrics?.cacheHitPercent;
  return (
    <PopoverPopup
      {...menuProps}
      side="top"
      align="end"
      padding="compact"
      data-composer-context-popover=""
    >
      <div className="grid w-70 max-w-[calc(100vw-3rem)] gap-3 py-1 text-xs tabular-nums">
        <div className="flex items-center justify-between">
          <PopoverTitle>{gt`Context window`}</PopoverTitle>
          {percent != null ? <span className="font-medium">{percent}%</span> : null}
        </div>
        <div className="relative h-1.5 rounded-full bg-muted-foreground/20" aria-hidden="true">
          <div
            className={cn(
              "h-full rounded-full",
              metrics?.tone === "error"
                ? "bg-error-foreground"
                : metrics?.tone === "warning"
                  ? "bg-warning-foreground"
                  : "bg-foreground/70",
            )}
            style={{ width: `${ratio * 100}%` }}
          />
          {tick !== null && tick > 0 && tick < 1 ? (
            <span
              data-context-threshold=""
              className={cn(
                "absolute -top-1 h-3.5 w-0.5 rounded-full",
                ratio >= tick * 0.9 ? "bg-warning-foreground" : "bg-foreground/70",
              )}
              style={{ left: `${tick * 100}%` }}
            />
          ) : null}
        </div>
        {metrics ? (
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-end [&_dt]:text-start [&_dt]:text-muted-foreground">
            <dt>{gt`Model limit`}</dt>
            <dd>{format(metrics.maxTokens)}</dd>
            <dt>
              {usage?.thresholdSource === "configured" || usage?.thresholdSource === "model"
                ? gt`Estimated threshold`
                : gt`Auto-compact threshold`}
            </dt>
            <dd>{format(threshold)}</dd>
            <dt>{gt`Tokens used`}</dt>
            <dd>{format(metrics.usedTokens)}</dd>
            <dt>{gt`Cache hit`}</dt>
            <dd>{cache == null ? MISSING_USAGE_VALUE : `${cache}%`}</dd>
          </dl>
        ) : (
          <p className="text-muted-foreground">{gt`Usage unavailable`}</p>
        )}
        {reserve ? (
          <p className="text-muted-foreground">
            {gt`Claude reserves ${{ tokens: format(reserve) }} tokens before the configured limit.`}
          </p>
        ) : null}
        {!availability.available ? (
          <p role="status" className="text-muted-foreground">
            {m(blocked[availability.reason])}
          </p>
        ) : null}
        <PopoverClose
          render={<Button size="sm" variant="outline" type="button" />}
          disabled={!availability.available}
          onClick={() => {
            if (availability.available) onCompact();
          }}
        >
          {gt`Compact now`}
        </PopoverClose>
      </div>
    </PopoverPopup>
  );
}
