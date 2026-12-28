import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import {
  resolveProjectDisplayTitle,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { findProjectByPath, isScratchProject } from "@t3tools/client-runtime/state/projects";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { foldSearchText } from "@t3tools/shared/path";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  BookmarkPlusIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  FolderIcon,
  FolderPlusIcon,
  LockIcon,
  MessageSquareDashedIcon,
  PlusIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, memo, useRef, useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { type HandleNewThreadOptions, useNewThreadHandler } from "~/hooks/useHandleNewThread";
import {
  canUseNativeProjectFolderPicker,
  usePickAndAddProject,
  resolvePickedFolderPath,
} from "~/hooks/usePickAndAddProject";
import { useScratchProject } from "~/hooks/useScratchProject";
import { useClientSettings } from "~/hooks/useSettings";
import {
  detachEmptyAttachedDraftOnProjectSwitch,
  moveDraftToProject,
} from "~/lib/moveDraftToProject";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useProjects } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { parseWslUncPath } from "~/wslPaths";
import { projectEnvironment, useProjectIconFallbacks } from "~/state/projects";
import { canMoveThreadWorkspaceAtom, openThreadWorkspaceDialog } from "~/state/threadWorkspace";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";

import { ComposerContextLabel } from "../ComposerContextLabel";
import { ProjectFavicon } from "../ProjectFavicon";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ComposerControl } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";

/** Show the search bar automatically once there are more than 6 projects (Claude Desktop pattern). */
export const WORKSPACE_PROJECT_SEARCH_THRESHOLD = 6;

export type WorkspaceSwitchLockReason =
  | "busy"
  | "subagent"
  | "side-chat"
  | "handoff"
  | "archived"
  | "read-only"
  | "unsupported";

export interface WorkspaceSwitchAvailability {
  readonly canSwitch: boolean;
  readonly reason: WorkspaceSwitchLockReason | null;
}

export interface WorkspaceSwitchCheckInput {
  readonly isServerThread: boolean;
  readonly canOperateThread: boolean;
  readonly canMoveWorkspaceCapability: boolean;
  readonly isWorking: boolean;
  readonly hasSecuredKeys?: boolean;
  readonly thread:
    | Pick<EnvironmentThreadShell, "lineage" | "handoff" | "archivedAt" | "runtime">
    | null
    | undefined;
}

/**
 * Evaluates whether the active draft or server thread may safely switch projects/folders.
 * Never interrupts a running turn, subagent, side chat, archived thread, or active handoff.
 */
export function resolveWorkspaceSwitchAvailability(
  input: WorkspaceSwitchCheckInput,
): WorkspaceSwitchAvailability {
  if (!input.canOperateThread) {
    return { canSwitch: false, reason: "read-only" };
  }
  if (!input.isServerThread) {
    if (input.isWorking) {
      return { canSwitch: false, reason: "busy" };
    }
    return { canSwitch: true, reason: null };
  }
  const thread = input.thread;
  if (!thread) {
    return { canSwitch: false, reason: "unsupported" };
  }
  if (thread.archivedAt !== null) {
    return { canSwitch: false, reason: "archived" };
  }
  if (thread.lineage.relationshipToParent === "subagent") {
    return { canSwitch: false, reason: "subagent" };
  }
  if (thread.lineage.sideChat === true) {
    return { canSwitch: false, reason: "side-chat" };
  }
  if (!threadCanStartHandoff(thread.handoff)) {
    return { canSwitch: false, reason: "handoff" };
  }
  if (input.isWorking || threadRuntimeIsActive(thread.runtime)) {
    return { canSwitch: false, reason: "busy" };
  }
  if (!input.canMoveWorkspaceCapability) {
    return { canSwitch: false, reason: "unsupported" };
  }
  return { canSwitch: true, reason: null };
}

export function shouldShowWorkspaceProjectSearch(projectCount: number): boolean {
  return projectCount > WORKSPACE_PROJECT_SEARCH_THRESHOLD;
}

