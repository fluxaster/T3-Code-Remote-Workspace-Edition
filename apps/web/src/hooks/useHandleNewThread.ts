import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  DEFAULT_SERVER_SETTINGS,
  isListedThreadLineage,
  type EnvironmentId,
  type OrchestrationV2AppThreadLineage,
  type ProjectId,
  type ResponseContextRecord,
  type ScopedProjectRef,
  type T3ProjectFile,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import {
  composerDraftHasUserContent,
  markPromotedDraftThreadByRef,
  DraftId,
  type DraftThreadEnvMode,
  type DraftThreadState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { hasPendingKeys } from "../components/chat/pendingKeys";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { hasPendingDraftWork } from "../components/chat/pendingDraftWork";
import {
  hasIndependentDraftState,
  hasUserAuthoredDraftContent,
  matchesAttachedDraft,
} from "../lib/attachedDraftReuse";
import { ensureInlineContextReferences } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { threadContextReference } from "../lib/composerContextRecords";
import { newDraftId, newThreadId } from "../lib/utils";
import { orderItemsByPreferredIds } from "../components/Sidebar.logic";
import {
  deriveLogicalProjectKeyFromSettings,
  getProjectOrderKey,
  resolveGroupDefaultProject,
  selectProjectGroupingSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  readProjects,
  readThreadShell,
  readThreadShells,
  useProjects,
  useQuietThreadShell,
} from "../state/entities";
import {
  draftModelSelectionApplies,
  hasExplicitComposerModelSelection,
  resolveNewDraftStartFromOrigin,
  resolveNewThreadModelSelectionOverride,
  threadHasStarted,
} from "../lib/chatThreadActions";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { trackPendingWorkspaceDefault } from "../lib/draftWorkspaceDefaults";
import { peekT3ProjectFile, readT3ProjectFile } from "../lib/t3ProjectFileDefaults";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { getClientSettings, useClientSettings } from "./useSettings";
import { getLocalStorageItem, useLocalStorage } from "./useLocalStorage";
import * as Schema from "effect/Schema";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { defaultProjectFallbackReadyAtom } from "../state/projects";
import { useThreadRouteTarget } from "./useThreadRouteTarget";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

export const LAST_USED_PROJECT_STORAGE_KEY = "t3code:last-used-project:v1";
export const lastUsedProjectKeySchema = Schema.NullOr(Schema.String);

export function readLastUsedProjectKey(): string | null {
  try {
    return getLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY, lastUsedProjectKeySchema);
  } catch {
    return null;
  }
}

interface NewThreadWorkspaceOptions {
  branch?: string | null;
  worktreePath?: string | null;
  envMode?: DraftThreadEnvMode;
  startFromOrigin?: boolean;
  workspaceExplicit?: boolean;
}

function pickExplicitWorkspaceOptions(options: NewThreadWorkspaceOptions | undefined) {
  return {
    ...(options?.branch !== undefined ? { branch: options.branch } : {}),
    ...(options?.worktreePath !== undefined ? { worktreePath: options.worktreePath } : {}),
    ...(options?.envMode !== undefined ? { envMode: options.envMode } : {}),
    ...(options?.startFromOrigin !== undefined ? { startFromOrigin: options.startFromOrigin } : {}),
    ...(options?.envMode !== undefined || options?.startFromOrigin !== undefined
      ? { workspaceExplicit: true }
      : {}),
  };
}

export function useNewThreadHandler() {
  return createNewThreadHandler(useRouter());
}

export type NewThreadHandler = ReturnType<typeof createNewThreadHandler>;

export interface HandleNewThreadOptions {
  branch?: string | null;
  worktreePath?: string | null;
  envMode?: DraftThreadEnvMode;
  startFromOrigin?: boolean;
  replace?: boolean;
  /** Composer text for the draft, set before it shows. A draft with user text keeps it. */
  prompt?: string;
  /** Alias for `prompt` used when spawning an attached child session from a reply. */
  initialPromptText?: string;
  /** Optional assistant response citation to pre-attach as reply context on the new draft. */
  seedResponseContext?: ResponseContextRecord | null;
  /**
   * Opens the project's draft for this thread group, which joins the group when sent. It is
   * never the project's ordinary draft, and an ordinary call never opens or changes it.
   */
  group?: ThreadGroup;
  /**
   * Opens a nested attached child session draft under this parent thread.
   * Inherits the parent thread's project, expands the parent's attached children in the sidebar,
   * and automatically injects the parent session's thread context chip into the draft.
   */
  attachedParentThreadId?: ThreadId | null;
}

