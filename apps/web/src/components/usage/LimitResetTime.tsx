import { deadlineStore, usageLimitsClock } from "@t3tools/client-runtime/clock";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { useMessages } from "gt-react";
import { useEffect } from "react";

export function LimitResetTime({
  resetsAt,
  now,
}: {
  readonly resetsAt: string | undefined;
  readonly now: number;
}) {
  const m = useMessages();
  const reset = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Retire visible bars at the shared deadline even between minute ticks.
  useEffect(() => {
    if (!Number.isFinite(reset)) return;
    const deadline = deadlineStore(reset);
    if (deadline.getSnapshot()) {
      usageLimitsClock.refresh();
      return;
    }
    return deadline.subscribe(() => usageLimitsClock.refresh());
  }, [reset]);
  if (!resetsAt || !(reset > now)) return null;
  const text = formatResetsIn({ resetsAt }, now, m);
  return (
    <time
      dateTime={resetsAt}
      className="block min-w-0 max-w-full text-2xs leading-3.5 font-normal whitespace-normal text-muted-foreground tabular-nums wrap-anywhere first-letter:uppercase"
    >
      {text}
    </time>
  );
}
