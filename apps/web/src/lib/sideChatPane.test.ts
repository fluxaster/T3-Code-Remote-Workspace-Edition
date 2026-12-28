import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { selectThreadRightPanelState } from "../rightPanelStore";
import { useThreadPopoutStore, type ThreadPopout } from "../threadPopoutStore";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  openSideThread,
  openThreadInPanelOnly,
  releaseDraftParentTab,
  resolveThreadOpenRoute,
} from "./sideChatPane";

const environmentId = EnvironmentId.make("environment:test");
const mainRef = scopeThreadRef(environmentId, ThreadId.make("main"));
const sideChatRef = scopeThreadRef(environmentId, ThreadId.make("side-chat"));

it("routes a side chat to its parent with the side chat tab active", () => {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const route = resolveThreadOpenRoute(
    sideChatRef,
    { lineage: { sideChat: true, parentThreadId: mainRef.threadId } as never },
    false,
  );

  expect(route).toEqual(mainRef);
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, mainRef)?.id,
  ).toBe("thread:side-chat");
  expect(
    resolveThreadOpenRoute(
      mainRef,
      { lineage: { sideChat: false, parentThreadId: null } as never },
      false,
    ),
  ).toBe(mainRef);
});

it("opens a side thread beside the thread the click was in, or in its place", () => {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const navigated: unknown[] = [];
  const open = (
    input: Pick<Parameters<typeof openSideThread>[0], "threadRef" | "panelRef" | "intent">,
  ) => openSideThread({ ...input, navigate: (ref) => void navigated.push(ref) });
  const surfaces = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, mainRef).surfaces;

  expect(open({ threadRef: sideChatRef, panelRef: mainRef, intent: "primary" })).toBe("panel");
  expect(surfaces().map((surface) => surface.id)).toEqual(["thread:side-chat"]);
  expect(navigated).toEqual([]);

  expect(open({ threadRef: sideChatRef, panelRef: mainRef, intent: "alternate" })).toBe("main");
  expect(navigated).toEqual([sideChatRef]);

  // No panel shows a thread beside itself, of another environment, or where there is none.
  const elsewhere = scopeThreadRef(EnvironmentId.make("environment:other"), sideChatRef.threadId);
  expect(open({ threadRef: mainRef, panelRef: mainRef, intent: "panel" })).toBe("main");
  expect(open({ threadRef: elsewhere, panelRef: mainRef, intent: "panel" })).toBe("main");
  expect(open({ threadRef: sideChatRef, panelRef: null, intent: "panel" })).toBe("main");
  expect(navigated).toEqual([sideChatRef, mainRef, elsewhere, sideChatRef]);
  expect(surfaces()).toHaveLength(1);
});

it("keeps strict splits in the draft's reserved panel and rejects missing, popped-out and foreign hosts", () => {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const draft = scopeThreadRef(environmentId, ThreadId.make("reserved"));
  const open = (panelRef: typeof draft | null) =>
    openThreadInPanelOnly({ panelRef, threadRef: mainRef });
  expect(open(null)).toBe(false);
  expect(open(mainRef)).toBe(false);
  expect(open(scopeThreadRef(EnvironmentId.make("other"), draft.threadId))).toBe(false);
  useThreadPopoutStore.setState({ popouts: [{ key: scopedThreadKey(draft) } as ThreadPopout] });
  try {
    expect(open(draft)).toBe(false);
  } finally {
    useThreadPopoutStore.setState({ popouts: [] });
  }
  const store = useRightPanelStore.getState();
  store.openFile(draft, "example.ts");
  expect(open(draft)).toBe(true);
  expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, draft)?.id).toBe(
    "thread:main",
  );
  releaseDraftParentTab(draft, mainRef.threadId);
  expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, draft)?.id).toBe(
    "file:example.ts",
  );
});