/**
 * Seeds a newly opened attached child draft with optional initial prompt text, optional
 * response citation context, and the parent session's thread context chip (zero copy-paste).
 */
export function seedAttachedDraftInitialContext(input: {
  readonly draftId: DraftId;
  readonly attachedParentThread: Pick<
    ReturnType<typeof readThreadShells>[number],
    "environmentId" | "id" | "title"
  > | null;
  readonly initialPromptText?: string | undefined;
  readonly seedResponseContext?: ResponseContextRecord | null | undefined;
  readonly hasExistingContent: boolean;
}): void {
  const store = useComposerDraftStore.getState();
  if (!input.hasExistingContent) {
    if (input.initialPromptText !== undefined && input.initialPromptText.length > 0) {
      const existing = store.getComposerDraft(input.draftId)?.threadContexts ?? [];
      store.setPrompt(
        input.draftId,
        ensureInlineContextReferences(
          input.initialPromptText,
          existing.map(threadContextReference),
        ),
      );
    }
    if (input.seedResponseContext) {
      store.setReplyTo(input.draftId, input.seedResponseContext);
    }
  }
  if (input.attachedParentThread) {
    const parentRef = scopeThreadRef(
      input.attachedParentThread.environmentId,
      input.attachedParentThread.id,
    );
    const parentRecord = threadContextRecord(
      parentRef,
      input.attachedParentThread.title.trim() || "Parent session",
    );
    const alreadyHadParentContext = (
      store.getComposerDraft(input.draftId)?.threadContexts ?? []
    ).some((record) => record.contextId === parentRecord.contextId);
    store.addThreadContexts(input.draftId, [parentRecord], { insertAtCaret: false });
    if (!alreadyHadParentContext) {
      store.setDraftThreadContext(input.draftId, {
        autoAttachedParentContextThreadId: input.attachedParentThread.id,
      });
    }
  }
}

type OpenedDraft = { draftId: DraftId; threadId: ThreadId };
const openingAttachedDrafts = Atom.family((_router: AnyRouter) =>
  Atom.make(() => new Map<string, Promise<OpenedDraft | null>>()).pipe(Atom.keepAlive),
);

