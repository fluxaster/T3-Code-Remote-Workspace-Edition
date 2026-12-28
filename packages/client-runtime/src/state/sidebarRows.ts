import {
  attachedThreadKey,
  buildAttachedThreadIndex,
  type AttachedThreadIndex,
  type AttachedThreadLink,
  type AttachedThreadTreeNode,
} from "./attachedThreads.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { ThreadListSection as SidebarSection } from "./threadList.ts";

export const PROJECT_FOLDER_PREVIEW_COUNT = 6;
export type SidebarListMarker =
  | "pinned-header"
  | "active-placeholder"
  | "settled-placeholder"
  | "pinned-divider"
  | "working-header"
  | "snoozed-header"
  | "settled-header";

export type SidebarListItem =
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly section: SidebarSection;
      /** The thread group this row lists under. */
      readonly group?: string;
      /** A member of a collapsed group. It keeps its place in the order and draws no row. */
      readonly hidden?: true;
    }
  | {
      /** A thread group's heading. Its members follow it. */
      readonly kind: "group";
      readonly key: string;
      readonly section: SidebarSection;
      readonly group: string;
      readonly collapsed?: true;
    }
  | { readonly kind: "marker"; readonly marker: SidebarListMarker };

export const sidebarFolderRowId = (key: string) => `folder:${key}`;

interface Outline {
  readonly id: string;
  readonly group: { readonly id: string };
  readonly collapsed: boolean;
}

type Folder<Group> = {
  readonly group: Group;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly collapsed: boolean;
  readonly showAll: boolean;
};

type DisplayFolder<Group> = Folder<Group> & {
  readonly hiddenThreads: readonly EnvironmentThreadShell[];
  readonly canShowLess: boolean;
};

type ThreadItem = Extract<SidebarListItem, { kind: "thread" }>;

export type SidebarVisibleRow<Group, Draft extends string> =
  | Exclude<SidebarListItem, ThreadItem>
  | (ThreadItem & { readonly folder?: string; readonly lastInFolder?: boolean })
  | {
      readonly kind: "draft";
      readonly id: Draft;
      readonly parent: string | null;
      readonly folder?: string;
      readonly lastInFolder?: boolean;
    }
  | { readonly kind: "folder"; readonly folder: DisplayFolder<Group> }
  | { readonly kind: "reveal"; readonly folder: DisplayFolder<Group> }
  | { readonly kind: "recents" };

export interface SidebarRowPlanInput<
  Group extends { readonly projectKey: string },
  Draft extends string,
> {
  readonly pinnedThreads: readonly EnvironmentThreadShell[];
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly workingThreads: readonly EnvironmentThreadShell[];
  readonly snoozedThreads: readonly EnvironmentThreadShell[];
  readonly settledThreads: readonly EnvironmentThreadShell[];
  readonly settledCount: number;
  readonly visibleWorkingThreads: readonly EnvironmentThreadShell[];
  readonly visibleSnoozedThreads: readonly EnvironmentThreadShell[];
  readonly renderedSettledThreads: readonly EnvironmentThreadShell[];
  readonly projectFolders: readonly Folder<Group>[] | null;
  readonly ungroupedActiveThreads: readonly EnvironmentThreadShell[];
  readonly outlines: ReadonlyMap<string, Outline>;
  readonly routeKey: string | null;
  readonly routeDraftId?: Draft | null;
  readonly draftIds: readonly Draft[];
  readonly attachedDraftsByParentKey: ReadonlyMap<string, readonly Draft[]>;
  readonly collapsedParentKeys: ReadonlySet<string> | Readonly<Record<string, boolean>> | undefined;
  readonly getLastVisitedAt?: (thread: EnvironmentThreadShell, key: string) => string | undefined;
}

