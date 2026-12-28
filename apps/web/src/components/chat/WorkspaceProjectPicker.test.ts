import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import {
  buildAttachedThreadIndex,
  selectAttachedAttention,
} from "@t3tools/client-runtime/state/attached-threads";
import { makeThreadFixture } from "~/test-fixtures";
import { describe, expect, it } from "vite-plus/test";

import {
  readDraftAttachedParentThreadId,
  resolveAttachedChildStatus,
  resolveAttachedParentThreadId,
  rollupAttachedChildrenStatus,
  selectAttachedChildThreads,
} from "./AttachedParentBanner";
import {
  WORKSPACE_PROJECT_SEARCH_THRESHOLD,
  filterWorkspacePickerProjects,
  formatCompactWorkspacePath,
  planWorkspaceSelection,
  resolveEmptyDraftProjectSwitchOptions,
  resolveWorkspaceSwitchAvailability,
  shouldShowWorkspaceProjectSearch,
} from "./WorkspaceProjectPicker";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  detachEmptyAttachedDraftOnProjectSwitch,
  moveDraftToProject,
} from "~/lib/moveDraftToProject";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
  options?: {
    environmentId?: EnvironmentId;
    archivedAt?: string | null;
    isScratch?: true;
  },
): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId: options?.environmentId ?? ENV_LOCAL,
    title,
    workspaceRoot,
    archivedAt: options?.archivedAt ?? null,
    ...(options?.isScratch ? { isScratch: true as const } : {}),
  } as unknown as EnvironmentProject;
}

function makeThreadShell(
  id: string,
  overrides?: Partial<
    Pick<
      EnvironmentThreadShell,
      | "environmentId"
      | "title"
      | "attachedParentThreadId"
      | "deletedAt"
      | "archivedAt"
      | "updatedAt"
      | "hasPendingApprovals"
      | "hasPendingUserInput"
      | "runtime"
      | "latestRun"
      | "lastVisitedAt"
      | "lineage"
      | "handoff"
    >
  >,
): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId: overrides?.environmentId ?? ENV_LOCAL,
    title: overrides?.title ?? `Session ${id}`,
    attachedParentThreadId: overrides?.attachedParentThreadId ?? null,
    deletedAt: overrides?.deletedAt ?? null,
    archivedAt: overrides?.archivedAt ?? null,
    updatedAt: overrides?.updatedAt ?? "2026-01-01T00:00:00.000Z",
    hasPendingApprovals: overrides?.hasPendingApprovals ?? false,
    hasPendingUserInput: overrides?.hasPendingUserInput ?? false,
    runtime: overrides?.runtime ?? null,
    latestRun: overrides?.latestRun ?? null,
    lastVisitedAt: overrides?.lastVisitedAt ?? null,
    lineage: overrides?.lineage ?? {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
      sideChat: false,
    },
    handoff: overrides?.handoff ?? null,
  } as unknown as EnvironmentThreadShell;
}

