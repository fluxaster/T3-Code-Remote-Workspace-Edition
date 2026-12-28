import type { ConnectionTarget } from "@t3tools/client-runtime/connection";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  findProjectByPath,
  inferProjectTitleFromPath,
  isUnrepresentablePickedProjectPath,
} from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopEnvironmentBootstrap,
  type DesktopWslState,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import type { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useRef } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { desktopLocalBackendId } from "~/connection/desktopLocal";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import {
  detachEmptyAttachedDraftOnProjectSwitch,
  moveDraftToProject,
} from "~/lib/moveDraftToProject";
import { newProjectId } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { readProjects, waitForProject } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import {
  applyWslEnvironmentConfiguration,
  parseWslUncPath,
  resolveWslProjectSelection,
} from "~/wslPaths";

export interface NativeFolderPickerCheckInput {
  readonly hasDesktopPickFolder: boolean;
  readonly targetEnvironmentId: EnvironmentId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly targetEnvironmentOs?: string | null | undefined;
}

/**
 * Determines whether the current desktop window can directly open the OS native
 * folder chooser for `targetEnvironmentId`; pure web or remote/Linux targets fall back.
 */
export function canUseNativeProjectFolderPicker(input: NativeFolderPickerCheckInput): boolean {
  if (!input.hasDesktopPickFolder || input.targetEnvironmentId === null) {
    return false;
  }
  if (
    input.primaryEnvironmentId !== null &&
    input.targetEnvironmentId !== input.primaryEnvironmentId
  ) {
    return false;
  }
  if (input.targetEnvironmentOs === "linux") {
    return false;
  }
  return true;
}

export interface PickedFolderEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly entry: {
    readonly target: ConnectionTarget;
  };
  readonly displayUrl: string | null;
  readonly serverConfig?: {
    readonly environment: {
      readonly platform?: {
        readonly os?: string | undefined;
      };
    };
  } | null;
}

export type PickedFolderResolution =
  | {
      readonly ok: true;
      readonly environmentId: EnvironmentId;
      readonly workspaceRoot: string;
    }
  | {
      readonly ok: false;
      readonly reason: "empty" | "unmatched-wsl" | "unrepresentable-path";
    };

export interface ResolvePickedFolderOptions {
  readonly primaryEnvironmentId?: EnvironmentId | null | undefined;
  readonly wslState?: DesktopWslState | null | undefined;
  readonly desktopLocalBootstraps?: ReadonlyArray<DesktopEnvironmentBootstrap> | undefined;
  readonly fallbackPlatformOs?: string | null | undefined;
}

/**
 * Maps a folder path returned by the OS native dialog to its target environment and path,
 * reusing desktop WSL backend matching and rejecting unrepresentable POSIX whitespace paths.
 */
