import { describe, expect, it } from "vite-plus/test";
import { buildAttachedThreadIndex } from "@t3tools/client-runtime/state/attached-threads";
import {
  buildSidebarRowPlan,
  collectSidebarOwnedAttachedDraftIds,
  type SidebarRowPlanInput,
} from "@t3tools/client-runtime/state/sidebar-rows";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";

import { makeThreadFixture, type ThreadFixtureOverrides } from "../test-fixtures";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import {
  buildAttachedThreadDepthByKey,
  buildAttachedThreadTree,
  collectAttachedDescendantKeys,
  filterVisibleContextDragKeys,
  getAttachedThreadDepth,
  listAttachableParentCandidates,
  MAX_ATTACHED_PARENT_DEPTH,
  resolveAttachedDepthClassName,
  resolveSidebarSweepKeys,
} from "./Sidebar.logic";
import { seedAttachedDraftInitialContext } from "../hooks/useHandleNewThread";
import { hasUserAuthoredDraftContent, matchesAttachedDraft } from "../lib/attachedDraftReuse";
import { moveDraftToProject } from "../lib/moveDraftToProject";
import { SidebarBrandMark } from "./sidebar/SidebarChrome";
import { useThreadSelectionStore } from "../threadSelectionStore";
import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";
import { resolveInitialThreadSidebarWidth } from "./threadSidebarWidth";
import { isAttachedThreadCollapsed, parsePersistedState } from "../uiStateStore";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";

const envId = EnvironmentId.make("env-local");
const otherEnvId = EnvironmentId.make("env-remote");
const projectId = ProjectId.make("proj-1");
const otherProjectId = ProjectId.make("proj-2");

function makeThread(id: string, overrides: ThreadFixtureOverrides = {}) {
  return makeThreadFixture({
    environmentId: envId,
    projectId,
    id: ThreadId.make(id),
    title: `Session ${id}`,
    ...overrides,
  });
}

function threadKeyOf(id: string, environmentId: EnvironmentId = envId) {
  return scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(id)));
}

function rowPlan(
  threads: ReturnType<typeof makeThread>[],
  overrides: Partial<SidebarRowPlanInput<{ projectKey: string }, DraftId>> = {},
) {
  return buildSidebarRowPlan({
    pinnedThreads: [],
    activeThreads: threads,
    workingThreads: [],
    snoozedThreads: [],
    settledThreads: [],
    settledCount: 0,
    visibleWorkingThreads: [],
    visibleSnoozedThreads: [],
    renderedSettledThreads: [],
    projectFolders: null,
    ungroupedActiveThreads: [],
    outlines: new Map(),
    routeKey: null,
    draftIds: [],
    attachedDraftsByParentKey: new Map(),
    collapsedParentKeys: new Set(),
    ...overrides,
  });
}

const baseMenuState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [],
};