describe("WorkspaceProjectPicker search & formatting helpers", () => {
  it("shows search input only when project count exceeds threshold (6)", () => {
    expect(WORKSPACE_PROJECT_SEARCH_THRESHOLD).toBe(6);
    expect(shouldShowWorkspaceProjectSearch(0)).toBe(false);
    expect(shouldShowWorkspaceProjectSearch(6)).toBe(false);
    expect(shouldShowWorkspaceProjectSearch(7)).toBe(true);
  });

  it("formats compact workspace paths with middle ellipsis for long POSIX and Windows paths", () => {
    expect(formatCompactWorkspacePath("/workspace/app", 34)).toBe("/workspace/app");
    const longPosix = "/Users/developer/repositories/company/frontend-monorepo";
    const formattedPosix = formatCompactWorkspacePath(longPosix, 34);
    expect(formattedPosix.length).toBeLessThanOrEqual(34);
    expect(formattedPosix).toContain("…");
    expect(formattedPosix).toContain("frontend-monorepo");

    const longWin = "D:\\workspace\\clients\\enterprise\\web-platform";
    const formattedWin = formatCompactWorkspacePath(longWin, 34);
    expect(formattedWin.length).toBeLessThanOrEqual(34);
    expect(formattedWin).toContain("…");
    expect(formattedWin).toContain("web-platform");
  });

  it("filters unarchived non-scratch projects, matches title/path, scopes server threads, and puts active first", () => {
    const active = makeProject("p-active", "Zeta Service", "/repo/zeta");
    const alpha = makeProject("p-alpha", "Alpha Web", "/repo/alpha-web");
    const remote = makeProject("p-remote", "Beta Remote", "/srv/beta", {
      environmentId: ENV_REMOTE,
    });
    const archived = makeProject("p-archived", "Old App", "/repo/old", {
      archivedAt: "2026-01-01T00:00:00.000Z",
    });
    const scratch = makeProject("p-scratch", "Scratch", "/tmp/scratch", { isScratch: true });
    const projects = [alpha, remote, archived, scratch, active];

    // Draft sees both local and remote non-archived non-scratch projects, active first.
    const draftAll = filterWorkspacePickerProjects({
      projects,
      query: "",
      isServerThread: false,
      environmentId: ENV_LOCAL,
      activeProjectId: active.id,
    });
    expect(draftAll.map((p) => p.id)).toEqual([active.id, alpha.id, remote.id]);

    // Server thread only sees projects in its own environment.
    const serverAll = filterWorkspacePickerProjects({
      projects,
      query: "",
      isServerThread: true,
      environmentId: ENV_LOCAL,
      activeProjectId: active.id,
    });
    expect(serverAll.map((p) => p.id)).toEqual([active.id, alpha.id]);

    // Search matches by workspace path as well as title.
    const byPath = filterWorkspacePickerProjects({
      projects,
      query: "alpha-web",
      isServerThread: true,
      environmentId: ENV_LOCAL,
      activeProjectId: active.id,
    });
    expect(byPath.map((p) => p.id)).toEqual([alpha.id]);
  });
});

