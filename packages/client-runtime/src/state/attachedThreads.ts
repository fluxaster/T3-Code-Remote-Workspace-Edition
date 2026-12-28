import {
  isListedThreadLineage,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import { type EnvironmentThreadShell, threadRuntimeIsActive } from "./models.ts";
import { hasUnseenRunFailure } from "./threadSettled.ts";
import { hasUnseenCompletion } from "./threadStatus.ts";

export const MAX_ATTACHED_PARENT_DEPTH = 3;

export type AttachedThreadLink = {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly attachedParentThreadId?: ThreadId | null | undefined;
  readonly projectId?: string | undefined;
};

export function attachedThreadKey(thread: AttachedThreadLink) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

export type AttachedThreadRollupStatus =
  | "approval"
  | "input"
  | "failed"
  | "working"
  | "unread"
  | null;

const ATTACHED_ROLLUP_PRIORITY: Record<Exclude<AttachedThreadRollupStatus, null>, number> = {
  approval: 5,
  input: 4,
  failed: 3,
  working: 2,
  unread: 1,
};

export interface AttachedThreadTreeNode<TThread> {
  readonly thread: TThread;
  readonly key: string;
  /** Visual nesting depth clamped to 0..3 (+0px / +20px / +40px / +60px). */
  readonly depth: 0 | 1 | 2 | 3;
  readonly parentKey: string | null;
  readonly directChildCount: number;
  readonly totalDescendantCount: number;
  readonly isCollapsed: boolean;
  readonly hiddenDescendantCount: number;
  readonly rollupState: AttachedThreadRollupStatus;
}

type AttachedTreeThreadInput = AttachedThreadLink &
  Partial<Omit<EnvironmentThreadShell, "attachedParentThreadId" | "projectId">>;

export function resolveAttachedThreadSingleStatus(
  thread: AttachedTreeThreadInput,
  lastVisitedAt?: string | undefined,
): AttachedThreadRollupStatus {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest === "user_input" ||
    (thread.pendingGuestMessageCount ?? 0) > 0
  ) {
    return "input";
  }
  const withVisited = {
    hasActionableProposedPlan: thread.hasActionableProposedPlan ?? false,
    hasPendingApprovals: thread.hasPendingApprovals ?? false,
    hasPendingUserInput: thread.hasPendingUserInput ?? false,
    interactionMode: thread.interactionMode ?? "default",
    latestRun: thread.latestRun ?? null,
    runtime: thread.runtime ?? null,
    lastVisitedAt: lastVisitedAt ?? thread.lastVisitedAt ?? undefined,
    source: thread.source,
    pendingBackgroundTasks: thread.pendingBackgroundTasks,
  };
  if (hasUnseenRunFailure(withVisited)) {
    return "failed";
  }
  if (
    thread.remoteWorking ||
    (thread.runtime?.status === "running" && thread.blockedOnThreadWait !== true) ||
    thread.runtime?.status === "waiting" ||
    thread.runtime?.status === "preparing" ||
    thread.runtime?.status === "starting" ||
    thread.runtime?.status === "queued" ||
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
  ) {
    return "working";
  }
  if (hasUnseenCompletion(withVisited)) {
    return "unread";
  }
  return null;
}

function higherAttachedRollup(
  current: AttachedThreadRollupStatus,
  candidate: AttachedThreadRollupStatus,
): AttachedThreadRollupStatus {
  if (candidate === null) return current;
  if (current === null) return candidate;
  return ATTACHED_ROLLUP_PRIORITY[candidate] > ATTACHED_ROLLUP_PRIORITY[current]
    ? candidate
    : current;
}

export function isParentCollapsed(
  collapsed: ReadonlySet<string> | Readonly<Record<string, boolean>> | undefined,
  key: string,
): boolean {
  if (!collapsed) return false;
  if (collapsed instanceof Set) return collapsed.has(key);
  return (collapsed as Readonly<Record<string, boolean>>)[key] === true;
}

interface IndexOptions<T> {
  readonly collapsedParentKeys?:
    | ReadonlySet<string>
    | Readonly<Record<string, boolean>>
    | undefined;
  readonly getLastVisitedAt?: ((thread: T, threadKey: string) => string | undefined) | undefined;
  readonly attachedDraftCountByParentKey?: ReadonlyMap<string, number> | undefined;
}

export interface AttachedThreadIndex<T> {
  readonly byKey: ReadonlyMap<string, T>;
  readonly parentByKey: ReadonlyMap<string, string | null>;
  readonly childrenByKey: ReadonlyMap<string, readonly string[]>;
  readonly depthByKey: ReadonlyMap<string, number>;
  readonly statsByKey: ReadonlyMap<string, AttachedThreadTreeNode<T>>;
  readonly hiddenByAncestor: ReadonlySet<string>;
  readonly order: readonly string[];
}