describe("buildAttachedThreadTree", () => {
  it("builds a tree preserving input order and clamps visual depth to 3 levels (+20/+40/+60px)", () => {
    const t0 = makeThread("root");
    const t1 = makeThread("child-a", { attachedParentThreadId: ThreadId.make("root") });
    const t2 = makeThread("grandchild", { attachedParentThreadId: ThreadId.make("child-a") });
    const t3 = makeThread("great-grandchild", {
      attachedParentThreadId: ThreadId.make("grandchild"),
    });
    const t4 = makeThread("depth-4", {
      attachedParentThreadId: ThreadId.make("great-grandchild"),
    });
    const t5 = makeThread("child-b", { attachedParentThreadId: ThreadId.make("root") });

    const nodes = buildAttachedThreadTree({ threads: [t0, t1, t2, t3, t4, t5] });

    expect(
      nodes.map((n) => [n.thread.id, n.depth, n.directChildCount, n.totalDescendantCount]),
    ).toEqual([
      ["root", 0, 2, 5],
      ["child-a", 1, 1, 3],
      ["grandchild", 2, 1, 2],
      ["great-grandchild", 3, 1, 1],
      ["depth-4", 3, 0, 0],
      ["child-b", 1, 0, 0],
    ]);
    expect(resolveAttachedDepthClassName(0)).toBe("");
    expect(resolveAttachedDepthClassName(1)).toBe("df-attached-depth-1");
    expect(resolveAttachedDepthClassName(2)).toBe("df-attached-depth-2");
    expect(resolveAttachedDepthClassName(3)).toBe("df-attached-depth-3");
  });

  it("degrades missing parents, self-links, and cycles to top-level with zero lost threads", () => {
    const orphan = makeThread("orphan", {
      attachedParentThreadId: ThreadId.make("archived-parent"),
    });
    const selfLinked = makeThread("self", { attachedParentThreadId: ThreadId.make("self") });
    const cycleA = makeThread("cycle-a", { attachedParentThreadId: ThreadId.make("cycle-b") });
    const cycleB = makeThread("cycle-b", { attachedParentThreadId: ThreadId.make("cycle-a") });

    const nodes = buildAttachedThreadTree({ threads: [orphan, selfLinked, cycleA, cycleB] });

    expect(nodes.map((n) => n.thread.id)).toEqual(["orphan", "self", "cycle-a", "cycle-b"]);
    expect(nodes[0]?.depth).toBe(0);
    expect(nodes[0]?.parentKey).toBeNull();
    expect(nodes[1]?.depth).toBe(0);
    expect(nodes[1]?.parentKey).toBeNull();
    // Cycle-a breaks its back-edge and becomes root; cycle-b remains attached under cycle-a.
    expect(nodes[2]?.depth).toBe(0);
    expect(nodes[3]?.depth).toBe(1);
    expect(nodes[3]?.parentKey).toBe(threadKeyOf("cycle-a"));
  });

  it("collapses descendants and rolls up highest-priority status (approval > input > failed > working > unread)", () => {
    const root = makeThread("root");
    const workingChild = makeThread("working-child", {
      attachedParentThreadId: ThreadId.make("root"),
      runtime: {
        status: "running",
        activeRunId: "run-1" as never,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-03-01T10:00:00.000Z",
      },
    });
    const approvalGrandchild = makeThread("approval-grandchild", {
      attachedParentThreadId: ThreadId.make("working-child"),
      hasPendingApprovals: true,
    });
    const sibling = makeThread("sibling");

    const collapsedNodes = buildAttachedThreadTree({
      threads: [root, workingChild, approvalGrandchild, sibling],
      collapsedParentKeys: { [threadKeyOf("root")]: true },
    });

    expect(collapsedNodes.map((n) => n.thread.id)).toEqual(["root", "sibling"]);
    expect(collapsedNodes[0]).toMatchObject({
      isCollapsed: true,
      directChildCount: 1,
      totalDescendantCount: 2,
      hiddenDescendantCount: 2,
      rollupState: "approval",
    });

    // When approval is cleared, rollup falls back to working.
    const workingOnlyNodes = buildAttachedThreadTree({
      threads: [root, workingChild, { ...approvalGrandchild, hasPendingApprovals: false }, sibling],
      collapsedParentKeys: new Set([threadKeyOf("root")]),
    });
    expect(workingOnlyNodes[0]?.rollupState).toBe("working");
  });
});

