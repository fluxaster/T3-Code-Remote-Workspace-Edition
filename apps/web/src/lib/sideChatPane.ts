import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveSideThreadOpenTarget,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import type {
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  SideThreadOpenTarget,
} from "@t3tools/contracts";

import type { ToolCallDiffTarget } from "../diffPanelStore";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import type { useNavigate } from "@tanstack/react-router";

import { getClientSettings } from "../hooks/useSettings";
import { linkedThreadRouteParams } from "../linkedThreadSurface";
import { isElementOfAnyWindow } from "./ownerWindow";
import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
  type ThreadRightPanelState,
  type ThreadSurface,
} from "../rightPanelStore";
import { isThreadPoppedOut } from "../threadPopoutStore";

/** Whether an event started in the side chat pane (`data-side-chat-pane`), which the main chat ignores. */
export function isInSideChatPane(target: EventTarget | null): boolean {
  return isElementOfAnyWindow(target) && target.closest("[data-side-chat-pane]") !== null;
}

/**
 * Opens an embedded side thread's tool diffs in its parent's diff panel and runs its shell commands
 * in the parent's terminal drawer, since the embedded view hides its own. Other panel actions reach
 * the parent through `hostRightPanel`; diff selection and the drawer are not panel state.
 */
export interface SideChatParentPanel {
  /** The thread whose panel shows the embedded one. */
  readonly hostRef: ScopedThreadRef;
  readonly openToolDiff: (target: ToolCallDiffTarget) => void;
  readonly runShellCommand: (command: string) => void;
}

/**
 * Where opening `threadRef` should route. A side chat opens as a tab of its parent and returns the
 * parent; any other thread returns `threadRef`. So does the side chat of a parent in a thread
 * pop-out, which shows no such tab, and for a click in a pop-out (`fromPopout`) a side chat in
 * its own window, which the pop-out's router raises. The main window keeps the parent.
 */
export function resolveThreadOpenRoute(
  threadRef: ScopedThreadRef,
  thread: Pick<OrchestrationV2ThreadShell, "lineage"> | null,
  fromPopout: boolean,
): ScopedThreadRef {
  const parentThreadId = thread?.lineage.sideChat === true ? thread.lineage.parentThreadId : null;
  if (parentThreadId === null) return threadRef;
  const parentRef = scopeThreadRef(threadRef.environmentId, parentThreadId);
  if (isThreadPoppedOut(parentRef) || (fromPopout && isThreadPoppedOut(threadRef))) {
    return threadRef;
  }
  useRightPanelStore.getState().openThread(parentRef, threadRef.threadId);
  return parentRef;
}

/**
 * Whether `panelRef`'s right panel can show `threadRef` as a tab: a thread of the same environment
 * that is not the one the panel belongs to. A thread pop-out shows one conversation, so its panel
 * takes none.
 */
function canOpenThreadInPanel(
  threadRef: ScopedThreadRef,
  panelRef: ScopedThreadRef | null,
): panelRef is ScopedThreadRef {
  if (panelRef === null) return false;
  const host = rightPanelHostRef(panelRef);
  return (
    host.environmentId === threadRef.environmentId &&
    host.threadId !== threadRef.threadId &&
    !isThreadPoppedOut(host)
  );
}

export function resolveSideChatTab(
  parent: ScopedThreadRef | null,
  panel: ThreadRightPanelState,
  children: ReadonlyArray<{
    readonly id: ScopedThreadRef["threadId"];
    readonly environmentId: ScopedThreadRef["environmentId"];
    readonly lineage: OrchestrationV2ThreadShell["lineage"];
    readonly archivedAt: string | null;
    readonly deletedAt: string | null;
  }>,
) {
  if (!parent || !panel.surfaces.length) return null;
  const own = new Set(
    children
      .filter(
        (child) =>
          child.environmentId === parent.environmentId &&
          child.lineage.sideChat === true &&
          child.lineage.parentThreadId === parent.threadId &&
          !child.archivedAt &&
          !child.deletedAt,
      )
      .map((child) => child.id),
  );
  const tabs = panel.surfaces.filter(
    (surface): surface is ThreadSurface => surface.kind === "thread" && own.has(surface.threadId),
  );
  return tabs.find((tab) => tab.id === panel.activeSurfaceId) ?? tabs.at(-1) ?? null;
}

export function toggleExistingSideChat(parent: ScopedThreadRef, tab: ThreadSurface) {
  const store = useRightPanelStore.getState();
  const panel = selectThreadRightPanelState(store.byThreadKey, parent);
  if (panel.isOpen && panel.activeSurfaceId === tab.id) store.close(parent);
  else store.activateSurface(parent, tab.id);
}

export function openThreadInPanelOnly(input: {
  readonly threadRef: ScopedThreadRef;
  readonly panelRef: ScopedThreadRef | null;
}) {
  const { panelRef, threadRef } = input;
  if (!canOpenThreadInPanel(threadRef, panelRef) || isThreadPoppedOut(threadRef)) return false;
  useRightPanelStore.getState().openThread(panelRef, threadRef.threadId);
  return true;
}

export function releaseDraftParentTab(host: ScopedThreadRef, parent: ScopedThreadRef["threadId"]) {
  const store = useRightPanelStore.getState();
  const panel = selectThreadRightPanelState(store.byThreadKey, host);
  const tab = panel.surfaces.find(
    (surface) => surface.kind === "thread" && surface.threadId === parent,
  );
  if (tab) store.closeSurface(host, tab.id);
}

/**
 * Opens a side chat or subagent where the click asked: as a tab beside `panelRef`, the thread the
 * click happened in, or on the main screen through `navigate`. Returns where it went.
 */
export function openSideThread(input: {
  readonly threadRef: ScopedThreadRef;
  readonly panelRef: ScopedThreadRef | null;
  readonly intent: SideThreadOpenIntent;
  readonly navigate: (threadRef: ScopedThreadRef) => void;
}): SideThreadOpenTarget {
  const { threadRef, panelRef } = input;
  const target = resolveSideThreadOpenTarget({
    preference: getClientSettings().sideThreadOpenTarget,
    intent: input.intent,
    panelAvailable: canOpenThreadInPanel(threadRef, panelRef),
  });
  if (target === "panel" && panelRef !== null) {
    useRightPanelStore.getState().openThread(panelRef, threadRef.threadId);
  } else {
    input.navigate(threadRef);
  }
  return target;
}

/**
 * Opens the read-only view of a linked environment's thread where the click asked: as a tab in
 * `panelRef`'s right panel, or on the main screen, which is also where it goes without a panel.
 */
export function openLinkedThreadRead(input: {
  readonly panelRef: ScopedThreadRef | null;
  readonly target: LinkedThreadTarget;
  readonly intent: SideThreadOpenIntent;
  readonly navigate: ReturnType<typeof useNavigate>;
}) {
  const { panelRef, target } = input;
  const place = resolveSideThreadOpenTarget({
    preference: getClientSettings().sideThreadOpenTarget,
    intent: input.intent,
    panelAvailable: panelRef !== null && !isThreadPoppedOut(rightPanelHostRef(panelRef)),
  });
  if (place === "panel" && panelRef !== null) {
    useRightPanelStore.getState().openLinkedThread(panelRef, target);
    return;
  }
  void input.navigate({
    to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
    params: linkedThreadRouteParams(target),
  });
}
