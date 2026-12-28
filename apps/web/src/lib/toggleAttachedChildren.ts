import {
  attachedDescendants,
  type AttachedThreadIndex,
} from "@t3tools/client-runtime/state/attached-threads";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { isAttachedThreadCollapsed, useUiStateStore } from "../uiStateStore";

export function toggleAttachedChildren(parent: string, index: AttachedThreadIndex<unknown>) {
  const ui = useUiStateStore.getState();
  const collapsed = isAttachedThreadCollapsed(ui.attachedThreadCollapsedById, parent);
  ui.toggleAttachedThreadCollapsed(parent);
  if (!collapsed) {
    const hidden = attachedDescendants(index, parent);
    if (hidden.length) useThreadSelectionStore.getState().removeFromSelection(hidden);
  }
}