describe("listAttachableParentCandidates", () => {
  it("lists only same-project active threads excluding self and descendants, ordered newest first", () => {
    const root = makeThread("root", { updatedAt: "2026-03-01T10:00:00.000Z" });
    const child = makeThread("child", {
      attachedParentThreadId: ThreadId.make("root"),
      updatedAt: "2026-03-01T11:00:00.000Z",
    });
    const grandchild = makeThread("grandchild", {
      attachedParentThreadId: ThreadId.make("child"),
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
    const eligibleOlder = makeThread("older", { updatedAt: "2026-03-01T09:00:00.000Z" });
    const eligibleNewer = makeThread("newer", { updatedAt: "2026-03-01T13:00:00.000Z" });
    const archived = makeThread("archived", {
      archivedAt: "2026-03-01T14:00:00.000Z",
      updatedAt: "2026-03-01T14:00:00.000Z",
    });
    const otherProj = makeThread("other-proj", {
      projectId: otherProjectId,
      updatedAt: "2026-03-01T15:00:00.000Z",
    });
    const otherEnv = makeThread("other-env", {
      environmentId: otherEnvId,
      updatedAt: "2026-03-01T15:00:00.000Z",
    });

    const candidates = listAttachableParentCandidates({
      thread: root,
      candidates: [
        root,
        child,
        grandchild,
        eligibleOlder,
        eligibleNewer,
        archived,
        otherProj,
        otherEnv,
      ],
    });

    expect(candidates.map((c) => c.id)).toEqual(["newer", "older"]);
  });

  it("filters out candidates where candidateDepth + 1 + subtreeHeight > 3 (4-level nesting guard)", () => {
    // Chain A: a0 (depth 0) -> a1 (depth 1) -> a2 (depth 2) -> a3 (depth 3)
    const a0 = makeThread("a0", { updatedAt: "2026-03-01T10:00:00.000Z" });
    const a1 = makeThread("a1", {
      attachedParentThreadId: ThreadId.make("a0"),
      updatedAt: "2026-03-01T10:01:00.000Z",
    });
    const a2 = makeThread("a2", {
      attachedParentThreadId: ThreadId.make("a1"),
      updatedAt: "2026-03-01T10:02:00.000Z",
    });
    const a3 = makeThread("a3", {
      attachedParentThreadId: ThreadId.make("a2"),
      updatedAt: "2026-03-01T10:03:00.000Z",
    });

    // Leaf thread (subtreeHeight = 0): may attach under depth 0, 1, 2; depth 3 is excluded (3+1+0=4 > 3).
    const leaf = makeThread("leaf", { updatedAt: "2026-03-01T10:04:00.000Z" });
    const leafCandidates = listAttachableParentCandidates({
      thread: leaf,
      candidates: [a0, a1, a2, a3, leaf],
    });
    expect(leafCandidates.map((c) => c.id)).toEqual(["a2", "a1", "a0"]);

    // Parent with 1 level of child (subtreeHeight = 1): may attach under depth 0 or 1; depth 2 & 3 excluded.
    const parentH1 = makeThread("p-h1", { updatedAt: "2026-03-01T10:05:00.000Z" });
    const childOfH1 = makeThread("c-h1", {
      attachedParentThreadId: ThreadId.make("p-h1"),
      updatedAt: "2026-03-01T10:06:00.000Z",
    });
    const h1Candidates = listAttachableParentCandidates({
      thread: parentH1,
      candidates: [a0, a1, a2, a3, parentH1, childOfH1],
    });
    expect(h1Candidates.map((c) => c.id)).toEqual(["a1", "a0"]);

    // Parent with 2 levels of descendants (subtreeHeight = 2): only depth 0 allowed (0+1+2=3 <= 3).
    const grandchildOfH1 = makeThread("gc-h1", {
      attachedParentThreadId: ThreadId.make("c-h1"),
      updatedAt: "2026-03-01T10:07:00.000Z",
    });
    const h2Candidates = listAttachableParentCandidates({
      thread: parentH1,
      candidates: [a0, a1, a2, a3, parentH1, childOfH1, grandchildOfH1],
    });
    expect(h2Candidates.map((c) => c.id)).toEqual(["a0"]);

    // Parent with 3 levels of descendants (subtreeHeight = 3): no candidate allowed (0+1+3=4 > 3).
    const greatGrandchild = makeThread("ggc-h1", {
      attachedParentThreadId: ThreadId.make("gc-h1"),
      updatedAt: "2026-03-01T10:08:00.000Z",
    });
    const h3Candidates = listAttachableParentCandidates({
      thread: parentH1,
      candidates: [a0, a1, a2, a3, parentH1, childOfH1, grandchildOfH1, greatGrandchild],
    });
    expect(h3Candidates).toEqual([]);
  });
});

describe("P1-10: collapsed attached descendants excluded from visible order, Shift selection, sweep, and bulk actions", () => {
  it("excludes collapsed attached children from visibleOrderedThreadKeys, Shift range selection, and sweep", () => {
    const parent = makeThread("parent");
    const child = makeThread("child", { attachedParentThreadId: ThreadId.make("parent") });
    const grandchild = makeThread("grandchild", { attachedParentThreadId: ThreadId.make("child") });
    const sibling = makeThread("sibling");
    const threads = [parent, child, grandchild, sibling];

    const collapsedKey = threadKeyOf("parent");
    const { orderedThreadKeys: visibleOrderedThreadKeys } = rowPlan(threads, {
      collapsedParentKeys: { [collapsedKey]: true },
      projectFolders: [
        { group: { projectKey: "proj-1" }, threads, collapsed: false, showAll: false },
      ],
    });

    expect(visibleOrderedThreadKeys).toEqual([threadKeyOf("parent"), threadKeyOf("sibling")]);

    // Shift-selecting from parent to sibling never selects collapsed hidden descendants.
    const selectionStore = useThreadSelectionStore.getState();
    selectionStore.clearSelection();
    try {
      selectionStore.toggleThread(threadKeyOf("parent"), null);
      selectionStore.rangeSelectTo(threadKeyOf("sibling"), visibleOrderedThreadKeys, null);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([
        threadKeyOf("parent"),
        threadKeyOf("sibling"),
      ]);
    } finally {
      useThreadSelectionStore.getState().clearSelection();
    }

    // Action sweep across parent -> sibling also skips collapsed hidden descendants.
    const swept = resolveSidebarSweepKeys(
      visibleOrderedThreadKeys,
      threadKeyOf("parent"),
      threadKeyOf("sibling"),
      () => true,
    );
    expect(swept).toEqual([threadKeyOf("parent"), threadKeyOf("sibling")]);
  });

  it("collects all transitive attached descendants and prunes them from multi-selection on collapse", () => {
    const parent = makeThread("parent");
    const child = makeThread("child", { attachedParentThreadId: ThreadId.make("parent") });
    const grandchild = makeThread("grandchild", { attachedParentThreadId: ThreadId.make("child") });
    const sibling = makeThread("sibling");
    const threads = [parent, child, grandchild, sibling];

    const descendants = collectAttachedDescendantKeys(threads, threadKeyOf("parent"));
    expect(new Set(descendants)).toEqual(
      new Set([threadKeyOf("child"), threadKeyOf("grandchild")]),
    );

    const selectionStore = useThreadSelectionStore.getState();
    selectionStore.clearSelection();
    try {
      selectionStore.toggleThread(threadKeyOf("parent"), null);
      selectionStore.toggleThread(threadKeyOf("child"), null);
      selectionStore.toggleThread(threadKeyOf("grandchild"), null);
      selectionStore.toggleThread(threadKeyOf("sibling"), null);

      // Collapsing parent prunes all hidden descendants from selection while keeping visible rows.
      selectionStore.removeFromSelection(descendants);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([
        threadKeyOf("parent"),
        threadKeyOf("sibling"),
      ]);
    } finally {
      useThreadSelectionStore.getState().clearSelection();
    }
  });

  it("P2-R2-01: filters hidden collapsed descendants out of multi-selection context drags", () => {
    const selected = new Set([
      threadKeyOf("parent"),
      threadKeyOf("child"),
      threadKeyOf("grandchild"),
      threadKeyOf("sibling"),
    ]);
    const visible = new Set([threadKeyOf("parent"), threadKeyOf("sibling")]);

    expect(filterVisibleContextDragKeys(threadKeyOf("parent"), selected, visible)).toEqual([
      threadKeyOf("parent"),
      threadKeyOf("sibling"),
    ]);
    // Dragging an unselected row drags only itself.
    expect(filterVisibleContextDragKeys(threadKeyOf("other"), selected, visible)).toEqual([
      threadKeyOf("other"),
    ]);
  });
});

describe("P2-R2-03: depth-3 attached sessions hide new attached child entries", () => {
  it("computes attached nesting depth accurately with cycle guard and environment scoping", () => {
    const d0 = makeThread("d0");
    const d1 = makeThread("d1", { attachedParentThreadId: d0.id });
    const d2 = makeThread("d2", { attachedParentThreadId: d1.id });
    const d3 = makeThread("d3", { attachedParentThreadId: d2.id });
    const cycleA = makeThread("cyc-a", { attachedParentThreadId: ThreadId.make("cyc-b") });
    const cycleB = makeThread("cyc-b", { attachedParentThreadId: ThreadId.make("cyc-a") });
    const threads = [d0, d1, d2, d3, cycleA, cycleB];

    expect(getAttachedThreadDepth(threads, d0.id)).toBe(0);
    expect(getAttachedThreadDepth(threads, d1.id)).toBe(1);
    expect(getAttachedThreadDepth(threads, d2.id)).toBe(2);
    expect(getAttachedThreadDepth(threads, d3.id)).toBe(3);
    expect(getAttachedThreadDepth(threads, d3.id) < MAX_ATTACHED_PARENT_DEPTH).toBe(false);
    expect(getAttachedThreadDepth(threads, d2.id) < MAX_ATTACHED_PARENT_DEPTH).toBe(true);
    expect(getAttachedThreadDepth(threads, cycleA.id)).toBeLessThanOrEqual(2);
  });

  it("hides New attached session in sidebar and header menus when canCreateAttachedChild is false", () => {
    const sidebarItems = buildSidebarThreadMenuItems({
      ...baseMenuState,
      confirmsDelete: false,
      canAttachSession: true,
      canCreateAttachedChild: false,
      attachedParentThreadId: ThreadId.make("d2"),
      attachableParents: [{ id: ThreadId.make("d0"), title: "Root" }],
    });
    expect(sidebarItems.find((i) => i.id === "new-attached-session")).toBeUndefined();
    expect(sidebarItems.find((i) => i.id === "attach-parent")).toBeDefined();
    expect(sidebarItems.find((i) => i.id === "detach-parent")).toBeDefined();

    const headerItems = buildThreadActionMenuItems({
      ...baseMenuState,
      canAttachSession: true,
      canCreateAttachedChild: false,
      attachedParentThreadId: ThreadId.make("d2"),
      attachableParents: [{ id: ThreadId.make("d0"), title: "Root" }],
    });
    expect(headerItems.find((i) => i.id === "new-attached-session")).toBeUndefined();
    expect(headerItems.find((i) => i.id === "attach-parent")).toBeDefined();
  });
});

describe("Collapsed parent absorbs unsent attached drafts into badge count instead of jumping to top Drafts", () => {
  it("counts attached drafts in parent hiddenDescendantCount and excludes them from top Drafts when parent is visible/collapsed", () => {
    const parent = makeThread("parent");
    const child = makeThread("child", { attachedParentThreadId: parent.id });
    const draftUnderParent = DraftId.make("draft-under-parent");
    const draftUnderChild = DraftId.make("draft-under-child");
    const draftUnderArchivedParent = DraftId.make("draft-orphan");
    const attachedDraftsByParentKey = new Map<string, readonly DraftId[]>([
      [threadKeyOf("parent"), [draftUnderParent]],
      [threadKeyOf("child"), [draftUnderChild]],
      [threadKeyOf("archived-parent"), [draftUnderArchivedParent]],
    ]);
    const attachedDraftCountByParentKey = new Map<string, number>([
      [threadKeyOf("parent"), 1],
      [threadKeyOf("child"), 1],
      [threadKeyOf("archived-parent"), 1],
    ]);

    const collapsedNodes = buildAttachedThreadTree({
      threads: [parent, child],
      collapsedParentKeys: { [threadKeyOf("parent")]: true },
      attachedDraftCountByParentKey,
    });

    expect(collapsedNodes).toHaveLength(1);
    expect(collapsedNodes[0]).toMatchObject({
      isCollapsed: true,
      // 1 direct server child + 1 direct draft = 2 direct children
      directChildCount: 2,
      // 1 direct draft + 1 server child + 1 draft under child = 3 hidden descendants
      totalDescendantCount: 3,
      hiddenDescendantCount: 3,
    });

    const owned = collectSidebarOwnedAttachedDraftIds({
      index: buildAttachedThreadIndex([parent, child]),
      attachedDraftsByParentKey,
    });
    expect(owned.has(draftUnderParent)).toBe(true);
    expect(owned.has(draftUnderChild)).toBe(true);
    // Only drafts whose parent is absent/archived fall back to the top Drafts block.
    expect(owned.has(draftUnderArchivedParent)).toBe(false);
  });

  it("allows collapsing a parent that has only an unsent attached draft (0 server children)", () => {
    const parentOnlyDraft = makeThread("parent-draft-only");
    const collapsedNodes = buildAttachedThreadTree({
      threads: [parentOnlyDraft],
      collapsedParentKeys: { [threadKeyOf("parent-draft-only")]: true },
      attachedDraftCountByParentKey: new Map([[threadKeyOf("parent-draft-only"), 1]]),
    });
    expect(collapsedNodes[0]).toMatchObject({
      isCollapsed: true,
      directChildCount: 1,
      hiddenDescendantCount: 1,
    });
  });
});

describe("Custom workspace branding", () => {
  it("renders T3 Code Workspace brand mark", () => {
    const html = renderToStaticMarkup(createElement(SidebarBrandMark, { onBackdrop: false }));
    expect(html).toContain('aria-label="T3"');
    expect(html).toContain("Code");
    expect(html).toContain("Workspace");
  });
});

describe("Astra R3 P2 fixes (P2-R3-02, P2-R3-03, P2-R3-04)", () => {
  it("P2-R3-02: manually removing and re-adding the same parent context chip protects it from auto-removal on unnest/project switch", () => {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("draft-manual-readd-parent");
    const parentId = ThreadId.make("parent-readd");
    const parentRef = scopeThreadRef(envId, parentId);
    const parentRecord = threadContextRecord(parentRef, "Parent Architecture");

    try {
      store.setLogicalProjectDraftThreadId(
        "logical-proj",
        scopeProjectRef(envId, projectId),
        draftId,
        {
          threadId: ThreadId.make("child-readd"),
          attachedParentThreadId: parentId,
        },
      );
      seedAttachedDraftInitialContext({
        draftId,
        attachedParentThread: { environmentId: envId, id: parentId, title: "Parent Architecture" },
        initialPromptText: "Investigate cache behavior",
        hasExistingContent: false,
      });
      expect(
        useComposerDraftStore.getState().getDraftSession(draftId)
          ?.autoAttachedParentContextThreadId,
      ).toBe(parentId);

      // User manually removes the auto-injected parent chip -> provenance marker must clear.
      store.setThreadContexts(draftId, []);
      expect(
        useComposerDraftStore.getState().getDraftSession(draftId)
          ?.autoAttachedParentContextThreadId,
      ).toBeUndefined();

      // User manually adds the same parent thread back as an explicit reference.
      store.addThreadContexts(draftId, [parentRecord], { insertAtCaret: false });

      // Unnesting & switching project must preserve the user's manually re-added parent reference!
      store.setDraftThreadContext(draftId, { attachedParentThreadId: null });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.threadContexts).toEqual([
        parentRecord,
      ]);

      const moved = moveDraftToProject(draftId, {
        id: otherProjectId,
        environmentId: envId,
        title: "Other Project",
        workspaceRoot: "/repo/other",
        archivedAt: null,
      } as never);
      expect(moved).toBe(true);
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.threadContexts).toEqual([
        parentRecord,
      ]);
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toContain(
        "Investigate cache behavior",
      );
    } finally {
      useComposerDraftStore.getState().clearDraftThread(draftId);
    }
  });

  it("P2-R3-03: inserts expanded inline attached drafts right after their parent in keyboard navigation order and omits collapsed ones", () => {
    const topDraft = DraftId.make("draft-top");
    const childDraft = DraftId.make("draft-under-parent");
    const hiddenDraft = DraftId.make("draft-under-collapsed");
    const attachedDraftsByParentKey = new Map<string, readonly DraftId[]>([
      [threadKeyOf("parent-open"), [childDraft]],
      [threadKeyOf("parent-closed"), [hiddenDraft]],
    ]);

    const { orderedRowKeys, draftIdByRowKey } = rowPlan(
      [makeThread("parent-open"), makeThread("parent-closed"), makeThread("sibling")],
      {
        draftIds: [topDraft, childDraft, hiddenDraft],
        collapsedParentKeys: { [threadKeyOf("parent-closed")]: true },
        attachedDraftsByParentKey,
      },
    );

    expect(orderedRowKeys).toEqual([
      `draft:${topDraft}`,
      threadKeyOf("parent-open"),
      `draft:${childDraft}`,
      threadKeyOf("parent-closed"),
      threadKeyOf("sibling"),
    ]);
    expect(draftIdByRowKey.get(`draft:${topDraft}`)).toBe(topDraft);
    expect(draftIdByRowKey.get(`draft:${childDraft}`)).toBe(childDraft);
    expect(draftIdByRowKey.has(`draft:${hiddenDraft}`)).toBe(false);
  });

  it("P2-R3-04: buildAttachedThreadDepthByKey computes O(N) depth map matching getAttachedThreadDepth including cycles", () => {
    const d0 = makeThread("d0");
    const d1 = makeThread("d1", { attachedParentThreadId: d0.id });
    const d2 = makeThread("d2", { attachedParentThreadId: d1.id });
    const d3 = makeThread("d3", { attachedParentThreadId: d2.id });
    const cycA = makeThread("cyc-a", { attachedParentThreadId: ThreadId.make("cyc-b") });
    const cycB = makeThread("cyc-b", { attachedParentThreadId: ThreadId.make("cyc-a") });
    const list = [d0, d1, d2, d3, cycA, cycB];

    const map = buildAttachedThreadDepthByKey(list);
    expect(map.get(threadKeyOf("d0"))).toBe(0);
    expect(map.get(threadKeyOf("d1"))).toBe(1);
    expect(map.get(threadKeyOf("d2"))).toBe(2);
    expect(map.get(threadKeyOf("d3"))).toBe(3);
    expect(map.get(threadKeyOf("cyc-a"))).toBeLessThanOrEqual(2);
    expect(map.get(threadKeyOf("cyc-b"))).toBeLessThanOrEqual(2);
  });
});