export function createNewThreadHandler(router: AnyRouter) {
  const getCurrentRouteTarget = () => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return resolveThreadRouteTarget(currentRouteParams);
  };

  const openDraft = (
    requestedProjectRef: ScopedProjectRef,
    options?: HandleNewThreadOptions,
  ): Promise<OpenedDraft | null> => {
    const projects = readProjects();
    const attachedParentThreadId = options?.attachedParentThreadId ?? null;
    const allThreadShells = attachedParentThreadId !== null ? readThreadShells() : [];
    const attachedParentThread =
      attachedParentThreadId === null
        ? null
        : (allThreadShells.find(
            (candidate) =>
              candidate.id === attachedParentThreadId &&
              candidate.environmentId === requestedProjectRef.environmentId &&
              candidate.projectId === requestedProjectRef.projectId &&
              candidate.archivedAt === null &&
              candidate.deletedAt == null,
          ) ?? null);
    if (attachedParentThreadId !== null && attachedParentThread === null)
      return Promise.resolve(null);
    const projectRef = attachedParentThread
      ? scopeProjectRef(attachedParentThread.environmentId, attachedParentThread.projectId)
      : requestedProjectRef;
    if (attachedParentThreadId !== null) {
      const parentKey = scopedThreadKey(
        scopeThreadRef(projectRef.environmentId, attachedParentThreadId),
      );
      useUiStateStore.getState?.()?.setAttachedThreadExpanded?.(parentKey, true);
    }
    const projectGroupingSettings = selectProjectGroupingSettings(getClientSettings());
    // Read at call time; status pushes replace the config map and would recreate every sidebar handler.
    const environmentServerConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const targetServerSettings =
      environmentServerConfigs.get(projectRef.environmentId)?.settings ?? DEFAULT_SERVER_SETTINGS;
    const {
      getComposerDraft,
      getDraftSessionByLogicalProjectKey,
      getDraftSession,
      getDraftThread,
      applyStickyState,
      setDraftThreadContext,
      setLogicalProjectDraftThreadId,
      setModelSelection,
      setPrompt,
    } = useComposerDraftStore.getState();
    const pendingInput = (id: DraftId) =>
      hasPendingKeys(id) || hasPendingDraftWork(id) || hasActiveVoiceInput(id);
    const hasContent = (id: DraftId) => {
      if (!attachedParentThreadId)
        return hasPendingKeys(id) || composerDraftHasUserContent(getComposerDraft(id));
      return hasUserAuthoredDraftContent(
        getComposerDraft(id),
        getDraftSession(id),
        pendingInput(id),
      );
    };
    const reusable = (id: DraftId, session: DraftThreadState) =>
      !attachedParentThreadId ||
      (matchesAttachedDraft(session, projectRef, attachedParentThreadId, options?.group?.id) &&
        !hasIndependentDraftState(id, session));
    const enterDraft = async (opened: OpenedDraft, navigate: boolean) => {
      const { draftId, threadId } = opened;
      // The draft store replaces the value on each edit. A stale opening must not claim a changed draft.
      const revision = attachedParentThreadId ? getComposerDraft(draftId) : null;
      const current = () => {
        if (!attachedParentThreadId) return true;
        const session = getDraftSession(draftId);
        return (
          session?.threadId === threadId &&
          matchesAttachedDraft(session, projectRef, attachedParentThreadId, options?.group?.id) &&
          getComposerDraft(draftId) === revision &&
          !pendingInput(draftId)
        );
      };
      if (!current()) return null;
      if (navigate) {
        await router.navigate({
          to: "/draft/$draftId",
          params: { draftId },
          replace: options?.replace ?? false,
        });
      }
      return current() ? opened : null;
    };
    const initialPromptText = options?.initialPromptText ?? options?.prompt;
    // Never over text the user wrote: a draft can gain some while this awaits.
    const seedPrompt = (draftId: DraftId) => {
      const existingContent = hasContent(draftId);
      if (attachedParentThread !== null || options?.seedResponseContext) {
        seedAttachedDraftInitialContext({
          draftId,
          attachedParentThread,
          initialPromptText,
          seedResponseContext: options?.seedResponseContext,
          hasExistingContent: existingContent,
        });
        return;
      }
      if (initialPromptText === undefined) return;
      if (existingContent) return;
      setPrompt(draftId, initialPromptText);
    };
    const currentRouteTarget = getCurrentRouteTarget();
    const carrySourceShell =
      currentRouteTarget?.kind === "server" ? readThreadShell(currentRouteTarget.threadRef) : null;
    const carrySourceDraft =
      currentRouteTarget?.kind === "draft" ? getDraftSession(currentRouteTarget.draftId) : null;
    const carrySourceComposer = currentRouteTarget
      ? getComposerDraft(
          currentRouteTarget.kind === "server"
            ? currentRouteTarget.threadRef
            : currentRouteTarget.draftId,
        )
      : null;
    const composerActiveProvider = draftModelSelectionApplies(
      carrySourceComposer,
      threadHasStarted(carrySourceShell),
    )
      ? (carrySourceComposer?.activeProvider ?? null)
      : null;
    const composerModelSelection = composerActiveProvider
      ? (carrySourceComposer?.modelSelectionByProvider[composerActiveProvider] ?? null)
      : null;
    const carryModelSelection = composerModelSelection ?? carrySourceShell?.modelSelection ?? null;
    const carryInteractionMode =
      carrySourceComposer?.interactionMode ??
      carrySourceShell?.interactionMode ??
      carrySourceDraft?.interactionMode ??
      null;
    const project = projects.find(
      (candidate) =>
        candidate.id === projectRef.projectId &&
        candidate.environmentId === projectRef.environmentId,
    );
    const projectSettings = resolveProjectSettings(
      targetServerSettings,
      project?.id ?? null,
      project,
    );
    const configuredDefaultModelSelection = projectSettings.settings.defaultModelSelection ?? null;
    const fallbackResolution = resolveNewThreadModelSelection({
      defaultSelection:
        configuredDefaultModelSelection ??
        (carryModelSelection || useComposerDraftStore.getState().stickyActiveProvider !== null
          ? null
          : resolveProjectDefaultProviderModelSelection(
              environmentServerConfigs.get(projectRef.environmentId)?.providers ?? [],
              targetServerSettings,
              projectRef.projectId,
            )),
      fallbackSelection: targetServerSettings.fallbackModelSelection ?? null,
      providers: environmentServerConfigs.get(projectRef.environmentId)?.providers ?? [],
      settings: targetServerSettings,
      projectId: projectRef.projectId,
      now: Date.now(),
    });
    const projectDefaultModelSelection = fallbackResolution.fallback
      ? fallbackResolution.selection
      : configuredDefaultModelSelection;
    const defaultRuntimeMode = projectSettings.settings.defaultRuntimeMode;
    const resolveModelSelectionOverride = (destinationDraftId: DraftId) =>
      resolveNewThreadModelSelectionOverride({
        projectDefaultSelection: projectDefaultModelSelection ?? null,
        carrySelection: carryModelSelection,
        carrySourceDraftId:
          currentRouteTarget?.kind === "draft" ? currentRouteTarget.draftId : null,
        destinationDraftId,
      });
    const envModeFor = (projectFile: T3ProjectFile | null): DraftThreadEnvMode =>
      resolveNewThreadEnvMode({
        projectSettings: resolveProjectSettings(
          targetServerSettings,
          project?.id ?? null,
          project,
          projectFile,
        ),
        workspaceRoot: project?.workspaceRoot ?? null,
        newProjectsRoot: environmentServerConfigs.get(projectRef.environmentId)?.newProjectsRoot,
        projectHasThreads:
          readThreadShells().some(
            (thread) =>
              thread.environmentId === projectRef.environmentId &&
              thread.projectId === projectRef.projectId,
          ) ||
          readUnloadedThreadCount(
            [{ environmentId: projectRef.environmentId, id: projectRef.projectId }],
            [],
          ) > 0,
      });
    const startFromOriginFor = (envMode: DraftThreadEnvMode) =>
      resolveNewDraftStartFromOrigin({
        envMode,
        newWorktreesStartFromOrigin: projectSettings.settings.newWorktreesStartFromOrigin,
      });
    // The draft opens without waiting on t3.json: a cold read takes seconds on a loaded host.
    // Its workspace default lands afterwards unless the user picked a workspace or sent first.
    const resolveDefaultEnvMode = () => {
      // Environment queries wait for a connection, so an offline machine's file is never read.
      const consultProjectFile =
        project !== undefined &&
        projectSettings.settings.defaultThreadEnvMode === null &&
        appAtomRegistry
          .get(environmentSummaries.connectedEnvironmentIdsAtom)
          .includes(project.environmentId);
      if (!consultProjectFile) return { envMode: envModeFor(null), applyProjectFile: () => {} };
      const projectFileRead = readT3ProjectFile(project.environmentId, project.workspaceRoot);
      const cachedProjectFile = peekT3ProjectFile(project.environmentId, project.workspaceRoot);
      if (cachedProjectFile !== undefined) {
        return { envMode: envModeFor(cachedProjectFile), applyProjectFile: () => {} };
      }
      const envMode = envModeFor(null);
      const applyProjectFile = (draftId: DraftId) => {
        trackPendingWorkspaceDefault(
          draftId,
          projectRef,
          { envMode, startFromOrigin: startFromOriginFor(envMode) },
          projectFileRead.then((projectFile) => {
            const envMode = envModeFor(projectFile);
            return { envMode, startFromOrigin: startFromOriginFor(envMode) };
          }),
        );
      };
      return { envMode, applyProjectFile };
    };
    const logicalProjectKey = project
      ? deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings)
      : scopedProjectKey(projectRef);
    const hasBranchOption = options?.branch !== undefined;
    const hasWorktreePathOption = options?.worktreePath !== undefined;
    const hasEnvModeOption = options?.envMode !== undefined;
    const hasStartFromOriginOption = options?.startFromOrigin !== undefined;
    const group = options?.group;
    let storedDraftThread =
      attachedParentThreadId !== null
        ? getDraftSessionByLogicalProjectKey(logicalProjectKey, group?.id, attachedParentThreadId)
        : getDraftSessionByLogicalProjectKey(logicalProjectKey, group?.id);
    if (
      attachedParentThreadId &&
      !matchesAttachedDraft(storedDraftThread, projectRef, attachedParentThreadId, group?.id)
    ) {
      // Two physical projects can share the logical key and a local parent id.
      const store = useComposerDraftStore.getState();
      storedDraftThread = null;
      for (const [id, candidate] of Object.entries(store.draftThreadsByThreadKey)) {
        if (
          candidate?.logicalProjectKey === logicalProjectKey &&
          matchesAttachedDraft(candidate, projectRef, attachedParentThreadId, group?.id)
        ) {
          storedDraftThread = { ...candidate, draftId: DraftId.make(id) };
          break;
        }
      }
    }
    const storedDraftThreadRef = storedDraftThread
      ? scopeThreadRef(storedDraftThread.environmentId, storedDraftThread.threadId)
      : null;
    const reusableStoredDraftThread =
      storedDraftThread !== null &&
      storedDraftThread.promotedTo == null &&
      storedDraftThreadRef !== null &&
      readThreadShell(storedDraftThreadRef) === null
        ? storedDraftThread
        : null;
    if (storedDraftThreadRef && reusableStoredDraftThread === null) {
      markPromotedDraftThreadByRef(storedDraftThreadRef);
    }
    const emptyStoredDraftThread =
      reusableStoredDraftThread &&
      reusable(reusableStoredDraftThread.draftId, reusableStoredDraftThread) &&
      !hasContent(reusableStoredDraftThread.draftId)
        ? reusableStoredDraftThread
        : null;
    const latestActiveDraftThread: DraftThreadState | null = currentRouteTarget
      ? currentRouteTarget.kind === "server"
        ? getDraftThread(currentRouteTarget.threadRef)
        : getDraftSession(currentRouteTarget.draftId)
      : null;
    if (emptyStoredDraftThread) {
      const isDraftAlreadyOpen =
        currentRouteTarget?.kind === "draft" &&
        currentRouteTarget.draftId === emptyStoredDraftThread.draftId;
      const hasExplicitWorkspaceOption =
        hasBranchOption || hasWorktreePathOption || hasEnvModeOption || hasStartFromOriginOption;
      let workspaceContext: NewThreadWorkspaceOptions | null = null;
      let applyProjectFile: ((draftId: DraftId) => void) | null = null;
      if (hasExplicitWorkspaceOption) {
        workspaceContext = pickExplicitWorkspaceOptions(options);
      } else if (!isDraftAlreadyOpen) {
        const defaultEnvMode = resolveDefaultEnvMode();
        applyProjectFile = defaultEnvMode.applyProjectFile;
        workspaceContext = {
          branch: null,
          worktreePath: null,
          envMode: defaultEnvMode.envMode,
          startFromOrigin: startFromOriginFor(defaultEnvMode.envMode),
          workspaceExplicit: false,
        };
      }
      if (workspaceContext) {
        setDraftThreadContext(emptyStoredDraftThread.draftId, {
          ...workspaceContext,
          ...(!isDraftAlreadyOpen ? { runtimeMode: defaultRuntimeMode } : {}),
          ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
        });
      }
      if (
        !isDraftAlreadyOpen ||
        !hasExplicitComposerModelSelection(getComposerDraft(emptyStoredDraftThread.draftId))
      ) {
        applyStickyState(emptyStoredDraftThread.draftId);
        const modelSelectionOverride = resolveModelSelectionOverride(
          emptyStoredDraftThread.draftId,
        );
        if (modelSelectionOverride) {
          setModelSelection(emptyStoredDraftThread.draftId, modelSelectionOverride, {
            replaceOptions: true,
          });
        }
      }
      // Remapping physical projects clears workspace context; preserve the branch and worktree.
      setLogicalProjectDraftThreadId(
        logicalProjectKey,
        projectRef,
        emptyStoredDraftThread.draftId,
        {
          threadId: emptyStoredDraftThread.threadId,
          ...workspaceContext,
          ...(!isDraftAlreadyOpen ? { runtimeMode: defaultRuntimeMode } : {}),
          ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
          // Also takes the group's current name.
          ...(group ? { group } : {}),
          ...(attachedParentThreadId !== null ? { attachedParentThreadId } : {}),
        },
      );
      const opened = {
        draftId: emptyStoredDraftThread.draftId,
        threadId: emptyStoredDraftThread.threadId,
      };
      seedPrompt(emptyStoredDraftThread.draftId);
      applyProjectFile?.(emptyStoredDraftThread.draftId);
      const routeTargetAfterWrites = getCurrentRouteTarget();
      return enterDraft(
        opened,
        routeTargetAfterWrites?.kind !== "draft" ||
          routeTargetAfterWrites.draftId !== opened.draftId,
      );
    }

    if (
      latestActiveDraftThread &&
      currentRouteTarget?.kind === "draft" &&
      latestActiveDraftThread.logicalProjectKey === logicalProjectKey &&
      // An open group or attached draft stays scoped to its group/parent.
      latestActiveDraftThread.group?.id === group?.id &&
      (latestActiveDraftThread.attachedParentThreadId ?? null) === attachedParentThreadId &&
      latestActiveDraftThread.promotedTo == null &&
      reusable(currentRouteTarget.draftId, latestActiveDraftThread) &&
      !hasContent(currentRouteTarget.draftId)
    ) {
      if (
        hasBranchOption ||
        hasWorktreePathOption ||
        hasEnvModeOption ||
        hasStartFromOriginOption
      ) {
        setDraftThreadContext(currentRouteTarget.draftId, pickExplicitWorkspaceOptions(options));
      }
      setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, currentRouteTarget.draftId, {
        threadId: latestActiveDraftThread.threadId,
        createdAt: latestActiveDraftThread.createdAt,
        ...(attachedParentThreadId ? { attachedParentThreadId } : {}),
        runtimeMode: latestActiveDraftThread.runtimeMode,
        interactionMode: latestActiveDraftThread.interactionMode,
        ...pickExplicitWorkspaceOptions(options),
      });
      seedPrompt(currentRouteTarget.draftId);
      return enterDraft(
        {
          draftId: currentRouteTarget.draftId,
          threadId: latestActiveDraftThread.threadId,
        },
        false,
      );
    }

    const draftId = newDraftId();
    const threadId = newThreadId();
    const createdAt = new Date().toISOString();
    const defaultEnvMode = options?.envMode === undefined ? resolveDefaultEnvMode() : null;
    const initialEnvMode = options?.envMode ?? defaultEnvMode?.envMode ?? "local";
    setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, draftId, {
      threadId,
      createdAt,
      branch: options?.branch ?? null,
      worktreePath: options?.worktreePath ?? null,
      envMode: initialEnvMode,
      startFromOrigin: options?.startFromOrigin ?? startFromOriginFor(initialEnvMode),
      ...(options?.envMode !== undefined || options?.startFromOrigin !== undefined
        ? { workspaceExplicit: true }
        : {}),
      runtimeMode: defaultRuntimeMode,
      ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
      ...(group ? { group } : {}),
      ...(attachedParentThreadId !== null ? { attachedParentThreadId } : {}),
    });
    applyStickyState(draftId);
    const modelSelectionOverride = resolveModelSelectionOverride(draftId);
    if (modelSelectionOverride) {
      setModelSelection(draftId, modelSelectionOverride, { replaceOptions: true });
    }
    seedPrompt(draftId);
    defaultEnvMode?.applyProjectFile(draftId);
    return enterDraft({ draftId, threadId }, true);
  };

  return (project: ScopedProjectRef, options?: HandleNewThreadOptions) => {
    const parent = options?.attachedParentThreadId;
    if (!parent) return openDraft(project, options);
    const opening = appAtomRegistry.get(openingAttachedDrafts(router));
    const key = JSON.stringify([
      scopedProjectKey(project),
      parent,
      options.group?.id,
      options.initialPromptText ?? options.prompt,
      options.seedResponseContext?.contextId,
      options.branch,
      options.worktreePath,
      options.envMode,
      options.startFromOrigin,
    ]);
    const pending = opening.get(key);
    if (pending) return pending;
    const request: Promise<OpenedDraft | null> = openDraft(project, options).finally(() => {
      if (opening.get(key) === request) opening.delete(key);
    });
    opening.set(key, request);
    return request;
  };
}