export function resolvePickedFolderPath(
  pickedPath: string,
  fallbackEnvironmentId: EnvironmentId,
  environments: ReadonlyArray<PickedFolderEnvironmentCandidate>,
  options?: ResolvePickedFolderOptions,
): PickedFolderResolution {
  if (pickedPath.trim().length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (parseWslUncPath(pickedPath)) {
    const bootstraps = options?.desktopLocalBootstraps ?? [];
    const primaryRunningDistro =
      bootstraps.find((bootstrap) => bootstrap.id === PRIMARY_LOCAL_ENVIRONMENT_ID)
        ?.runningDistro ?? null;
    const selection = resolveWslProjectSelection(
      pickedPath,
      applyWslEnvironmentConfiguration(
        environments.flatMap((environment) => {
          const backendId = desktopLocalBackendId(environment.entry.target);
          if (!backendId) {
            return [];
          }
          const bootstrap = bootstraps.find(
            (candidate) => candidate.httpBaseUrl === environment.displayUrl,
          );
          const runningDistro = bootstrap?.runningDistro ?? null;
          return [{ environmentId: environment.environmentId, backendId, runningDistro }];
        }),
        options?.primaryEnvironmentId ?? null,
        options?.wslState ?? null,
        primaryRunningDistro,
      ),
    );
    if (!selection) {
      return { ok: false, reason: "unmatched-wsl" };
    }
    if (isUnrepresentablePickedProjectPath(selection.linuxPath, "linux")) {
      return { ok: false, reason: "unrepresentable-path" };
    }
    return {
      ok: true,
      environmentId: selection.environmentId,
      workspaceRoot: selection.linuxPath,
    };
  }
  const targetPlatformOs =
    environments.find((environment) => environment.environmentId === fallbackEnvironmentId)
      ?.serverConfig?.environment.platform?.os ??
    options?.fallbackPlatformOs ??
    "";
  if (isUnrepresentablePickedProjectPath(pickedPath, targetPlatformOs)) {
    return { ok: false, reason: "unrepresentable-path" };
  }
  return {
    ok: true,
    environmentId: fallbackEnvironmentId,
    workspaceRoot: pickedPath,
  };
}

export interface PickAndAddProjectOptions {
  readonly draftId?: DraftId | null | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly initialPath?: string | null | undefined;
  /** Optional custom handler once the picked/created project is ready. */
  readonly onProjectReady?: ((project: EnvironmentProject) => Promise<void> | void) | undefined;
  /** Runs after a project is selected or created (never on cancel or error). */
  readonly onAfterSelect?: (() => void) | undefined;
  /** Runs before falling back to the Add Project command palette. */
  readonly onBeforeFallbackPalette?: (() => void) | undefined;
}

export interface ExecutePickAndAddProjectDeps {
  readonly inFlightRef: { current: boolean };
  readonly targetEnvironmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environments: ReadonlyArray<PickedFolderEnvironmentCandidate>;
  readonly pickFolder: () => Promise<string | null>;
  readonly readWslState: () => Promise<DesktopWslState | null>;
  readonly readLocalBootstraps: () => ReadonlyArray<DesktopEnvironmentBootstrap>;
  readonly findExistingProject: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => EnvironmentProject | undefined;
  readonly unarchiveProject: (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) => Promise<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly createProject: (
    environmentId: EnvironmentId,
    input: {
      readonly projectId: ProjectId;
      readonly title: string;
      readonly workspaceRoot: string;
    },
  ) => Promise<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly waitForCreatedProject: (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) => Promise<EnvironmentProject | null>;
  readonly bindOrOpenProject: (project: EnvironmentProject) => Promise<void>;
  readonly makeProjectId?: () => ProjectId;
  readonly onUnmatchedWsl?: () => void;
  readonly onUnrepresentablePath?: () => void;
  readonly onPickError?: (error: unknown) => void;
  readonly onUnarchiveFailure?: (failure: AsyncResult.Failure<unknown, unknown>) => void;
  readonly onCreateFailure?: (failure: AsyncResult.Failure<unknown, unknown>) => void;
  readonly onWaitError?: (error: unknown) => void;
  readonly onBindError?: (error: unknown) => void;
}

/**
 * Coordinates one in-flight native folder pick, WSL resolution, reuse/unarchive or creation,
 * and binding with strict interrupt cancellation and error isolation.
 */
export function executePickAndAddProject(
  deps: ExecutePickAndAddProjectDeps,
): Promise<EnvironmentProject | null> {
  if (deps.inFlightRef.current) {
    return Promise.resolve(null);
  }
  deps.inFlightRef.current = true;

  const run = async (): Promise<EnvironmentProject | null> => {
    const pickedPath = await deps.pickFolder().catch((error: unknown) => {
      deps.onPickError?.(error);
      return null;
    });
    if (!pickedPath) return null;

    let wslState: DesktopWslState | null = null;
    let desktopLocalBootstraps: ReadonlyArray<DesktopEnvironmentBootstrap> = [];
    if (parseWslUncPath(pickedPath)) {
      wslState = await deps.readWslState().catch(() => null);
      try {
        desktopLocalBootstraps = deps.readLocalBootstraps();
      } catch {
        desktopLocalBootstraps = [];
      }
    }

    const resolved = resolvePickedFolderPath(
      pickedPath,
      deps.targetEnvironmentId,
      deps.environments,
      {
        primaryEnvironmentId: deps.primaryEnvironmentId,
        wslState,
        desktopLocalBootstraps,
      },
    );
    if (!resolved.ok) {
      if (resolved.reason === "unmatched-wsl") {
        deps.onUnmatchedWsl?.();
      } else if (resolved.reason === "unrepresentable-path") {
        deps.onUnrepresentablePath?.();
      }
      return null;
    }

    const { environmentId, workspaceRoot } = resolved;
    const existing = deps.findExistingProject(environmentId, workspaceRoot);
    if (existing) {
      if (existing.archivedAt != null) {
        const unarchived = await deps.unarchiveProject(environmentId, existing.id);
        if (unarchived._tag === "Failure") {
          if (!isAtomCommandInterrupted(unarchived)) {
            deps.onUnarchiveFailure?.(unarchived);
          }
          return null;
        }
      }
      const bound = await deps
        .bindOrOpenProject(existing)
        .then(() => true)
        .catch((error: unknown) => {
          deps.onBindError?.(error);
          return false;
        });
      return bound ? existing : null;
    }

    const projectId = (deps.makeProjectId ?? newProjectId)();
    const title = inferProjectTitleFromPath(workspaceRoot);
    const created = await deps.createProject(environmentId, {
      projectId,
      title,
      workspaceRoot,
    });
    if (created._tag === "Failure") {
      if (!isAtomCommandInterrupted(created)) {
        deps.onCreateFailure?.(created);
      }
      return null;
    }

    const loaded = await deps
      .waitForCreatedProject(environmentId, projectId)
      .catch((error: unknown) => {
        deps.onWaitError?.(error);
        return null;
      });
    if (!loaded) return null;

    const bound = await deps
      .bindOrOpenProject(loaded)
      .then(() => true)
      .catch((error: unknown) => {
        deps.onBindError?.(error);
        return false;
      });
    return bound ? loaded : null;
  };

  return run().finally(() => {
    deps.inFlightRef.current = false;
  });
}

/**
 * Shared "Add project" action that opens the OS native folder dialog directly on desktop,
 * reuses/unarchives or creates the project, and falls back to the palette when unavailable.
 */
export function usePickAndAddProject() {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const handleNewThread = useNewThreadHandler();
  const inFlightRef = useRef(false);
  const createProject = useAtomCommand(projectEnvironment.create, {
    reportFailure: false,
  });
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    label: "project unarchive",
    reportFailure: false,
  });

  const bindOrOpenProject = async (
    project: EnvironmentProject,
    options?: PickAndAddProjectOptions,
  ) => {
    if (options?.onProjectReady) {
      await options.onProjectReady(project);
      options.onAfterSelect?.();
      return;
    }
    const projectRef = scopeProjectRef(project.environmentId, project.id);
    const draftId = options?.draftId ?? null;
    if (draftId !== null) {
      if (moveDraftToProject(draftId, project)) {
        options?.onAfterSelect?.();
        return;
      }
      const existingDraft = useComposerDraftStore.getState().getDraftSession(draftId);
      detachEmptyAttachedDraftOnProjectSwitch(draftId, project);
      await handleNewThread(
        projectRef,
        existingDraft?.group
          ? { group: existingDraft.group, attachedParentThreadId: null }
          : { attachedParentThreadId: null },
      );
      options?.onAfterSelect?.();
      return;
    }
    await handleNewThread(projectRef);
    options?.onAfterSelect?.();
  };

  return (options?: PickAndAddProjectOptions): Promise<EnvironmentProject | null> => {
    const targetEnvironmentId = options?.environmentId ?? primaryEnvironmentId;
    const api = readLocalApi();
    const hasDesktopPickFolder =
      typeof window !== "undefined" &&
      typeof window.desktopBridge?.pickFolder === "function" &&
      api !== null;
    const targetEnvironment =
      targetEnvironmentId === null
        ? undefined
        : environments.find((entry) => entry.environmentId === targetEnvironmentId);

    const canPickNative = canUseNativeProjectFolderPicker({
      hasDesktopPickFolder,
      targetEnvironmentId,
      primaryEnvironmentId,
      targetEnvironmentOs: targetEnvironment?.serverConfig?.environment.platform?.os,
    });

    if (!canPickNative || !api || targetEnvironmentId === null) {
      options?.onBeforeFallbackPalette?.();
      openCommandPalette({
        open: "add-project",
        ...(options?.draftId ? { draftId: options.draftId } : {}),
      });
      return Promise.resolve(null);
    }

    return executePickAndAddProject({
      inFlightRef,
      targetEnvironmentId,
      primaryEnvironmentId,
      environments,
      pickFolder: () =>
        api.dialogs.pickFolder(
          options?.initialPath ? { initialPath: options.initialPath } : undefined,
        ),
      readWslState: () =>
        window.desktopBridge?.getWslState().catch(() => null) ?? Promise.resolve(null),
      readLocalBootstraps: () => window.desktopBridge?.getLocalEnvironmentBootstraps() ?? [],
      findExistingProject: (environmentId, workspaceRoot) =>
        findProjectByPath(
          readProjects().filter((candidate) => candidate.environmentId === environmentId),
          workspaceRoot,
        ),
      unarchiveProject: (environmentId, projectId) =>
        updateProject({
          environmentId,
          input: { projectId, archived: false },
        }),
      createProject: (environmentId, input) =>
        createProject({
          environmentId,
          input,
        }),
      waitForCreatedProject: (environmentId, projectId) =>
        waitForProject(scopeProjectRef(environmentId, projectId)),
      bindOrOpenProject: (project) => bindOrOpenProject(project, options),
      onUnmatchedWsl: () => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not add WSL project`,
            description: gt`Start the matching WSL backend, then choose the folder again.`,
          }),
        );
      },
      onUnrepresentablePath: () => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to add project`,
            description: gt`This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.`,
          }),
        );
      },
      onPickError: (error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not open folder`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      },
      onUnarchiveFailure: (failure) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to unarchive project`,
            description:
              errorDisplayMessage(squashAtomCommandFailure(failure), m) ?? gt`An error occurred.`,
          }),
        );
      },
      onCreateFailure: (failure) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not add project`,
            description:
              errorDisplayMessage(squashAtomCommandFailure(failure), m) ?? gt`An error occurred.`,
          }),
        );
      },
      onWaitError: (error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not open folder`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      },
      onBindError: (error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not open folder`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      },
    });
  };
}