describe("attached session context menu items", () => {
  it("emits New attached session, Attach to session…, Move to top level, and Hide/Show nested sessions", () => {
    const sidebarItems = buildSidebarThreadMenuItems({
      ...baseMenuState,
      confirmsDelete: false,
      canAttachSession: true,
      attachedParentThreadId: ThreadId.make("parent-1"),
      attachableParents: [
        { id: ThreadId.make("parent-1"), title: "Parent One" },
        { id: ThreadId.make("parent-2"), title: "Parent Two" },
      ],
      attachedChildCount: 2,
      attachedChildrenCollapsed: false,
    });

    expect(sidebarItems.find((i) => i.id === "new-attached-session")?.label).toBe(
      "New attached session",
    );
    expect(sidebarItems.find((i) => i.id === "toggle-attached-children")?.label).toBe(
      "Hide nested sessions",
    );
    expect(sidebarItems.find((i) => i.id === "detach-parent")?.label).toBe("Move to top level");
    const attachSubmenu = sidebarItems.find((i) => i.id === "attach-parent");
    expect(attachSubmenu?.label).toBe("Attach to session…");
    expect(attachSubmenu?.children).toEqual([
      { id: "attach-parent:parent-1", label: "Parent One", checked: true },
      { id: "attach-parent:parent-2", label: "Parent Two" },
    ]);

    const headerItems = buildThreadActionMenuItems({
      ...baseMenuState,
      canOperate: false,
      canAttachSession: true,
      attachedParentThreadId: ThreadId.make("parent-1"),
      attachableParents: [{ id: ThreadId.make("parent-1"), title: "Parent One" }],
      attachedChildCount: 1,
      attachedChildrenCollapsed: true,
    });
    expect(headerItems.find((i) => i.id === "new-attached-session")?.disabled).toBeUndefined();
    expect(headerItems.find((i) => i.id === "toggle-attached-children")?.label).toBe(
      "Show nested sessions",
    );
    expect(headerItems.find((i) => i.id === "toggle-attached-children")?.disabled).toBeUndefined();
    expect(headerItems.find((i) => i.id === "attach-parent")?.disabled).toBe(true);
    expect(headerItems.find((i) => i.id === "detach-parent")?.disabled).toBe(true);
  });
});