describe("resolveWorkspaceSwitchAvailability", () => {
  const idleThread = makeThreadShell("t-1");
  const runningThread = makeThreadShell("t-run", {
    runtime: {
      status: "running",
      activeRunId: RunId.make("run-1"),
      providerInstanceId: ProviderInstanceId.make("claude"),
      providerName: null,
      lastError: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  });
  const subagentThread = makeThreadShell("t-sub", {
    lineage: {
      rootThreadId: ThreadId.make("t-parent"),
      parentThreadId: ThreadId.make("t-parent"),
      relationshipToParent: "subagent",
      sideChat: false,
    },
  });
  const sideChatThread = makeThreadShell("t-side", {
    lineage: {
      rootThreadId: ThreadId.make("t-parent"),
      parentThreadId: ThreadId.make("t-parent"),
      relationshipToParent: null,
      sideChat: true,
    },
  });
  const archivedThread = makeThreadShell("t-arch", {
    archivedAt: "2026-01-01T00:00:00.000Z",
  });
  const departingThread = makeThreadShell("t-handoff", {
    handoff: {
      state: "departing",
      environmentId: ENV_REMOTE,
      threadId: ThreadId.make("t-remote"),
    } as unknown as EnvironmentThreadShell["handoff"],
  });

  it("allows switching for idle operable drafts and server threads", () => {
    expect(
      resolveWorkspaceSwitchAvailability({
        isServerThread: false,
        canOperateThread: true,
        canMoveWorkspaceCapability: false,
        isWorking: false,
        thread: null,
      }),
    ).toEqual({ canSwitch: true, reason: null });

    expect(
      resolveWorkspaceSwitchAvailability({
        isServerThread: true,
        canOperateThread: true,
        canMoveWorkspaceCapability: true,
        isWorking: false,
        thread: idleThread,
      }),
    ).toEqual({ canSwitch: true, reason: null });
  });

  it("blocks switching safely when busy, subagent, side-chat, archived, handoff, read-only, or unsupported", () => {
    expect(
      resolveWorkspaceSwitchAvailability({
        isServerThread: true,
        canOperateThread: true,
        canMoveWorkspaceCapability: true,
        isWorking: true,
        thread: idleThread,
      }),
    ).toEqual({ canSwitch: false, reason: "busy" });

    expect(
      resolveWorkspaceSwitchAvailability({
        isServerThread: true,
        canOperateThread: true,
        canMoveWorkspaceCapability: true,
        isWorking: false,
        thread: runningThread,
      }),
    ).toEqual({ canSwitch: false, reason: "busy" });

    expect(
      resolveWorkspaceSwitchAvailability({
        isServerThread: true,
        canOperateThread: true,
        canMoveWorkspaceCapability: true,
        isWorking: false,
        thread: subagentThread,
      }),
    ).toEqual({ canSwitch: false, reason: "subagent" });

    expect(
      resolveWorkspaceSwitchAvailability({
        isServerThread: true,
        canOperateThread: true,
        canMoveWorkspaceCapability: true,
        isWorking: false,
        thread: sideChatThread,
      }),
    ).toEqual({ canSwitch: false, reason: "side-chat" });

    expect(
      resolveWorkspaceSwitchAvailability({
        isServerThread: true,
        canOperateThread: true,
        canMoveWorkspaceCapability: true,
        isWorking: false,
        thread: archivedThread,
      }),
    ).toEqual({ canSwitch: false, reason: "archived" });

    expect(
      resolveWorkspaceSwitchAvailability({
        isServerThread: true,
        canOperateThread: true,
        canMoveWorkspaceCapability: true,
        isWorking: false,
        thread: departingThread,
      }),
    ).toEqual({ canSwitch: false, reason: "handoff" });

    expect(
      resolveWorkspaceSwitchAvailability({
        isServerThread: true,
        canOperateThread: false,
        canMoveWorkspaceCapability: true,
        isWorking: false,
        thread: idleThread,
      }),
    ).toEqual({ canSwitch: false, reason: "read-only" });

    expect(
      resolveWorkspaceSwitchAvailability({
        isServerThread: true,
        canOperateThread: true,
        canMoveWorkspaceCapability: false,
        isWorking: false,
        thread: idleThread,
      }),
    ).toEqual({ canSwitch: false, reason: "unsupported" });
  });
});

describe("planWorkspaceSelection", () => {
  const projectA = makeProject("p-a", "App A", "/repo/a");
  const projectB = makeProject("p-b", "App B", "/repo/b");
  const unlocked = { canSwitch: true, reason: null } as const;
  const lockedBusy = { canSwitch: false, reason: "busy" } as const;

  it("plans draft branches for project, scratch, native folder picker, and palette fallback", () => {
    expect(
      planWorkspaceSelection({
        availability: unlocked,
        isServerThread: false,
        isScratchActive: false,
        activeProjectId: projectA.id,
        activeEnvironmentId: ENV_LOCAL,
        activeWorktreePath: null,
        canUseNativeFolderDialog: true,
        intent: { type: "project", project: projectB },
      }),
    ).toEqual({ kind: "draft-select-project", project: projectB });

    expect(
      planWorkspaceSelection({
        availability: unlocked,
        isServerThread: false,
        isScratchActive: false,
        activeProjectId: projectA.id,
        activeEnvironmentId: ENV_LOCAL,
        activeWorktreePath: null,
        canUseNativeFolderDialog: true,
        intent: { type: "scratch" },
      }),
    ).toEqual({ kind: "draft-select-scratch" });

    expect(
      planWorkspaceSelection({
        availability: unlocked,
        isServerThread: false,
        isScratchActive: false,
        activeProjectId: projectA.id,
        activeEnvironmentId: ENV_LOCAL,
        activeWorktreePath: null,
        canUseNativeFolderDialog: true,
        intent: { type: "choose-folder" },
      }),
    ).toEqual({ kind: "draft-pick-folder-native" });

    expect(
      planWorkspaceSelection({
        availability: unlocked,
        isServerThread: false,
        isScratchActive: false,
        activeProjectId: projectA.id,
        activeEnvironmentId: ENV_LOCAL,
        activeWorktreePath: null,
        canUseNativeFolderDialog: false,
        intent: { type: "choose-folder" },
      }),
    ).toEqual({ kind: "draft-open-add-project-palette" });
  });

  it("plans server thread branches including worktree reset, save-as-project, and busy lock", () => {
    // Selecting same project with no worktree is noop.
    expect(
      planWorkspaceSelection({
        availability: unlocked,
        isServerThread: true,
        isScratchActive: false,
        activeProjectId: projectA.id,
        activeEnvironmentId: ENV_LOCAL,
        activeWorktreePath: null,
        canUseNativeFolderDialog: true,
        intent: { type: "project", project: projectA },
      }),
    ).toEqual({ kind: "noop" });

    // Selecting same project while inside a worktree moves back to the project checkout.
    expect(
      planWorkspaceSelection({
        availability: unlocked,
        isServerThread: true,
        isScratchActive: false,
        activeProjectId: projectA.id,
        activeEnvironmentId: ENV_LOCAL,
        activeWorktreePath: "/repo/a/.t3/worktrees/feat",
        canUseNativeFolderDialog: true,
        intent: { type: "project", project: projectA },
      }),
    ).toEqual({ kind: "thread-move-project", projectId: projectA.id });

    // Moving to scratch and saving scratch as project.
    expect(
      planWorkspaceSelection({
        availability: unlocked,
        isServerThread: true,
        isScratchActive: false,
        activeProjectId: projectA.id,
        activeEnvironmentId: ENV_LOCAL,
        activeWorktreePath: null,
        canUseNativeFolderDialog: true,
        intent: { type: "scratch" },
      }),
    ).toEqual({ kind: "thread-move-scratch" });

    expect(
      planWorkspaceSelection({
        availability: unlocked,
        isServerThread: true,
        isScratchActive: true,
        activeProjectId: projectA.id,
        activeEnvironmentId: ENV_LOCAL,
        activeWorktreePath: null,
        canUseNativeFolderDialog: true,
        intent: { type: "save-as-project" },
      }),
    ).toEqual({ kind: "thread-save-as-project" });

    // Native picker vs palette fallback on server thread.
    expect(
      planWorkspaceSelection({
        availability: unlocked,
        isServerThread: true,
        isScratchActive: false,
        activeProjectId: projectA.id,
        activeEnvironmentId: ENV_LOCAL,
        activeWorktreePath: null,
        canUseNativeFolderDialog: true,
        intent: { type: "choose-folder" },
      }),
    ).toEqual({ kind: "thread-pick-folder-native" });

    expect(
      planWorkspaceSelection({
        availability: unlocked,
        isServerThread: true,
        isScratchActive: false,
        activeProjectId: projectA.id,
        activeEnvironmentId: ENV_LOCAL,
        activeWorktreePath: null,
        canUseNativeFolderDialog: false,
        intent: { type: "choose-folder" },
      }),
    ).toEqual({ kind: "thread-open-folder-palette" });

    // Locked thread never mutates workspace.
    expect(
      planWorkspaceSelection({
        availability: lockedBusy,
        isServerThread: true,
        isScratchActive: false,
        activeProjectId: projectA.id,
        activeEnvironmentId: ENV_LOCAL,
        activeWorktreePath: null,
        canUseNativeFolderDialog: true,
        intent: { type: "project", project: projectB },
      }),
    ).toEqual({ kind: "locked", reason: "busy" });
  });
});

describe("AttachedParentBanner lineage & status resolution", () => {
  const parentId = ThreadId.make("t-parent");
  const childId = ThreadId.make("t-child");

  it("reads draft attachedParentThreadId safely and guards against self-reference", () => {
    expect(readDraftAttachedParentThreadId(null)).toBeNull();
    expect(readDraftAttachedParentThreadId({})).toBeNull();
    expect(readDraftAttachedParentThreadId({ attachedParentThreadId: parentId })).toBe(parentId);

    expect(
      resolveAttachedParentThreadId({
        currentThreadId: childId,
        isServerThread: true,
        serverAttachedParentThreadId: parentId,
        draftAttachedParentThreadId: null,
      }),
    ).toBe(parentId);

    expect(
      resolveAttachedParentThreadId({
        currentThreadId: childId,
        isServerThread: false,
        serverAttachedParentThreadId: null,
        draftAttachedParentThreadId: parentId,
      }),
    ).toBe(parentId);

    // Self-parenting is rejected.
    expect(
      resolveAttachedParentThreadId({
        currentThreadId: parentId,
        isServerThread: true,
        serverAttachedParentThreadId: parentId,
      }),
    ).toBeNull();
  });

  it("prioritizes the oldest direct approvals, then questions, excluding external actions and native children", () => {
    const parent = makeThreadFixture({ id: parentId, environmentId: ENV_LOCAL });
    const child = (id: string, kind: "user_input" | "command", time: number) => {
      const thread = makeThreadFixture({
        id: ThreadId.make(id),
        attachedParentThreadId: parentId,
        environmentId: ENV_LOCAL,
      });
      return {
        ...thread,
        source: {
          ...thread.source,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make(id),
            kind,
            createdAt: DateTime.makeUnsafe(time),
          },
        },
      };
    };
    const select = (children: EnvironmentThreadShell[]) =>
      selectAttachedAttention(buildAttachedThreadIndex([parent, ...children]), {
        environmentId: ENV_LOCAL,
        threadId: parentId,
      });
    const resolved = [
      { ...child("side", "command", 1), lineage: { ...parent.lineage, sideChat: true } },
      { ...child("remote", "command", 2), environmentId: ENV_REMOTE },
      { ...child("detached", "command", 3), attachedParentThreadId: null },
      { ...child("archived", "command", 4), archivedAt: "2026-02-01T12:00:00Z" },
      { ...child("deleted", "command", 5), deletedAt: "2026-02-01T12:00:00Z" },
      makeThreadFixture({
        id: ThreadId.make("external"),
        attachedParentThreadId: parentId,
        environmentId: ENV_LOCAL,
        hasPendingUserInput: true,
      }),
    ];
    expect(
      select([
        ...resolved,
        child("ask", "user_input", 1),
        child("recent", "command", 3),
        child("older", "command", 2),
      ]).map((row) => row.requestId),
    ).toEqual(["older", "recent", "ask"]);
    expect(select(resolved)).toEqual([]);
  });

  it("selects attached child sessions, orders by archived/status/recency, and rolls up attention status", () => {
    const waitingChild = makeThreadShell("c-waiting", {
      attachedParentThreadId: parentId,
      hasPendingApprovals: true,
      updatedAt: "2026-01-01T01:00:00.000Z",
    });
    const unreadChild = makeThreadShell("c-unread", {
      attachedParentThreadId: parentId,
      latestRun: {
        runId: RunId.make("r-1"),
        status: "completed",
        requestedAt: "2026-01-01T02:00:00.000Z",
        startedAt: "2026-01-01T02:00:01.000Z",
        completedAt: "2026-01-01T02:01:00.000Z",
        assistantMessageId: null,
      },
      lastVisitedAt: "2026-01-01T01:00:00.000Z",
      updatedAt: "2026-01-01T02:01:00.000Z",
    });
    const idleChild = makeThreadShell("c-idle", {
      attachedParentThreadId: parentId,
      updatedAt: "2026-01-01T03:00:00.000Z",
    });
    const archivedChild = makeThreadShell("c-archived", {
      attachedParentThreadId: parentId,
      archivedAt: "2026-01-01T04:00:00.000Z",
      updatedAt: "2026-01-01T04:00:00.000Z",
    });
    const deletedChild = makeThreadShell("c-deleted", {
      attachedParentThreadId: parentId,
      deletedAt: "2026-01-01T05:00:00.000Z",
    });
    const otherEnvChild = makeThreadShell("c-other-env", {
      environmentId: ENV_REMOTE,
      attachedParentThreadId: parentId,
    });
    const unrelatedThread = makeThreadShell("t-other");

    const selected = selectAttachedChildThreads({
      threads: [
        idleChild,
        archivedChild,
        deletedChild,
        otherEnvChild,
        unrelatedThread,
        unreadChild,
        waitingChild,
      ],
      environmentId: ENV_LOCAL,
      parentThreadId: parentId,
    });

    expect(selected.map((thread) => thread.id)).toEqual([
      waitingChild.id,
      unreadChild.id,
      idleChild.id,
      archivedChild.id,
    ]);
    expect(resolveAttachedChildStatus(waitingChild)).toBe("waiting");
    expect(resolveAttachedChildStatus(unreadChild)).toBe("unread");
    expect(resolveAttachedChildStatus(idleChild)).toBe("idle");
    expect(rollupAttachedChildrenStatus([idleChild, unreadChild])).toBe("unread");
    expect(rollupAttachedChildrenStatus([idleChild, unreadChild, waitingChild])).toBe("waiting");
  });
});