/** Formats a filesystem path with compact middle ellipsis for menu rows. */
export function formatCompactWorkspacePath(fullPath: string, maxLength = 34): string {
  const trimmed = fullPath.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  const sep = trimmed.includes("\\") && !trimmed.startsWith("/") ? "\\" : "/";
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  if (segments.length <= 2) {
    const keepStart = Math.max(4, Math.floor((maxLength - 1) / 2));
    const keepEnd = Math.max(4, maxLength - 1 - keepStart);
    return `${trimmed.slice(0, keepStart)}…${trimmed.slice(trimmed.length - keepEnd)}`;
  }
  const lead = trimmed.startsWith("/")
    ? `/${segments[0]}`
    : trimmed.startsWith("\\\\")
      ? `\\\\${segments[0]}`
      : (segments[0] ?? "");
  const tail = segments[segments.length - 1] ?? "";
  const parent = segments[segments.length - 2] ?? "";
  const withParent = `${lead}${sep}…${sep}${parent}${sep}${tail}`;
  if (withParent.length <= maxLength) {
    return withParent;
  }
  const compact = `${lead}${sep}…${sep}${tail}`;
  if (compact.length <= maxLength) {
    return compact;
  }
  const keepEnd = Math.max(8, maxLength - lead.length - 3);
  return `${lead}${sep}…${tail.slice(Math.max(0, tail.length - keepEnd))}`;
}

export interface WorkspacePickerProjectCandidate {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly archivedAt?: string | null | undefined;
  readonly isScratch?: true;
}

/**
 * Lists unarchived, non-scratch projects eligible for the workspace picker.
 * For server threads, restricts candidates to the thread's own environment.
 */
export function filterWorkspacePickerProjects<T extends WorkspacePickerProjectCandidate>(input: {
  readonly projects: ReadonlyArray<T>;
  readonly query: string;
  readonly isServerThread: boolean;
  readonly environmentId: EnvironmentId;
  readonly activeProjectId: ProjectId | null;
  readonly scratchWorkspaceRootFor?: (environmentId: EnvironmentId) => string | null;
}): ReadonlyArray<T> {
  const normalizedQuery = foldSearchText(input.query.trim());
  const eligible = input.projects.filter((project) => {
    if (project.archivedAt != null) return false;
    if (isScratchProject(project, input.scratchWorkspaceRootFor?.(project.environmentId) ?? null)) {
      return false;
    }
    if (input.isServerThread && project.environmentId !== input.environmentId) {
      return false;
    }
    if (normalizedQuery.length === 0) return true;
    return (
      foldSearchText(project.title).includes(normalizedQuery) ||
      foldSearchText(project.workspaceRoot).includes(normalizedQuery)
    );
  });

  // Sort active project first so the user always sees their current binding immediately.
  return [...eligible].sort((left, right) => {
    const leftActive =
      left.id === input.activeProjectId && left.environmentId === input.environmentId ? 1 : 0;
    const rightActive =
      right.id === input.activeProjectId && right.environmentId === input.environmentId ? 1 : 0;
    if (leftActive !== rightActive) return rightActive - leftActive;
    return left.title.localeCompare(right.title);
  });
}

export type WorkspaceSelectionPlan =
  | { readonly kind: "noop" }
  | { readonly kind: "locked"; readonly reason: WorkspaceSwitchLockReason }
  | { readonly kind: "draft-select-project"; readonly project: EnvironmentProject }
  | { readonly kind: "draft-select-scratch" }
  | { readonly kind: "draft-pick-folder-native" }
  | { readonly kind: "draft-open-add-project-palette" }
  | { readonly kind: "thread-move-project"; readonly projectId: ProjectId }
  | { readonly kind: "thread-move-scratch" }
  | { readonly kind: "thread-pick-folder-native" }
  | { readonly kind: "thread-open-folder-palette" }
  | { readonly kind: "thread-save-as-project" };

