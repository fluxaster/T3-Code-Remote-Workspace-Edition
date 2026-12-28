import {
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { foldSearchText } from "@t3tools/shared/path";
import { scopedProjectKey, scopeProjectRef } from "../environment/scoped.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";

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
>;
type Project = Pick<EnvironmentProject, "id" | "environmentId" | "title" | "workspaceRoot">;

export function canReceiveCrossThreadMessage(thread: Target) {
  return (
    !thread.deletedAt &&
    !thread.archivedAt &&
    !thread.lineage.workflowStep &&
    !isProviderNativeSubagentThread(thread.source) &&
    thread.handoff?.state !== "departed" &&
    thread.handoff?.state !== "departing"
  );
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
  const currentProjectId =
    input.currentProjectId ??
    input.threads.find(
      (thread) => thread.id === currentThreadId && thread.environmentId === environmentId,
    )?.projectId;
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
        thread.id === currentThreadId ||
        thread.environmentId !== environmentId ||
        !canReceiveCrossThreadMessage(thread)
      )
        return false;
      if (!query) return true;
      const project = projectFor(thread);
      return [thread.title, project?.title, project?.workspaceRoot, thread.worktreePath].some(
        (value) => value && foldSearchText(value.replaceAll("\\", "/")).includes(query),
      );
    })
    .sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
    );
  const parent =
    eligible.find((thread) => thread.id === input.currentAttachedParentThreadId) ?? null;
  const children: T[] = [];
  const currentProject: T[] = [];
  const byProject = new Map<
    ProjectId,
    { readonly project: Project | undefined; readonly threads: T[] }
  >();
  for (const thread of eligible) {
    if (thread === parent) continue;
    if (thread.attachedParentThreadId === currentThreadId) children.push(thread);
    else if (thread.projectId === currentProjectId) currentProject.push(thread);
    else {
      const existing = byProject.get(thread.projectId);
      if (existing) existing.threads.push(thread);
      else byProject.set(thread.projectId, { project: projectFor(thread), threads: [thread] });
    }
  }
  const limit = Math.max(0, input.otherLimit ?? 20);
  let remaining = limit - currentProject.length;
  const otherProjects = [];
  for (const [projectId, group] of byProject) {
    if (remaining <= 0) break;
    const threads = group.threads.slice(0, remaining);
    remaining -= threads.length;
    otherProjects.push({ projectId, project: group.project, threads });
  }
  return { parent, children, currentProject: currentProject.slice(0, limit), otherProjects };
}

export function targetProjectLabel(project: Project | undefined, thread: Target) {
  const path = thread.worktreePath ?? project?.workspaceRoot;
  const tail = path?.split(/[\\/]/u).filter(Boolean).slice(-2).join("/");
  return { path, label: [project?.title ?? thread.projectId, tail].filter(Boolean).join(" · ") };
}
