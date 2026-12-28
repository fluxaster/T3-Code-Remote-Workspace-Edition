import { splitPendingBackgroundWork } from "@t3tools/client-runtime/state/thread-execution";
import type { OrchestrationV2PendingBackgroundTask, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CircleDashedIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";

export function SidebarBackgroundTasksChip({
  tasks,
  count,
  threadRef,
  onActivate,
}: {
  readonly tasks: readonly OrchestrationV2PendingBackgroundTask[];
  readonly count: number;
  readonly threadRef: ScopedThreadRef;
  readonly onActivate: (target: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  if (!count) return null;
  const { userAction, background } = splitPendingBackgroundWork(tasks, m);
  const label = gt`Background tasks (${{ count }})`;
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={
          <button
            type="button"
            aria-label={label}
            data-sidebar-background-tasks=""
            className={cn(
              "inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1 text-2xs tabular-nums hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              userAction ? "text-warning-foreground" : "text-secondary-label",
            )}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onActivate(threadRef);
            }}
          />
        }
      >
        <CircleDashedIcon className="size-3.5" aria-hidden />
        {count}
      </PopoverTrigger>
      <PopoverPopup
        side="right"
        align="start"
        padding="compact"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="grid w-64 max-w-[calc(100vw-3rem)] gap-2 py-1 text-xs">
          <PopoverTitle>{label}</PopoverTitle>
          {[userAction, background].map(
            (group, index) =>
              group && (
                <section key={index === 0 ? "action" : "background"}>
                  <p
                    className={cn(
                      "mb-1 text-muted-foreground",
                      index === 0 && "text-warning-foreground",
                    )}
                  >
                    {group.title}
                  </p>
                  {group.items.map((task) => (
                    <p className="line-clamp-3 wrap-anywhere" key={task.taskId}>
                      {task.label}
                    </p>
                  ))}
                </section>
              ),
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