export function buildAttachedThreadIndex<T extends AttachedThreadLink>(
  threads: readonly T[],
  options: IndexOptions<T> = {},
): AttachedThreadIndex<T> {
  const byKey = new Map<string, T>();
  const parentByKey = new Map<string, string | null>();
  for (const thread of threads) {
    const key = attachedThreadKey(thread);
    if (byKey.has(key)) continue;
    byKey.set(key, thread);
    const parent = thread.attachedParentThreadId;
    parentByKey.set(
      key,
      parent && parent !== thread.id
        ? scopedThreadKey(scopeThreadRef(thread.environmentId, parent))
        : null,
    );
  }
  // Each link is followed once, even for a long corrupt chain. Break only the cycle itself.
  const done = new Set<string>();
  for (const start of byKey.keys()) {
    if (done.has(start)) continue;
    const path = new Set<string>();
    let key: string | null = start;
    while (key !== null && !done.has(key)) {
      if (path.has(key)) {
        parentByKey.set(key, null);
        break;
      }
      path.add(key);
      const parent: string | null = parentByKey.get(key) ?? null;
      const target = parent === null ? undefined : byKey.get(parent);
      if (!target || target.projectId !== byKey.get(key)?.projectId) {
        parentByKey.set(key, null);
        break;
      }
      key = parent;
    }
    for (const visited of path) done.add(visited);
  }
  const childrenByKey = new Map<string, string[]>();
  const stack: string[] = [];
  for (const [key, parent] of parentByKey) {
    if (parent === null) stack.push(key);
    else {
      const children = childrenByKey.get(parent);
      if (children) children.push(key);
      else childrenByKey.set(parent, [key]);
    }
  }
  const depthByKey = new Map<string, number>();
  const hiddenByAncestor = new Set<string>();
  const order: string[] = [];
  stack.reverse();
  while (stack.length) {
    const key = stack.pop()!;
    const parent = parentByKey.get(key) ?? null;
    depthByKey.set(key, parent === null ? 0 : depthByKey.get(parent)! + 1);
    if (
      parent !== null &&
      (hiddenByAncestor.has(parent) || isParentCollapsed(options.collapsedParentKeys, parent))
    ) {
      hiddenByAncestor.add(key);
    }
    order.push(key);
    const children = childrenByKey.get(key);
    if (children) {
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!);
    }
  }
  const statsByKey = new Map<string, AttachedThreadTreeNode<T>>();
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const key = order[i]!;
    const children = childrenByKey.get(key) ?? [];
    const drafts = options.attachedDraftCountByParentKey?.get(key) ?? 0;
    const directChildCount = children.length + drafts;
    let totalDescendantCount = drafts;
    let rollupState: AttachedThreadRollupStatus = null;
    for (const child of children) {
      const row = statsByKey.get(child)!;
      totalDescendantCount += 1 + row.totalDescendantCount;
      const own = resolveAttachedThreadSingleStatus(
        row.thread,
        options.getLastVisitedAt?.(row.thread, child),
      );
      rollupState = higherAttachedRollup(rollupState, higherAttachedRollup(own, row.rollupState));
    }
    const isCollapsed = directChildCount > 0 && isParentCollapsed(options.collapsedParentKeys, key);
    statsByKey.set(key, {
      thread: byKey.get(key)!,
      key,
      parentKey: parentByKey.get(key) ?? null,
      depth: Math.min(depthByKey.get(key)!, MAX_ATTACHED_PARENT_DEPTH) as 0 | 1 | 2 | 3,
      directChildCount,
      totalDescendantCount,
      isCollapsed,
      hiddenDescendantCount: isCollapsed ? totalDescendantCount : 0,
      rollupState,
    });
  }
  return { byKey, parentByKey, childrenByKey, depthByKey, statsByKey, hiddenByAncestor, order };
}

export function attachedDescendants(
  index: Pick<AttachedThreadIndex<unknown>, "childrenByKey">,
  parent: string,
) {
  const result = [...(index.childrenByKey.get(parent) ?? [])];
  for (let i = 0; i < result.length; i += 1) {
    const children = index.childrenByKey.get(result[i]!);
    if (children) for (const child of children) result.push(child);
  }
  return result;
}

export function buildAttachedThreadTree<T extends AttachedThreadLink>(
  input: IndexOptions<T> & { readonly threads: readonly T[] },
) {
  const index = buildAttachedThreadIndex(input.threads, input);
  return index.order
    .filter((key) => !index.hiddenByAncestor.has(key))
    .map((key) => index.statsByKey.get(key)!);
}

export function buildAttachedThreadDepthByKey(threads: readonly AttachedThreadLink[]) {
  return buildAttachedThreadIndex(threads).depthByKey;
}

