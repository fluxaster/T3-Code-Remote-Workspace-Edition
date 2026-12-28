import { useState } from "react";
import {
  buildSidebarRowPlan,
  type SidebarRowPlanInput,
} from "@t3tools/client-runtime/state/sidebar-rows";

import type { DraftId } from "../../composerDraftStore";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt, sidebarListItemId } from "../Sidebar.logic";

type RowsInput = Omit<
  SidebarRowPlanInput<SidebarProjectSnapshot, DraftId>,
  "collapsedParentKeys" | "getLastVisitedAt"
>;

export function useSidebarRows(input: RowsInput) {
  const collapsedParentKeys = useUiStateStore((store) => store.attachedThreadCollapsedById);
  const visited = useUiStateStore((store) => store.threadLastVisitedAtById);
  const plan = buildSidebarRowPlan({
    ...input,
    collapsedParentKeys,
    getLastVisitedAt: (thread, key) =>
      resolveThreadLastVisitedAt(thread.lastVisitedAt, visited[key]),
  });
  const sidebarListItemsFresh = plan.listItems;
  // Preserve the list while streamed updates leave order unchanged to retain row memoization.
  const sidebarListItemsKey = sidebarListItemsFresh
    .map((item) =>
      item.kind === "marker"
        ? item.marker
        : item.section +
          ":" +
          item.key +
          (item.kind === "thread" && item.group
            ? ":" + item.group + (item.hidden ? ":hidden" : "")
            : item.kind === "group" && item.collapsed
              ? ":collapsed"
              : ""),
    )
    .join("\n");
  const snapshot = () => ({
    key: sidebarListItemsKey,
    items: sidebarListItemsFresh,
    ids: sidebarListItemsFresh.map(sidebarListItemId),
  });
  const [retained, setRetained] = useState(snapshot);
  const current = retained.key === sidebarListItemsKey ? retained : snapshot();
  if (current !== retained) setRetained(current);
  return {
    ...plan,
    sidebarListItems: current.items,
    sidebarSortableIds: current.ids,
    sidebarListItemsKey,
  };
}