export function planWorkspaceSelection(input: {
  readonly availability: WorkspaceSwitchAvailability;
  readonly isServerThread: boolean;
  readonly isScratchActive: boolean;
  readonly activeProjectId: ProjectId | null;
  readonly activeEnvironmentId: EnvironmentId;
  readonly activeWorktreePath: string | null;
  readonly canUseNativeFolderDialog: boolean;
  readonly intent:
    | { readonly type: "scratch" }
    | { readonly type: "project"; readonly project: EnvironmentProject }
    | { readonly type: "choose-folder" }
    | { readonly type: "save-as-project" };
}): WorkspaceSelectionPlan {
  if (!input.availability.canSwitch) {
    return { kind: "locked", reason: input.availability.reason ?? "unsupported" };
  }
  const { intent } = input;
  if (intent.type === "save-as-project") {
    return input.isServerThread && input.isScratchActive
      ? { kind: "thread-save-as-project" }
      : { kind: "noop" };
  }
  if (intent.type === "scratch") {
    if (input.isScratchActive) return { kind: "noop" };
    return input.isServerThread
      ? { kind: "thread-move-scratch" }
      : { kind: "draft-select-scratch" };
  }
  if (intent.type === "project") {
    const alreadySameProject =
      intent.project.id === input.activeProjectId &&
      intent.project.environmentId === input.activeEnvironmentId &&
      input.activeWorktreePath === null;
    if (alreadySameProject) return { kind: "noop" };
    return input.isServerThread
      ? { kind: "thread-move-project", projectId: intent.project.id }
      : { kind: "draft-select-project", project: intent.project };
  }
  // intent.type === "choose-folder"
  if (input.isServerThread) {
    return input.canUseNativeFolderDialog
      ? { kind: "thread-pick-folder-native" }
      : { kind: "thread-open-folder-palette" };
  }
  return input.canUseNativeFolderDialog
    ? { kind: "draft-pick-folder-native" }
    : { kind: "draft-open-add-project-palette" };
}

/**
 * Builds `openProjectDraft` options when switching projects from an empty draft.
 * Intentionally omits `attachedParentThreadId` (explicitly setting `null`) so switching
 * an empty attached draft to another project detaches it from its old parent instead of
 * snapping back to the parent's project.
 */
export function resolveEmptyDraftProjectSwitchOptions(
  existingDraft: Pick<
    NonNullable<ReturnType<ReturnType<typeof useComposerDraftStore.getState>["getDraftSession"]>>,
    "group"
  > | null,
): Pick<HandleNewThreadOptions, "group" | "attachedParentThreadId"> {
  return existingDraft?.group
    ? { group: existingDraft.group, attachedParentThreadId: null }
    : { attachedParentThreadId: null };
}

export interface WorkspaceProjectPickerProps {
  readonly variant: "composer" | "header";
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isServerThread: boolean;
  readonly draftId?: DraftId | null;
  readonly activeProject: EnvironmentProject | null;
  readonly activeWorktreePath: string | null;
  readonly activeThreadShell?:
    | Pick<EnvironmentThreadShell, "lineage" | "handoff" | "archivedAt" | "runtime">
    | null
    | undefined;
  readonly currentCwd?: string | null;
  readonly isWorking?: boolean;
  readonly canOperateThread?: boolean;
  readonly onComposerFocusRequest?: (() => void) | undefined;
  readonly onNewThreadInProject?: (() => void) | undefined;
  readonly className?: string;
}

function runWithPendingAction(
  setPending: (value: string | null) => void,
  key: string,
  task: () => Promise<void>,
): Promise<void> {
  setPending(key);
  return task().finally(() => {
    setPending(null);
  });
}

