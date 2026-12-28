import { useGT } from "gt-react";
import { Columns2Icon } from "lucide-react";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { SideChatToggleController } from "./useSideChatToggle";

export function SideChatToggleButton({ controller }: { controller: SideChatToggleController }) {
  const gt = useGT();
  const label = controller.active ? gt`Hide side chat` : gt`Open side chat`;
  return (
    <SharedTooltipTrigger
      side="bottom"
      label={controller.disabledReason ?? label}
      render={
        <Button
          variant="ghost-muted"
          size="icon-sm"
          aria-label={label}
          aria-pressed={controller.active}
          aria-disabled={controller.disabledReason !== null || controller.pending}
          onClick={() => {
            if (!controller.disabledReason) controller.toggle();
          }}
        />
      }
    >
      <Columns2Icon aria-hidden />
    </SharedTooltipTrigger>
  );
}