// Group/shelf boundaries keep their sort position. An attachment collapse spans every boundary.
function rowsInScope<T extends AttachedThreadLink>(
  index: AttachedThreadIndex<T>,
  threads: readonly T[],
  outlines?: ReadonlyMap<string, Outline>,
) {
  const keys = new Set(threads.map(attachedThreadKey));
  const local = (key: string, parent: string) =>
    keys.has(parent) && outlines?.get(key)?.id === outlines?.get(parent)?.id;
  const stack: string[] = [];
  for (const key of keys) {
    const parent = index.parentByKey.get(key);
    if (!parent || !local(key, parent)) stack.push(key);
  }
  stack.reverse();
  const nodes: AttachedThreadTreeNode<T>[] = [];
  while (stack.length) {
    const key = stack.pop()!;
    if (index.hiddenByAncestor.has(key)) continue;
    const node = index.statsByKey.get(key)!;
    nodes.push(node);
    const children = index.childrenByKey.get(key);
    if (!children || node.isCollapsed) continue;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i]!;
      if (keys.has(child) && local(child, key)) stack.push(child);
    }
  }
  return nodes;
}

export function previewAttachedFolder<T extends AttachedThreadLink>(
  index: AttachedThreadIndex<T>,
  threads: readonly T[],
  selected: string | null,
  collapsed: boolean,
  showAll: boolean,
) {
  const nodes = rowsInScope(index, threads);
  const limit = collapsed ? 0 : PROJECT_FOLDER_PREVIEW_COUNT;
  const expanded = showAll && !collapsed;
  const keep = new Set<string>();
  if (
    selected &&
    !index.hiddenByAncestor.has(selected) &&
    nodes.some((node) => node.key === selected)
  ) {
    let key: string | null = selected;
    while (key) {
      keep.add(key);
      key = index.parentByKey.get(key) ?? null;
    }
  }
  const hidden = nodes.slice(limit).filter((node) => !keep.has(node.key));
  return {
    shown: expanded ? nodes : nodes.filter((node, i) => i < limit || keep.has(node.key)),
    hiddenThreads: expanded ? [] : hidden.map(({ thread }) => thread),
    canShowLess: expanded && hidden.length > 0,
  };
}

export function collectSidebarOwnedAttachedDraftIds<Draft extends string>(input: {
  readonly index: Pick<AttachedThreadIndex<unknown>, "byKey">;
  readonly attachedDraftsByParentKey: ReadonlyMap<string, readonly Draft[]>;
}) {
  const owned = new Set<Draft>();
  for (const [key, drafts] of input.attachedDraftsByParentKey) {
    if (input.index.byKey.has(key)) for (const draft of drafts) owned.add(draft);
  }
  return owned;
}

export function buildSidebarRowPlan<
  Group extends { readonly projectKey: string },
  Draft extends string,