describe("Claude Desktop sidebar defaults, UI persistence, and draft contract", () => {
  it("defaults sidebar width to 288px", () => {
    expect(resolveInitialThreadSidebarWidth(null)).toBe(288);
  });

  it("persists attachedThreadCollapsedById and sidebarViewMode in uiStateStore", () => {
    const parsed = parsePersistedState({
      attachedThreadCollapsedById: { "env-local:root": true },
      sidebarViewMode: "projects",
    });
    expect(isAttachedThreadCollapsed(parsed.attachedThreadCollapsedById, "env-local:root")).toBe(
      true,
    );
    expect(isAttachedThreadCollapsed(parsed.attachedThreadCollapsedById, "env-local:other")).toBe(
      false,
    );
    expect(parsed.sidebarViewMode).toBe("projects");
  });

  it("stores, updates, and clears attachedParentThreadId on drafts independently of the project draft", () => {
    const store = useComposerDraftStore.getState();
    const projectRef = scopeProjectRef(envId, projectId);
    const ordinaryDraftId = DraftId.make("draft-ordinary");
    const attachedDraftId = DraftId.make("draft-attached");
    const parentId = ThreadId.make("parent-session");

    try {
      store.setLogicalProjectDraftThreadId("logical-proj", projectRef, ordinaryDraftId, {
        threadId: ThreadId.make("thread-ordinary"),
      });
      store.setLogicalProjectDraftThreadId("logical-proj", projectRef, attachedDraftId, {
        threadId: ThreadId.make("thread-attached"),
        attachedParentThreadId: parentId,
      });

      expect(
        useComposerDraftStore.getState().getDraftSessionByLogicalProjectKey("logical-proj")
          ?.draftId,
      ).toBe(ordinaryDraftId);
      expect(
        useComposerDraftStore
          .getState()
          .getDraftSessionByLogicalProjectKey("logical-proj", undefined, parentId)?.draftId,
      ).toBe(attachedDraftId);
      expect(
        useComposerDraftStore.getState().getDraftSession(attachedDraftId)?.attachedParentThreadId,
      ).toBe(parentId);

      // Clearing attachedParentThreadId via setDraftThreadContext removes it cleanly.
      useComposerDraftStore
        .getState()
        .setDraftThreadContext(attachedDraftId, { attachedParentThreadId: null });
      expect(
        useComposerDraftStore.getState().getDraftSession(attachedDraftId)?.attachedParentThreadId,
      ).toBeUndefined();
    } finally {
      useComposerDraftStore.getState().clearDraftThread(ordinaryDraftId);
      useComposerDraftStore.getState().clearDraftThread(attachedDraftId);
    }
  });
});

