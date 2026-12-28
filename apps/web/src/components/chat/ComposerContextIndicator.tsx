import {
  resolvePromptCacheHitPercent,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import { useGT } from "gt-react";
import { memo } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { formatContextWindowTokens, MISSING_USAGE_VALUE } from "~/lib/contextWindow";
import { cn } from "~/lib/utils";

import { Popover, PopoverTrigger } from "../ui/popover";
import {
  ComposerContextPopover,
  type ComposerContextIndicatorProps,
} from "./ComposerContextPopover";

export type ComposerContextIndicatorTone = "default" | "warning" | "error";

export interface ComposerContextIndicatorMetrics {
  readonly usedPercent: number | null;
  readonly ringFraction: number;
  readonly tone: ComposerContextIndicatorTone;
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheHitPercent: number | null;
  readonly autoCompactThreshold: number | null;
}

/**
 * Derives display percentage, circular progress fraction, warning/error tone, and cache-hit
 * metrics for the persistent composer-footer context window indicator.
 */
export function resolveComposerContextIndicatorMetrics(
  usage: ContextWindowSnapshot,
): ComposerContextIndicatorMetrics {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const rawPercent =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.max(0, Math.min(100, usage.usedPercentage))
      : maxTokens !== null
        ? Math.max(0, Math.min(100, (usage.usedTokens / maxTokens) * 100))
        : null;
  const usedPercent = rawPercent !== null ? Math.round(rawPercent) : null;
  const ringFraction = rawPercent !== null ? rawPercent / 100 : 0;
  const tone: ComposerContextIndicatorTone =
    usedPercent === null
      ? "default"
      : usedPercent >= 90
        ? "error"
        : usedPercent >= 80
          ? "warning"
          : "default";

  const inputTokens = usage.inputTokens ?? null;
  const cachedInputTokens = usage.cachedInputTokens ?? null;
  const outputTokens = usage.outputTokens ?? null;
  const cacheHitPercent = resolvePromptCacheHitPercent(inputTokens, cachedInputTokens);

  return {
    usedPercent,
    ringFraction,
    tone,
    usedTokens: usage.usedTokens,
    maxTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    cacheHitPercent,
    autoCompactThreshold: usage.autoCompactThreshold ?? null,
  };
}

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function formatComposerContextIndicatorText(
  metrics: ComposerContextIndicatorMetrics,
  locale?: string,
): {
  readonly primaryText: string;
  readonly detailText: string | null;
  readonly usedLabel: string;
  readonly maxLabel: string | null;
} {
  const usedLabel = formatContextWindowTokens(metrics.usedTokens, locale);
  const maxLabel =
    metrics.maxTokens !== null ? formatContextWindowTokens(metrics.maxTokens, locale) : null;
  const primaryText = metrics.usedPercent !== null ? `${metrics.usedPercent}%` : usedLabel;
  const detailText =
    metrics.usedPercent !== null && maxLabel !== null ? `${usedLabel}/${maxLabel}` : null;
  return { primaryText, detailText, usedLabel, maxLabel };
}

export const ComposerContextIndicator = memo(function ComposerContextIndicator(
  props: ComposerContextIndicatorProps,
) {
  const { usage, className } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const metrics = usage ? resolveComposerContextIndicatorMetrics(usage) : null;
  const labels = metrics ? formatComposerContextIndicatorText(metrics, locale) : null;
  const strokeDashoffset = RING_CIRCUMFERENCE * (1 - (metrics?.ringFraction ?? 0));
  const toneClassName =
    metrics?.tone === "error"
      ? "text-error-foreground"
      : metrics?.tone === "warning"
        ? "text-warning-foreground"
        : "text-muted-foreground";
  const ariaLabel =
    metrics?.usedPercent != null && labels?.maxLabel
      ? gt`Context window: ${{ used: metrics.usedPercent }}% (${{ usedTokens: labels.usedLabel }} of ${{ maxTokens: labels.maxLabel }})`
      : labels
        ? gt`Context window: ${{ usedTokens: labels.usedLabel }} tokens`
        : gt`Context window`;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={ariaLabel}
            data-composer-context-indicator=""
            data-composer-context-control=""
            data-composer-context-tone={metrics?.tone ?? "default"}
            onMouseDown={(event) => {
              if (event.button === 0) event.preventDefault();
            }}
            className={cn(
              "inline-flex h-6 shrink-0 cursor-pointer select-none items-center gap-1 rounded-md px-1.5 text-2xs font-medium tabular-nums transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent/70",
              toneClassName,
              className,
            )}
          />
        }
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          className="size-3.5 shrink-0 -rotate-90"
          fill="none"
        >
          <circle
            cx="8"
            cy="8"
            r={RING_RADIUS}
            stroke="currentColor"
            strokeOpacity="0.22"
            strokeWidth="1.75"
          />
          <circle
            cx="8"
            cy="8"
            r={RING_RADIUS}
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={strokeDashoffset}
          />
        </svg>
        <span>{labels?.primaryText ?? MISSING_USAGE_VALUE}</span>
        {labels?.detailText ? (
          <span className="hidden opacity-75 @lg/composer-surface:inline">
            · {labels.detailText}
          </span>
        ) : null}
      </PopoverTrigger>
      <ComposerContextPopover {...props} metrics={metrics} />
    </Popover>
  );
});
