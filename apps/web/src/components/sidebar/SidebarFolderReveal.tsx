import { sidebarFolderRowId } from "@t3tools/client-runtime/state/sidebar-rows";
import { ChevronDownIcon } from "lucide-react";
import { useGT, part, plural } from "gt-react";
import { cn } from "../../lib/utils";

export function SidebarFolderReveal({
  projectKey,
  count,
  onToggle,
}: {
  readonly projectKey: string;
  readonly count: number;
  readonly onToggle: (key: string) => void;
}) {
  const gt = useGT();
  const folderRow = sidebarFolderRowId(projectKey);
  const showMore = count > 0;
  return (
    <li data-folder-last-child="true" className="df-accordion-guide-item list-none">
      <button
        type="button"
        data-sidebar-row={`${folderRow}:more`}
        data-sidebar-parent={folderRow}
        onClick={() => onToggle(projectKey)}
        className={cn(
          "flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 ps-8 text-left text-xs font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3.5 shrink-0", !showMore && "rotate-180")}
        />
        {showMore
          ? gt`${plural(
              { count: count },
              {
                one: part`Show ${{ count: count }} more`,
                other: part`Show ${{ count: count }} more`,
              },
            )}`
          : gt`Show less`}
      </button>
    </li>
  );
}