it("reads each attachment link once when collecting drafts under 800 collapsed parents", () => {
  let reads = 0;
  const threads = Array.from({ length: 1600 }, (_, index) => {
    const row = makeThread(String(index));
    const parent = index % 2 ? ThreadId.make(String(index - 1)) : null;
    return {
      ...row,
      get attachedParentThreadId() {
        reads += 1;
        return parent;
      },
    };
  });
  const collapsedParentKeys = new Set(
    Array.from({ length: 800 }, (_, i) => threadKeyOf(String(i * 2))),
  );
  const draft = DraftId.make("pending");
  const attachedDraftsByParentKey = new Map([[threadKeyOf("1599"), [draft]]]);
  const plan = rowPlan(threads, {
    collapsedParentKeys,
    attachedDraftsByParentKey,
    draftIds: [draft],
  });
  expect(plan.topLevelDraftIds).toEqual([]);
  expect(plan.orderedRowKeys).toHaveLength(800);
  expect(reads).toBe(1600);
});

describe("sidebar row plan", () => {
  it("builds a complete tree before preview and preserves route ancestry without piercing collapse", () => {
    const parent = makeThread("parent");
    const child = makeThread("child", { attachedParentThreadId: parent.id });
    const top = Array.from({ length: 7 }, (_, i) => makeThread("other-" + i));
    const threads = [child, ...top, parent];
    const projectFolders = [
      { group: { projectKey: "folder" }, threads, collapsed: false, showAll: false },
    ];
    const preview = rowPlan(threads, { projectFolders });
    expect(preview.orderedThreadKeys).toEqual(
      top.slice(0, 6).map((thread) => threadKeyOf(thread.id)),
    );
    const routed = rowPlan(threads, { projectFolders, routeKey: threadKeyOf("child") });
    expect(routed.orderedThreadKeys.slice(-2)).toEqual([
      threadKeyOf("parent"),
      threadKeyOf("child"),
    ]);
    expect(routed.navigationParentByKey.get(threadKeyOf("child"))).toBe(threadKeyOf("parent"));
    const draft = DraftId.make("attached-beyond-preview");
    const draftRoute = {
      projectFolders,
      routeDraftId: draft,
      draftIds: [draft],
      attachedDraftsByParentKey: new Map([[threadKeyOf("child"), [draft]]]),
    };
    const activeDraft = rowPlan(threads, draftRoute);
    expect(activeDraft.orderedRowKeys).toEqual([...routed.orderedRowKeys, `draft:${draft}`]);
    expect(activeDraft.navigationParentByKey.get(`draft:${draft}`)).toBe(threadKeyOf("child"));
    const collapsed = rowPlan(threads, {
      ...draftRoute,
      projectFolders: [{ ...projectFolders[0]!, collapsed: true, showAll: true }],
      collapsedParentKeys: new Set([threadKeyOf("parent")]),
    });
    expect(collapsed.orderedRowKeys).toEqual([]);
    const plan = rowPlan(threads, {
      projectFolders,
      routeKey: threadKeyOf("child"),
      collapsedParentKeys: new Set([threadKeyOf("parent")]),
    });
    expect(plan.orderedThreadKeys).toEqual(preview.orderedThreadKeys);
    const reveal = plan.rows.find((row) => row.kind === "reveal");
    expect(reveal?.kind === "reveal" && reveal.folder.hiddenThreads.length).toBe(2);
  });

  it("respects parent collapse within and across groups and shelves, including an open row", () => {
    const parent = makeThread("parent");
    const child = makeThread("child", { attachedParentThreadId: parent.id });
    const sibling = makeThread("sibling");
    const group = { id: "group:active:a", group: { id: "a" }, collapsed: false };
    const options = {
      routeKey: threadKeyOf("child"),
      collapsedParentKeys: new Set([threadKeyOf("parent")]),
    };
    for (const childGroup of [group, { ...group, id: "group:active:b", group: { id: "b" } }]) {
      const outlines = new Map([
        [threadKeyOf("child"), childGroup],
        [threadKeyOf("parent"), group],
      ]);
      const plan = rowPlan([child, parent, sibling], { ...options, outlines });
      expect(plan.rows.filter((row) => row.kind === "group")).toHaveLength(1);
      expect(plan.orderedThreadKeys).toEqual([threadKeyOf("parent"), threadKeyOf("sibling")]);
      expect(plan.listItems.filter((row) => row.kind === "thread").map((row) => row.key)).toEqual(
        plan.orderedThreadKeys,
      );
    }
    expect(rowPlan([child], { ...options, pinnedThreads: [parent] }).orderedRowKeys).toEqual([
      threadKeyOf("parent"),
    ]);
  });

  it.each([400, 800, 1600, 3200])("visits %i links once in deep, wide and mixed trees", (count) => {
    for (const shape of ["chain", "wide", "mixed"]) {
      let reads = 0;
      const threads = Array.from({ length: count }, (_, i) => {
        const row = makeThread(String(i));
        const parent = shape === "chain" ? i - 1 : shape === "wide" ? 0 : i - (i % 4);
        return {
          ...row,
          get attachedParentThreadId() {
            reads += 1;
            return i > parent && parent >= 0 ? ThreadId.make(String(parent)) : null;
          },
        };
      });
      const outlines = new Map(
        threads.map((row, i) => {
          const id = String(i % 7);
          return [threadKeyOf(row.id), { id: "g:" + id, group: { id }, collapsed: false }] as const;
        }),
      );
      const plan = rowPlan(threads, { outlines });
      expect(plan.visibleThreadKeys.size).toBe(count);
      expect(reads).toBe(count);
      expect(plan.index.statsByKey.get(threadKeyOf("0"))?.totalDescendantCount).toBe(
        shape === "mixed" ? 3 : count - 1,
      );
    }
  });
});