export const WorkspaceProjectPicker = memo(function WorkspaceProjectPicker({
  variant,
  environmentId,
  threadId,
  isServerThread,
  draftId = null,
  activeProject,
  activeWorktreePath,
  activeThreadShell = null,
  currentCwd = null,
  isWorking = false,
  canOperateThread = true,
  onComposerFocusRequest,
  onNewThreadInProject,
  className,
}: WorkspaceProjectPickerProps) {
  const gt = useGT();
  const m = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const projects = useProjects();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const iconFallbacks = useProjectIconFallbacks(activeProject, projectGroupingSettings);
  const canMoveCapability = useAtomValue(canMoveThreadWorkspaceAtom(environmentId));
  const openProjectDraft = useNewThreadHandler();
  const pickAndAddProject = usePickAndAddProject();
  const { scratchEnvironmentId, scratchWorkspaceRootFor, openScratchProject } = useScratchProject();
  const moveThreadWorkspace = useAtomCommand(projectEnvironment.moveThreadWorkspace, {
    reportFailure: false,
  });
  const createProjectFromThread = useAtomCommand(projectEnvironment.createFromThread, {
    reportFailure: false,
  });

  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const isScratchActive =
    activeProject !== null &&
    isScratchProject(activeProject, scratchWorkspaceRootFor(activeProject.environmentId));

  const scratchTargetEnvironmentId = isServerThread
    ? scratchWorkspaceRootFor(environmentId) !== null
      ? environmentId
      : null
    : scratchEnvironmentId(environmentId);
  const supportsScratch = scratchTargetEnvironmentId !== null || isScratchActive;

  const availability = resolveWorkspaceSwitchAvailability({
    isServerThread,
    canOperateThread,
    canMoveWorkspaceCapability: canMoveCapability,
    isWorking,
    thread: activeThreadShell,
  });

  const allUnfilteredProjects = filterWorkspacePickerProjects({
    projects,
    query: "",
    isServerThread,
    environmentId,
    activeProjectId: activeProject?.id ?? null,
    scratchWorkspaceRootFor,
  });
  const filteredProjects = filterWorkspacePickerProjects({
    projects,
    query: searchQuery,
    isServerThread,
    environmentId,
    activeProjectId: activeProject?.id ?? null,
    scratchWorkspaceRootFor,
  });
  const showSearch = shouldShowWorkspaceProjectSearch(allUnfilteredProjects.length);

  const normalizedQuery = foldSearchText(searchQuery.trim());
  const showScratchOption =
    supportsScratch &&
    (normalizedQuery.length === 0 ||
      foldSearchText(`no project scratch 无项目 临时工作区 ${gt`No project`}`).includes(
        normalizedQuery,
      ));

  const activeEnvironment = environments.find((entry) => entry.environmentId === environmentId);
  const isDesktopLocalEnvironment = canUseNativeProjectFolderPicker({
    hasDesktopPickFolder:
      typeof window !== "undefined" && typeof window.desktopBridge?.pickFolder === "function",
    targetEnvironmentId: environmentId,
    primaryEnvironmentId,
    targetEnvironmentOs: activeEnvironment?.serverConfig?.environment.platform?.os,
  });

  const resolvedCwd = currentCwd ?? activeWorktreePath ?? activeProject?.workspaceRoot ?? null;
  const activeProjectTitle = activeProject
    ? isScratchActive
      ? gt`No project`
      : resolveProjectDisplayTitle(activeProject, projects, projectGroupingSettings)
    : gt`Choose folder`;

  const lockDescription = (() => {
    switch (availability.reason) {
      case "busy":
        return gt`Wait for the active turn to finish to change folder`;
      case "subagent":
        return gt`Subagent sessions share their parent thread's workspace`;
      case "side-chat":
        return gt`Side chats stay in their parent thread's folder`;
      case "handoff":
        return gt`Folder cannot be changed while this session is moving between machines`;
      case "archived":
        return gt`Unarchive this session to change its folder`;
      case "read-only":
        return gt`This connection cannot change session folders`;
      case "unsupported":
        return gt`This environment does not support changing folders after a session starts`;
      default:
        return null;
    }
  })();

  const environmentLabelById = new Map(
    environments.map((env) => [env.environmentId, env.label] as const),
  );
  const showEnvironmentChip =
    !isServerThread &&
    new Set(allUnfilteredProjects.map((project) => project.environmentId)).size > 1;

  const bindDraftToProject = async (project: EnvironmentProject) => {
    const projectRef = scopeProjectRef(project.environmentId, project.id);
    if (draftId && moveDraftToProject(draftId, project)) {
      return;
    }
    const existingDraft = draftId
      ? useComposerDraftStore.getState().getDraftSession(draftId)
      : null;
    detachEmptyAttachedDraftOnProjectSwitch(draftId, project);
    await openProjectDraft(projectRef, resolveEmptyDraftProjectSwitchOptions(existingDraft));
  };

  const executeMoveThreadWorkspace = async (
    target:
      | { readonly type: "project"; readonly projectId: ProjectId }
      | { readonly type: "scratch" }
      | { readonly type: "directory"; readonly path: string },
  ) => {
    const result = await moveThreadWorkspace({
      environmentId,
      input: { threadId, target },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not change folder`,
            description:
              errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
          }),
        );
      }
      return false;
    }
    toastManager.add({
      type: "success",
      title: gt`Workspace folder updated`,
    });
    return true;
  };

  const handleIntent = async (
    intent:
      | { readonly type: "scratch" }
      | { readonly type: "project"; readonly project: EnvironmentProject }
      | { readonly type: "choose-folder" }
      | { readonly type: "save-as-project" },
  ) => {
    if (pendingAction !== null) return;
    const plan = planWorkspaceSelection({
      availability,
      isServerThread,
      isScratchActive,
      activeProjectId: activeProject?.id ?? null,
      activeEnvironmentId: environmentId,
      activeWorktreePath,
      canUseNativeFolderDialog: isDesktopLocalEnvironment,
      intent,
    });

    if (plan.kind === "noop") {
      setOpen(false);
      return;
    }
    if (plan.kind === "locked") {
      if (lockDescription) {
        toastManager.add({
          type: "info",
          title: lockDescription,
        });
      }
      return;
    }

    switch (plan.kind) {
      case "draft-select-project": {
        setOpen(false);
        setSearchQuery("");
        await bindDraftToProject(plan.project);
        onComposerFocusRequest?.();
        return;
      }
      case "draft-select-scratch": {
        if (!scratchTargetEnvironmentId) return;
        await runWithPendingAction(setPendingAction, "scratch", async () => {
          const scratchProject = await openScratchProject(scratchTargetEnvironmentId);
          if (scratchProject) {
            setOpen(false);
            setSearchQuery("");
            await bindDraftToProject(scratchProject);
            onComposerFocusRequest?.();
          }
        });
        return;
      }
      case "draft-open-add-project-palette": {
        setOpen(false);
        setSearchQuery("");
        openCommandPalette({ open: "add-project", draftId });
        return;
      }
      case "draft-pick-folder-native": {
        await runWithPendingAction(setPendingAction, "choose-folder", async () => {
          await pickAndAddProject({
            draftId,
            environmentId,
            initialPath: resolvedCwd,
            onProjectReady: bindDraftToProject,
            onBeforeFallbackPalette: () => {
              setOpen(false);
              setSearchQuery("");
            },
            onAfterSelect: () => {
              setOpen(false);
              setSearchQuery("");
              onComposerFocusRequest?.();
            },
          });
        });
        return;
      }
      case "thread-move-project": {
        await runWithPendingAction(setPendingAction, plan.projectId, async () => {
          const ok = await executeMoveThreadWorkspace({
            type: "project",
            projectId: plan.projectId,
          });
          if (ok) {
            setOpen(false);
            setSearchQuery("");
            onComposerFocusRequest?.();
          }
        });
        return;
      }
      case "thread-move-scratch": {
        await runWithPendingAction(setPendingAction, "scratch", async () => {
          const ok = await executeMoveThreadWorkspace({ type: "scratch" });
          if (ok) {
            setOpen(false);
            setSearchQuery("");
            onComposerFocusRequest?.();
          }
        });
        return;
      }
      case "thread-open-folder-palette": {
        setOpen(false);
        setSearchQuery("");
        openThreadWorkspaceDialog(scopeThreadRef(environmentId, threadId), "directory");
        return;
      }
      case "thread-pick-folder-native": {
        const api = readLocalApi();
        if (!api) {
          setOpen(false);
          openThreadWorkspaceDialog(scopeThreadRef(environmentId, threadId), "directory");
          return;
        }
        await runWithPendingAction(setPendingAction, "choose-folder", async () => {
          const pickedPath = await api.dialogs.pickFolder(
            resolvedCwd ? { initialPath: resolvedCwd } : undefined,
          );
          if (!pickedPath) return;
          const resolved = resolvePickedFolderPath(
            pickedPath,
            environmentId,
            environments,
            parseWslUncPath(pickedPath)
              ? {
                  primaryEnvironmentId,
                  wslState: await window.desktopBridge?.getWslState(),
                  desktopLocalBootstraps: window.desktopBridge?.getLocalEnvironmentBootstraps(),
                }
              : undefined,
          );
          if (!resolved.ok || resolved.environmentId !== environmentId) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Could not change folder`,
                description:
                  !resolved.ok && resolved.reason === "unrepresentable-path"
                    ? gt`This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.`
                    : gt`Start the matching WSL backend, then choose the folder again.`,
              }),
            );
            return;
          }
          const existing = findProjectByPath(
            projects.filter(
              (project) => project.environmentId === environmentId && !project.archivedAt,
            ),
            resolved.workspaceRoot,
          );
          const ok = await executeMoveThreadWorkspace(
            existing
              ? { type: "project", projectId: existing.id }
              : { type: "directory", path: resolved.workspaceRoot },
          );
          if (ok) {
            setOpen(false);
            setSearchQuery("");
            onComposerFocusRequest?.();
          }
        });
        return;
      }
      case "thread-save-as-project": {
        await runWithPendingAction(setPendingAction, "save-as-project", async () => {
          const result = await createProjectFromThread({
            environmentId,
            input: { threadId },
          });
          if (result._tag === "Failure") {
            if (!isAtomCommandInterrupted(result)) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Could not save as project`,
                  description:
                    errorDisplayMessage(squashAtomCommandFailure(result), m) ??
                    gt`An error occurred.`,
                }),
              );
            }
            return;
          }
          toastManager.add({
            type: "success",
            title: gt`Saved session folder as project`,
          });
          setOpen(false);
          setSearchQuery("");
        });
        return;
      }
    }
  };

  const handleCopyPath = () => {
    if (!resolvedCwd) return;
    const formatted = formatFilePathForClipboard(resolvedCwd);
    void writeTextToClipboard(formatted, {
      target: "workspace path",
      unavailableMessage: msg("Clipboard API is unavailable while copying workspace path."),
      failureMessage: msg("Failed to copy workspace path to the clipboard."),
    }).then(
      () => {
        toastManager.add({ type: "success", title: gt`Folder path copied` });
      },
      (error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to copy path`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      },
    );
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filteredProjects.length > 0) {
        setHighlightedIndex((prev) => (prev + 1) % filteredProjects.length);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredProjects.length > 0) {
        setHighlightedIndex((prev) => (prev <= 0 ? filteredProjects.length - 1 : prev - 1));
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!availability.canSwitch) return;
      const target = filteredProjects[highlightedIndex >= 0 ? highlightedIndex : 0] ?? null;
      if (target) {
        void handleIntent({ type: "project", project: target });
      } else {
        void handleIntent({ type: "choose-folder" });
      }
    } else if (event.key === "Escape" && searchQuery.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      setSearchQuery("");
      setHighlightedIndex(-1);
    }
  };

  const triggerTooltip = (() => {
    const basePath =
      resolvedCwd ?? (isScratchActive ? gt`No project (temporary workspace)` : gt`Choose folder`);
    if (lockDescription) {
      return `${basePath} · ${lockDescription}`;
    }
    return basePath;
  })();

  const triggerLeadingIcon = isScratchActive ? (
    <MessageSquareDashedIcon
      aria-hidden="true"
      className={variant === "header" ? "size-3.5 shrink-0" : "size-3 shrink-0"}
    />
  ) : activeProject ? (
    <ProjectFavicon
      project={activeProject}
      fallbackProjects={iconFallbacks}
      className={variant === "header" ? "size-3.5 shrink-0" : "size-3.5 shrink-0"}
    />
  ) : (
    <FolderIcon
      aria-hidden="true"
      className={variant === "header" ? "size-3.5 shrink-0" : "size-3 shrink-0"}
    />
  );

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) {
          setSearchQuery("");
          setHighlightedIndex(-1);
        }
      }}
    >
      {variant === "composer" ? (
        <PopoverTrigger
          render={
            <ComposerControl
              size="xs"
              title={triggerTooltip}
              onMouseDown={(event) => {
                // Keep TipTap from blurring on mousedown before click fires (prevents first-click swallow).
                if (event.button === 0) event.preventDefault();
              }}
              className={cn(
                "min-w-0 max-w-[14rem] shrink justify-start",
                !availability.canSwitch && "text-muted-foreground/80",
                className,
              )}
            />
          }
          aria-label={gt`Workspace folder: ${{ name: activeProjectTitle }}`}
          data-workspace-project-picker=""
          data-composer-context-control=""
        >
          {triggerLeadingIcon}
          <ComposerContextLabel>
            <span dir={textDirection(activeProjectTitle)}>{activeProjectTitle}</span>
          </ComposerContextLabel>
          <ChevronDownIcon
            aria-hidden="true"
            data-composer-control-chevron=""
            className="size-3 shrink-0 text-muted-foreground/75 opacity-70 transition-opacity"
          />
        </PopoverTrigger>
      ) : (
        <PopoverTrigger
          render={
            <button
              type="button"
              // oxlint-disable-next-line t3code/no-native-title-tooltip -- avoids wrapping PopoverTrigger in a tooltip trigger that can swallow first clicks
              title={triggerTooltip}
              onMouseDown={(event) => {
                if (event.button === 0) event.preventDefault();
              }}
              className={cn(
                "group/header-project inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent/70 data-popup-open:text-foreground",
                className,
              )}
            />
          }
          aria-label={gt`Project or folder: ${{ name: activeProjectTitle }}`}
          data-workspace-project-picker="header"
        >
          {triggerLeadingIcon}
          <MiddleTruncate
            data-slot="workspace-breadcrumb-text"
            value={activeProjectTitle}
            showTitle={false}
            variant="cap-aligned"
          />
          <ChevronDownIcon
            aria-hidden="true"
            data-composer-control-chevron=""
            className="size-3 shrink-0 text-muted-foreground/75 opacity-0 transition-opacity group-hover/header-project:opacity-100 group-focus-visible/header-project:opacity-100 group-data-popup-open/header-project:opacity-100"
          />
        </PopoverTrigger>
      )}

      <PopoverPopup
        align="start"
        side={variant === "composer" ? "top" : "bottom"}
        sideOffset={6}
        padding="none"
        className="w-[min(21rem,calc(100vw-2rem))] overflow-hidden"
        initialFocus={showSearch ? searchInputRef : undefined}
        {...(variant === "composer" ? composerFloatingLayerProps : {})}
      >
        <div className="flex flex-col" data-workspace-project-picker-menu="">
          {showSearch ? (
            <div className="border-b border-border/60 px-2.5 py-2">
              <div className="relative flex items-center">
                <SearchIcon
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground/70"
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  role="searchbox"
                  aria-label={gt`Search projects and folders`}
                  placeholder={gt`Search projects & folders…`}
                  value={searchQuery}
                  onChange={(event) => {
                    setSearchQuery(event.target.value);
                    setHighlightedIndex(0);
                  }}
                  onKeyDown={handleSearchKeyDown}
                  className="h-7 w-full rounded-md bg-muted/40 pr-7 pl-7 text-sm text-foreground placeholder:text-muted-foreground/70 outline-none ring-1 ring-inset ring-transparent transition-colors focus:bg-background focus:ring-ring/50"
                />
                {searchQuery.length > 0 ? (
                  <button
                    type="button"
                    aria-label={gt`Clear search`}
                    onClick={() => {
                      setSearchQuery("");
                      setHighlightedIndex(-1);
                      searchInputRef.current?.focus();
                    }}
                    className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {lockDescription ? (
            <div
              role="status"
              className="flex items-start gap-2 border-b border-border/60 bg-muted/35 px-3 py-2 text-xs text-muted-foreground"
            >
              <LockIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 opacity-75" />
              <span className="leading-snug">{lockDescription}</span>
            </div>
          ) : null}

          {resolvedCwd ? (
            <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-muted/20 px-3 py-1.5">
              <SharedTooltipTrigger
                render={
                  <span
                    className="min-w-0 flex-1 overflow-clip whitespace-nowrap font-mono text-2xs text-muted-foreground [mask-image:linear-gradient(90deg,#000_calc(100%-16px),transparent)]"
                    dir="ltr"
                  />
                }
                label={resolvedCwd}
              >
                {resolvedCwd}
              </SharedTooltipTrigger>
              <SharedTooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt`Copy full path`}
                    onClick={handleCopyPath}
                    className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
                  />
                }
                label={gt`Copy full path`}
              >
                <CopyIcon className="size-3" />
              </SharedTooltipTrigger>
            </div>
          ) : null}

          <div
            role="menu"
            aria-label={gt`Workspace folders and projects`}
            className="max-h-[18.5rem] overflow-y-auto p-1"
          >
            {showScratchOption ? (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={isScratchActive}
                disabled={!availability.canSwitch || pendingAction !== null}
                onClick={() => void handleIntent({ type: "scratch" })}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors outline-none",
                  "hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-55",
                  isScratchActive && "bg-foreground/[0.06] font-medium text-foreground",
                )}
              >
                <MessageSquareDashedIcon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">
                    <T>No project (Scratch)</T>
                  </span>
                  <span className="block truncate text-2xs font-normal text-muted-foreground">
                    <T>Temporary folder outside projects</T>
                  </span>
                </span>
                {pendingAction === "scratch" ? (
                  <Spinner size="xs" className="shrink-0" />
                ) : isScratchActive ? (
                  <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground" />
                ) : null}
              </button>
            ) : null}

            {showScratchOption && filteredProjects.length > 0 ? (
              <div className="mx-2 my-1 h-px bg-border/60" role="separator" />
            ) : null}

            <div className="px-2 pt-1 pb-0.5 text-2xs font-medium text-muted-foreground/80">
              <T>Projects</T>
            </div>

            {filteredProjects.length === 0 ? (
              <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                {searchQuery.trim().length > 0 ? (
                  <T>No matching projects or folders.</T>
                ) : (
                  <T>No projects added yet.</T>
                )}
              </div>
            ) : (
              filteredProjects.map((project, index) => {
                const isSelected =
                  !isScratchActive &&
                  project.id === activeProject?.id &&
                  project.environmentId === activeProject?.environmentId &&
                  activeWorktreePath === null;
                const displayTitle = resolveProjectDisplayTitle(
                  project,
                  projects,
                  projectGroupingSettings,
                );
                const compactPath = formatCompactWorkspacePath(project.workspaceRoot);
                const envLabel = showEnvironmentChip
                  ? environmentLabelById.get(project.environmentId)
                  : null;
                const isHighlighted = highlightedIndex === index;
                return (
                  <button
                    key={`${project.environmentId}:${project.id}`}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    disabled={!availability.canSwitch || pendingAction !== null}
                    onMouseEnter={() => setHighlightedIndex(index)}
                    onClick={() => void handleIntent({ type: "project", project })}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors outline-none",
                      "hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-55",
                      isHighlighted && "bg-accent/80",
                      isSelected && "bg-foreground/[0.06]",
                    )}
                  >
                    <ProjectFavicon project={project} className="size-4 shrink-0" defer />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span
                          className={cn(
                            "min-w-0 flex-1 overflow-clip whitespace-nowrap text-sm [mask-image:linear-gradient(90deg,#000_calc(100%-12px),transparent)]",
                            isSelected ? "font-medium text-foreground" : "text-foreground/90",
                          )}
                          dir={textDirection(displayTitle)}
                        >
                          {displayTitle}
                        </span>
                        {envLabel ? (
                          <span className="shrink-0 rounded bg-muted px-1 py-px text-3xs text-muted-foreground">
                            {envLabel}
                          </span>
                        ) : null}
                      </span>
                      <span
                        className="block overflow-clip whitespace-nowrap font-mono text-2xs text-muted-foreground/80 [mask-image:linear-gradient(90deg,#000_calc(100%-16px),transparent)]"
                        dir="ltr"
                      >
                        {compactPath}
                      </span>
                    </span>
                    {pendingAction === project.id ? (
                      <Spinner size="xs" className="shrink-0" />
                    ) : isSelected ? (
                      <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground" />
                    ) : null}
                  </button>
                );
              })
            )}
          </div>

          <div className="border-t border-border/60 p-1">
            <button
              type="button"
              role="menuitem"
              disabled={!availability.canSwitch || pendingAction !== null}
              onClick={() => void handleIntent({ type: "choose-folder" })}
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-foreground/90 transition-colors outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-55"
            >
              {pendingAction === "choose-folder" ? (
                <Spinner size="xs" className="shrink-0" />
              ) : (
                <FolderPlusIcon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
              )}
              <span className="min-w-0 flex-1 truncate">
                <T>Choose folder / Add project…</T>
              </span>
            </button>

            {isServerThread && isScratchActive && availability.canSwitch ? (
              <button
                type="button"
                role="menuitem"
                disabled={pendingAction !== null}
                onClick={() => void handleIntent({ type: "save-as-project" })}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-foreground/90 transition-colors outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-55"
              >
                {pendingAction === "save-as-project" ? (
                  <Spinner size="xs" className="shrink-0" />
                ) : (
                  <BookmarkPlusIcon
                    aria-hidden="true"
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                )}
                <span className="min-w-0 flex-1 truncate">
                  <T>Save as project…</T>
                </span>
              </button>
            ) : null}

            {variant === "header" && onNewThreadInProject && activeProject ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onNewThreadInProject();
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:bg-accent"
              >
                <PlusIcon aria-hidden="true" className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  <T>
                    New session in <Var>{activeProjectTitle}</Var>
                  </T>
                </span>
              </button>
            ) : null}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
});