describe("P2-01: attached draft project switching detaches parent cleanly", () => {
  it("empty attached draft switch options never forward attachedParentThreadId", () => {
    const group = { id: "g-1" as never, name: "Sprint", icon: "folder" as never };
    expect(resolveEmptyDraftProjectSwitchOptions(null)).toEqual({
      attachedParentThreadId: null,
    });
    expect(resolveEmptyDraftProjectSwitchOptions({ group })).toEqual({
      group,
      attachedParentThreadId: null,
    });
  });

  it("clears attachedParentThreadId on empty attached draft when switching to another project", () => {
    const projectA = makeProject("p-a", "App A", "/repo/a");
    const projectB = makeProject("p-b", "App B", "/repo/b");
    const draftId = DraftId.make("draft-empty-attached");
    const parentId = ThreadId.make("parent-in-a");
    const store = useComposerDraftStore.getState();

    try {
      store.setLogicalProjectDraftThreadId(
        "logical-a",
        scopeProjectRef(ENV_LOCAL, projectA.id),
        draftId,
        {
          threadId: ThreadId.make("thread-empty-attached"),
          attachedParentThreadId: parentId,
        },
      );
      expect(
        useComposerDraftStore.getState().getDraftSession(draftId)?.attachedParentThreadId,
      ).toBe(parentId);

      // Same project keeps parent attached.
      expect(detachEmptyAttachedDraftOnProjectSwitch(draftId, projectA)).toBe(false);
      expect(
        useComposerDraftStore.getState().getDraftSession(draftId)?.attachedParentThreadId,
      ).toBe(parentId);

      // Switching to project B detaches parent.
      expect(detachEmptyAttachedDraftOnProjectSwitch(draftId, projectB)).toBe(true);
      expect(
        useComposerDraftStore.getState().getDraftSession(draftId)?.attachedParentThreadId,
      ).toBeUndefined();
    } finally {
      useComposerDraftStore.getState().clearDraftThread(draftId);
    }
  });

  it("moves a populated attached draft to another project, detaching parent while preserving prompt content", () => {
    const projectA = makeProject("p-a", "App A", "/repo/a");
    const projectB = makeProject("p-b", "App B", "/repo/b");
    const draftId = DraftId.make("draft-populated-attached");
    const parentId = ThreadId.make("parent-in-a");
    const store = useComposerDraftStore.getState();

    try {
      store.setLogicalProjectDraftThreadId(
        "logical-a",
        scopeProjectRef(ENV_LOCAL, projectA.id),
        draftId,
        {
          threadId: ThreadId.make("thread-populated-attached"),
          attachedParentThreadId: parentId,
        },
      );
      store.setPrompt(draftId, "Keep my draft message intact");

      expect(moveDraftToProject(draftId, projectB)).toBe(true);
      const updatedSession = useComposerDraftStore.getState().getDraftSession(draftId);
      const updatedDraft = useComposerDraftStore.getState().getComposerDraft(draftId);
      expect(updatedSession?.projectId).toBe(projectB.id);
      expect(updatedSession?.attachedParentThreadId).toBeUndefined();
      expect(updatedDraft?.prompt).toBe("Keep my draft message intact");
    } finally {
      useComposerDraftStore.getState().clearDraftThread(draftId);
    }
  });
});