export function getAttachedThreadDepth(
  threads: readonly AttachedThreadLink[],
  threadId: ThreadId,
  environmentId?: EnvironmentId,
) {
  const id = environmentId ?? threads.find((thread) => thread.id === threadId)?.environmentId;
  return id === undefined
    ? 0
    : (buildAttachedThreadDepthByKey(threads).get(scopedThreadKey(scopeThreadRef(id, threadId))) ??
        0);
}

export function collectAttachedDescendantKeys(
  threads: readonly AttachedThreadLink[],
  parent: string,
) {
  return attachedDescendants(buildAttachedThreadIndex(threads), parent);
}

export type AttachedChildStatus = "waiting" | "running" | "error" | "unread" | "idle";

/** Classifies an attached child session's live status for compact status dots & rollups. */
export function resolveAttachedChildStatus(
  thread: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "runtime" | "latestRun" | "lastVisitedAt"
  >,
): AttachedChildStatus {
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.runtime?.status === "waiting"
  ) {
    return "waiting";
  }
  if (threadRuntimeIsActive(thread.runtime)) {
    return "running";
  }
  if (thread.runtime?.lastError) {
    return "error";
  }
  const completedAt = thread.latestRun?.completedAt ?? null;
  if (
    completedAt !== null &&
    (thread.lastVisitedAt == null || completedAt > thread.lastVisitedAt)
  ) {
    return "unread";
  }
  return "idle";
}

const CHILD_STATUS_PRIORITY: Record<AttachedChildStatus, number> = {
  waiting: 4,
  error: 3,
  running: 2,
  unread: 1,
  idle: 0,
};

/** Selects non-deleted attached child sessions under `parentThreadId`, ordered by attention & recency. */
export function selectAttachedChildThreads<
  T extends Pick<
    EnvironmentThreadShell,
    | "id"
    | "environmentId"
    | "attachedParentThreadId"
    | "deletedAt"
    | "archivedAt"
    | "updatedAt"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "runtime"
    | "latestRun"
    | "lastVisitedAt"
  >,
>(input: {
  readonly threads: ReadonlyArray<T>;
  readonly environmentId: EnvironmentId;
  readonly parentThreadId: ThreadId;
}): ReadonlyArray<T> {
  const children = input.threads.filter(
    (thread) =>
      thread.environmentId === input.environmentId &&
      thread.deletedAt === null &&
      thread.id !== input.parentThreadId &&
      thread.attachedParentThreadId === input.parentThreadId,
  );
  return [...children].sort((left, right) => {
    // Non-archived before archived.
    const leftArchived = left.archivedAt !== null ? 1 : 0;
    const rightArchived = right.archivedAt !== null ? 1 : 0;
    if (leftArchived !== rightArchived) return leftArchived - rightArchived;
    // Higher attention status before idle.
    const statusDiff =
      CHILD_STATUS_PRIORITY[resolveAttachedChildStatus(right)] -
      CHILD_STATUS_PRIORITY[resolveAttachedChildStatus(left)];
    if (statusDiff !== 0) return statusDiff;
    return right.updatedAt.localeCompare(left.updatedAt);
  });
}

export function rollupAttachedChildrenStatus(
  children: ReadonlyArray<
    Pick<
      EnvironmentThreadShell,
      "hasPendingApprovals" | "hasPendingUserInput" | "runtime" | "latestRun" | "lastVisitedAt"
    >
  >,
): AttachedChildStatus {
  let highest: AttachedChildStatus = "idle";
  for (const child of children) {
    const status = resolveAttachedChildStatus(child);
    if (CHILD_STATUS_PRIORITY[status] > CHILD_STATUS_PRIORITY[highest]) {
      highest = status;
    }
  }
  return highest;
}

export function directAttachedChildren<T>(index: AttachedThreadIndex<T>, parent: ScopedThreadRef) {
  const result: T[] = [];
  for (const key of index.childrenByKey.get(scopedThreadKey(parent)) ?? []) {
    const child = index.byKey.get(key);
    if (child) result.push(child);
  }
  return result;
}

export function selectAttachedAttention(
  index: AttachedThreadIndex<EnvironmentThreadShell>,
  parent: ScopedThreadRef,
) {
  const items = directAttachedChildren(index, parent).flatMap((thread) => {
    const request = thread.source.pendingRuntimeRequest;
    if (
      !request ||
      request.kind === "auth_refresh" ||
      thread.archivedAt ||
      thread.deletedAt ||
      !isListedThreadLineage(thread.lineage) ||
      thread.attachedParentThreadId !== parent.threadId ||
      thread.environmentId !== parent.environmentId
    )
      return [];
    return [
      {
        threadId: thread.id,
        title: thread.title,
        requestId: request.id,
        approval: request.kind !== "user_input",
        since: DateTime.toEpochMillis(request.createdAt),
      },
    ];
  });
  return items.sort(
    (left, right) =>
      Number(right.approval) - Number(left.approval) ||
      left.since - right.since ||
      left.threadId.localeCompare(right.threadId),
  );
}