export interface RecentCommunicatedThreadCandidate {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly deletedAt?: string | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly lineage?: Partial<OrchestrationV2AppThreadLineage> | null | undefined;
  readonly latestUserAuthoredMessageAt?: string | null | undefined;
  readonly latestUserMessageAt?: string | null | undefined;
  readonly itemCount?: number | undefined;
  readonly latestRun?: unknown | null | undefined;
  readonly updatedAt?: string | null | undefined;
}

/**
 * Finds the active project of the most recent listed session with real communication,
 * prioritizing explicit user message timestamps over fallback updatedAt ordering.
 */
export function resolveRecentCommunicatedProjectRef<
  TProject extends Pick<EnvironmentProject, "environmentId" | "id" | "archivedAt">,
>(
  threads: ReadonlyArray<RecentCommunicatedThreadCandidate>,
  projects: ReadonlyArray<TProject>,
): ScopedProjectRef | null {
  const activeProjectKeys = new Set<string>();
  for (const project of projects) {
    if (project.archivedAt != null) continue;
    activeProjectKeys.add(scopedProjectKey(scopeProjectRef(project.environmentId, project.id)));
  }
  if (activeProjectKeys.size === 0) return null;

  let bestRef: ScopedProjectRef | null = null;
  let bestHasMessageTs = false;
  let bestTs = -1;
  for (const thread of threads) {
    if (thread.deletedAt != null || thread.archivedAt != null) continue;
    if (
      thread.lineage &&
      !isListedThreadLineage(thread.lineage as OrchestrationV2AppThreadLineage)
    ) {
      continue;
    }
    const messageTs = Math.max(
      Date.parse(thread.latestUserAuthoredMessageAt ?? "") || 0,
      Date.parse(thread.latestUserMessageAt ?? "") || 0,
    );
    const hasMessageTs = messageTs > 0;
    const hasCommunication =
      hasMessageTs || (thread.itemCount ?? 0) > 0 || thread.latestRun != null;
    if (!hasCommunication) continue;

    const projectRef = scopeProjectRef(thread.environmentId, thread.projectId);
    if (!activeProjectKeys.has(scopedProjectKey(projectRef))) continue;

    const candidateTs = hasMessageTs ? messageTs : Date.parse(thread.updatedAt ?? "") || 0;
    if (
      bestRef === null ||
      (hasMessageTs && !bestHasMessageTs) ||
      (hasMessageTs === bestHasMessageTs && candidateTs > bestTs)
    ) {
      bestHasMessageTs = hasMessageTs;
      bestTs = candidateTs;
      bestRef = projectRef;
    }
  }
  return bestRef;
}