it("reuses only the machine-scoped automatic attachment, protecting edits, pending keys and promotion", () => {
  const store = useComposerDraftStore.getState();
  const id = DraftId.make("reusable-auto");
  const parent = ThreadId.make("parent");
  const project = scopeProjectRef(envId, projectId);
  try {
    store.setLogicalProjectDraftThreadId("logical", project, id, {
      threadId: ThreadId.make("draft-child"),
      attachedParentThreadId: parent,
    });
    const seed = {
      draftId: id,
      attachedParentThread: { environmentId: envId, id: parent, title: "Root" },
      hasExistingContent: false,
    };
    seedAttachedDraftInitialContext(seed);
    const draft = store.getComposerDraft(id)!;
    const session = store.getDraftSession(id)!;
    expect(hasUserAuthoredDraftContent(draft, session, false)).toBe(false);
    expect(hasUserAuthoredDraftContent(draft, session, true)).toBe(true);
    expect(
      matchesAttachedDraft(session, scopeProjectRef(otherEnvId, projectId), parent, undefined),
    ).toBe(false);
    expect(
      matchesAttachedDraft(
        { ...session, promotedTo: scopeThreadRef(envId, session.threadId) },
        project,
        parent,
        undefined,
      ),
    ).toBe(false);
    seedAttachedDraftInitialContext({ ...seed, initialPromptText: "Read the tests" });
    const edited = store.getComposerDraft(id)!;
    expect(edited.prompt).toContain(draft.prompt.trim());
    expect(hasUserAuthoredDraftContent(edited, session, false)).toBe(true);
    store.setThreadContexts(id, []);
    store.setPrompt(id, "");
    store.addThreadContexts(id, draft.threadContexts, { insertAtCaret: false });
    expect(
      hasUserAuthoredDraftContent(store.getComposerDraft(id), store.getDraftSession(id), false),
    ).toBe(true);
  } finally {
    store.clearDraftThread(id);
  }
});
