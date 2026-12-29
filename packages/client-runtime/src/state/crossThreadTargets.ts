import {
  evaluatePermissionMonotonicity,
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { foldSearchText } from "@t3tools/shared/path";
import { scopedProjectKey, scopeProjectRef, scopedThreadKey } from "../environment/scoped.ts";
import { relatedThreadKind, threadParentKeys } from "./threadRelationships.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
export {
  CROSS_THREAD_REPLY_SUMMARY_LIMIT,
  extractLatestAssistantConclusion,
  hasReplyMedia,
  resolveCrossThreadReplyBody,
  truncateCrossThreadText,
} from "./forwardedReply.ts";

type Target = Pick<
  EnvironmentThreadShell,
  | "id"
  | "environmentId"
  | "projectId"
  | "attachedParentThreadId"
  | "title"
  | "worktreePath"
  | "archivedAt"
  | "deletedAt"
  | "updatedAt"
  | "source"
  | "handoff"
  | "lineage"
  | "forkedFrom"
  | "delegatedFrom"
  | "modelSelection"
>;
type Project = Pick<EnvironmentProject, "id" | "environmentId" | "title" | "workspaceRoot">;

export function canReceiveCrossThreadMessage(thread: Target | OrchestrationV2ThreadShell) {
  return (
    !thread.deletedAt &&
    !thread.archivedAt &&
    !thread.lineage.workflowStep &&
    !isProviderNativeSubagentThread("source" in thread ? thread.source : thread) &&
    thread.handoff?.state !== "departed" &&
    thread.handoff?.state !== "departing"
  );
}

type Modes = Pick<EnvironmentThreadShell, "runtimeMode" | "interactionMode">;

export function crossThreadForwardBlock(
  source: Modes | null | undefined,
  target: Modes,
  pending?: Modes | undefined,
) {
  if (!source) return "missing-source";
  const check = evaluatePermissionMonotonicity(source, target);
  if (!check.ok) return check.reasonCode;
  if (pending) {
    const replay = evaluatePermissionMonotonicity(source, pending);
    if (!replay.ok) return replay.reasonCode;
    if (
      pending.runtimeMode !== target.runtimeMode ||
      pending.interactionMode !== target.interactionMode
    ) {
      return "target-changed";
    }
  }
  return null;
}

export function selectCrossThreadTargetGroups<T extends Target>(input: {
  readonly threads: readonly T[];
  readonly projects?: readonly Project[];
  readonly environmentId: EnvironmentId;
  readonly currentThreadId: ThreadId;
  readonly currentProjectId?: ProjectId | null | undefined;
  readonly currentAttachedParentThreadId: ThreadId | null;
  readonly query: string;
  readonly otherLimit?: number;
}) {
  const { environmentId, currentThreadId } = input;
  const current = input.threads.find(
    (thread) => thread.id === currentThreadId && thread.environmentId === environmentId,
  );
  const currentProjectId = input.currentProjectId ?? current?.projectId;
  const owner = { environmentId, threadId: currentThreadId };
  const parentKeys = current ? threadParentKeys(current) : new Set<string>();
  if (input.currentAttachedParentThreadId) {
    parentKeys.add(
      scopedThreadKey({ environmentId, threadId: input.currentAttachedParentThreadId }),
    );
  }
  const projects = new Map(
    input.projects?.map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project,
    ]),
  );
  const query = foldSearchText(input.query.trim().replaceAll("\\", "/"));
  const projectFor = (thread: T) =>
    projects.get(scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)));
  const eligible = input.threads
    .filter((thread) => {
      if (
        (thread.id === currentThreadId && thread.environmentId === environmentId) ||
        !canReceiveCrossThreadMessage(thread)
      )
        return false;
      if (!query) return true;
      const project = projectFor(thread);
      return [
        thread.title,
        project?.title,
        project?.workspaceRoot,
        thread.worktreePath,
        thread.modelSelection.model,
        thread.modelSelection.instanceId,
        thread.environmentId,
      ].some((value) => value && foldSearchText(value.replaceAll("\\", "/")).includes(query));
    })
    .sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) ||
        left.environmentId.localeCompare(right.environmentId) ||
        left.id.localeCompare(right.id),
    );
  const parents: T[] = [];
  const children: T[] = [];
  const siblings: T[] = [];
  const currentProject: T[] = [];
  const byProject = new Map<
    ProjectId,
    { readonly project: Project | undefined; readonly threads: T[] }
  >();
  const seen = new Set<string>();
  for (const thread of eligible) {
    const key = scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id });
    if (seen.has(key)) continue;
    seen.add(key);
    const relation = relatedThreadKind(owner, parentKeys, thread);
    if (relation === "parent") parents.push(thread);
    else if (relation === "child") children.push(thread);
    else if (relation === "sibling") siblings.push(thread);
    else if (thread.environmentId !== environmentId) continue;
    else if (thread.projectId === currentProjectId) currentProject.push(thread);
    else {
      const existing = byProject.get(thread.projectId);
      if (existing) existing.threads.push(thread);
      else byProject.set(thread.projectId, { project: projectFor(thread), threads: [thread] });
    }
  }
  const limit = Math.max(0, input.otherLimit ?? (query ? Infinity : 20));
  let remaining = limit - currentProject.length;
  const otherProjects = [];
  for (const [projectId, group] of byProject) {
    if (remaining <= 0) break;
    const threads = group.threads.slice(0, remaining);
    remaining -= threads.length;
    otherProjects.push({ projectId, project: group.project, threads });
  }
  return {
    parent: parents[0] ?? null,
    parents,
    children,
    siblings,
    currentProject: currentProject.slice(0, limit),
    otherProjects,
  };
}

export function targetProjectLabel(project: Project | undefined, thread: Target) {
  const path = thread.worktreePath ?? project?.workspaceRoot;
  const tail = path?.split(/[\\/]/u).filter(Boolean).slice(-2).join("/");
  return { path, label: [project?.title ?? thread.projectId, tail].filter(Boolean).join(" · ") };
}