export function resolveDefaultProjectRef(
  projects: ReadonlyArray<EnvironmentProject>,
  projectOrder: readonly string[],
  lastUsedProjectKey: string | null,
  fallbackReady = true,
  groupingSettings?: ProjectGroupingSettings,
): ScopedProjectRef | null {
  const lastUsed = projects.find(
    (project) =>
      project.archivedAt == null &&
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === lastUsedProjectKey,
  );
  if (lastUsed) return scopeProjectRef(lastUsed.environmentId, lastUsed.id);
  if (!fallbackReady) return null;
  const liveProjects = projects.filter((project) => project.archivedAt == null);
  const [firstProject] = orderItemsByPreferredIds({
    items: liveProjects,
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  if (!firstProject) return null;
  const defaultProject = groupingSettings
    ? resolveGroupDefaultProject(firstProject, liveProjects, groupingSettings)
    : firstProject;
  return scopeProjectRef(defaultProject.environmentId, defaultProject.id);
}

export function useHandleNewThread() {
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const [lastUsedProjectKey] = useLocalStorage(
    LAST_USED_PROJECT_STORAGE_KEY,
    null,
    lastUsedProjectKeySchema,
  );
  const defaultProjectFallbackReady = useAtomValue(
    defaultProjectFallbackReadyAtom(lastUsedProjectKey),
  );
  const routeTarget = useThreadRouteTarget();
  const routeThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
  const routeDraftId = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const activeThread = useQuietThreadShell(routeThreadRef);
  const getDraftThread = useComposerDraftStore((store) => store.getDraftThread);
  const activeDraftThread = useComposerDraftStore(() =>
    routeTarget
      ? routeTarget.kind === "server"
        ? getDraftThread(routeTarget.threadRef)
        : useComposerDraftStore.getState().getDraftSession(routeTarget.draftId)
      : null,
  );
  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const defaultProjectRef = resolveDefaultProjectRef(
    projects,
    projectOrder,
    lastUsedProjectKey,
    defaultProjectFallbackReady,
    groupingSettings,
  );

  return {
    activeDraftThread,
    activeThread,
    defaultProjectRef,
    defaultProjectFallbackReady,
    handleNewThread,
    routeDraftId,
    routeThreadRef,
  };
}