>(input: SidebarRowPlanInput<Group, Draft>) {
  const {
    pinnedThreads,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    projectFolders,
    outlines,
    attachedDraftsByParentKey,
    collapsedParentKeys,
  } = input;
  let routeKey = input.routeKey;
  if (input.routeDraftId != null) {
    for (const [key, ids] of attachedDraftsByParentKey) {
      if (ids.includes(input.routeDraftId)) {
        routeKey = key;
        break;
      }
    }
  }
  const index = buildAttachedThreadIndex(
    [...pinnedThreads, ...activeThreads, ...workingThreads, ...snoozedThreads, ...settledThreads],
    {
      collapsedParentKeys,
      getLastVisitedAt: input.getLastVisitedAt,
      attachedDraftCountByParentKey: new Map(
        Array.from(attachedDraftsByParentKey, ([key, ids]) => [key, ids.length]),
      ),
    },
  );
  const rows: SidebarVisibleRow<Group, Draft>[] = [];
  const listItems: SidebarListItem[] = [];
  const orderedThreadKeys: string[] = [];
  const visibleThreadKeys = new Set<string>();
  const navigationParentByKey = new Map<string, string>();
  const owned = collectSidebarOwnedAttachedDraftIds({ index, attachedDraftsByParentKey });
  const topLevelDraftIds = input.draftIds.filter((id) => !owned.has(id));
  const draftIdByRowKey = new Map<string, Draft>();
  const orderedRowKeys: string[] = [];
  function draftRow(id: Draft, parent: string | null, folder?: string, last?: boolean) {
    const key = `draft:${id}`;
    if (draftIdByRowKey.has(key)) return;
    draftIdByRowKey.set(key, id);
    orderedRowKeys.push(key);
    if (parent) navigationParentByKey.set(key, parent);
    rows.push({ kind: "draft", id, parent, ...(folder ? { folder, lastInFolder: !!last } : {}) });
  }
  for (const id of topLevelDraftIds) draftRow(id, null);
  function marker(name: SidebarListMarker) {
    const item = { kind: "marker" as const, marker: name };
    listItems.push(item);
    rows.push(item);
  }
  const emittedGroups = new Set<string>();
  function emit(
    node: AttachedThreadTreeNode<EnvironmentThreadShell>,
    section: SidebarSection,
    folder?: string,
    last?: boolean,
  ) {
    const { key } = node;
    if (visibleThreadKeys.has(key)) return;
    const outline = outlines.get(key);
    if (outline && !emittedGroups.has(outline.id)) {
      const header = {
        kind: "group" as const,
        key: outline.id,
        section,
        group: outline.group.id,
        ...(outline.collapsed ? { collapsed: true as const } : {}),
      };
      listItems.push(header);
      rows.push(header);
      emittedGroups.add(outline.id);
    }
    const item = {
      kind: "thread" as const,
      key,
      section,
      ...(outline ? { group: outline.group.id } : {}),
    };
    if (outline?.collapsed && key !== routeKey) {
      // A collapsed heading needs its member positions for whole-group reordering.
      listItems.push({ ...item, hidden: true });
      return;
    }
    listItems.push(item);
    visibleThreadKeys.add(key);
    orderedThreadKeys.push(key);
    orderedRowKeys.push(key);
    const drafts = node.isCollapsed ? undefined : attachedDraftsByParentKey.get(key);
    rows.push({ ...item, ...(folder ? { folder, lastInFolder: !!last && !drafts?.length } : {}) });
    drafts?.forEach((id, i) => draftRow(id, key, folder, last && i === drafts.length - 1));
    const parent =
      outline?.id ??
      folder ??
      (section === "active" || section === "pinned" ? null : `shelf:${section}`);
    if (parent) navigationParentByKey.set(key, parent);
  }
  function section(threads: readonly EnvironmentThreadShell[], name: SidebarSection) {
    for (const node of rowsInScope(index, threads, outlines)) emit(node, name);
  }
  if (projectFolders?.length || index.byKey.size || input.settledCount) {
    marker("pinned-header");
    section(pinnedThreads, "pinned");
    marker("pinned-divider");
    marker("active-placeholder");
    if (projectFolders === null) section(activeThreads, "active");
    else {
      for (const folder of projectFolders) {
        const { shown, hiddenThreads, canShowLess } = previewAttachedFolder(
          index,
          folder.threads,
          routeKey,
          folder.collapsed,
          folder.showAll,
        );
        const display = { ...folder, hiddenThreads, canShowLess };
        const more = (!folder.collapsed && hiddenThreads.length > 0) || canShowLess;
        rows.push({ kind: "folder", folder: display });
        const key = sidebarFolderRowId(folder.group.projectKey);
        shown.forEach((node, i) => emit(node, "active", key, !more && i === shown.length - 1));
        if (more) rows.push({ kind: "reveal", folder: display });
      }
      const recent = rowsInScope(index, input.ungroupedActiveThreads);
      if (recent.length) rows.push({ kind: "recents" });
      for (const node of recent) emit(node, "active");
    }
    if (workingThreads.length) {
      marker("working-header");
      section(input.visibleWorkingThreads, "working");
    }
    if (snoozedThreads.length) {
      marker("snoozed-header");
      section(input.visibleSnoozedThreads, "snoozed");
    }
    marker("settled-header");
    marker("settled-placeholder");
    section(input.renderedSettledThreads, "settled");
  } else {
    // Keep the view switch and Add project reachable when the inbox has no sessions.
    marker("active-placeholder");
  }
  for (const key of orderedThreadKeys) {
    const parent = index.parentByKey.get(key);
    if (parent && visibleThreadKeys.has(parent)) navigationParentByKey.set(key, parent);
  }
  return {
    rows,
    listItems,
    index,
    topLevelDraftIds,
    orderedThreadKeys,
    visibleThreadKeys,
    draftIdByRowKey,
    orderedRowKeys,
    navigationParentByKey,
  };
}
