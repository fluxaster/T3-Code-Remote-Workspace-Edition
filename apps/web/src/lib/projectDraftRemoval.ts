import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironment } from "../state/environments";
import { requestScratchProject } from "../hooks/useScratchProject";
import { getClientSettings } from "../hooks/useSettings";
import { captureRemovalDrafts, removalDraftSummary } from "@t3tools/client-runtime/state/projects";
import {
  scopeThreadRef,
  scopedThreadKey,
  scopedProjectKey,
  scopeProjectRef,
} from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";

import {
  composerDraftHasUserContent,
  composerTargetKey,
  draftThreadHasOpenPreview,
  DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { hasPendingKeys } from "../components/chat/pendingKeys";
import { hasPendingDraftWork } from "../components/chat/pendingDraftWork";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { discardComposerDraft } from "./discardComposerDraft";
import { composerDraftHasContentBeyondAutoParent } from "./moveDraftToProject";
import { newDraftId, newThreadId } from "./utils";

type DraftTarget = DraftId | ScopedThreadRef;
export type RemovalDestination = {
  readonly project: ScopedProjectRef;
  readonly logicalProjectKey: string;
  readonly scratch: boolean;
};

export function snapshotProjectDrafts(
  project: ScopedProjectRef,
  threads: readonly ScopedThreadRef[] = [],
  targetEnvironment = project.environmentId,
) {
  const store = useComposerDraftStore.getState();
  const targets: DraftTarget[] = [];
  const matches = (session: ScopedProjectRef) =>
    session.environmentId === project.environmentId && session.projectId === project.projectId;
  for (const [id, session] of Object.entries(store.draftThreadsByThreadKey)) {
    if (matches(session)) targets.push(DraftId.make(id));
  }
  for (const ref of threads) {
    if (
      ref.environmentId === project.environmentId &&
      store.draftsByThreadKey[scopedThreadKey(ref)] &&
      !store.getDraftIdByRef(ref)
    ) {
      targets.push(ref);
    }
  }
  const snapshot = captureRemovalDrafts(targets, (target) => {
    const state = useComposerDraftStore.getState();
    const key = composerTargetKey(target);
    const session = state.draftThreadsByThreadKey[key];
    if (typeof target === "string" && (!session || !matches(session))) return;
    const content = state.draftsByThreadKey[key];
    const ref =
      typeof target !== "string"
        ? target
        : session && scopeThreadRef(session.environmentId, session.threadId);
    const pending = hasPendingKeys(key) || hasPendingDraftWork(key) || hasActiveVoiceInput(key);
    const sending = state.sendingDraftsByThreadKey[key];
    return {
      session,
      content,
      hasContent:
        pending ||
        composerDraftHasUserContent(sending) ||
        (session
          ? composerDraftHasContentBeyondAutoParent(content ?? null, session)
          : composerDraftHasUserContent(content)),
      busy:
        pending ||
        !!sending ||
        (targetEnvironment !== project.environmentId &&
          pastedSecretReferenceFiles(content?.prompt ?? "").length > 0) ||
        !!session?.promotedTo ||
        draftThreadHasOpenPreview(session) ||
        !!(ref && state.backgroundSubmissionThreadKeys[scopedThreadKey(ref)]),
    };
  });

  return {
    count: snapshot.count,
    movable: snapshot.movable,
    apply(destination?: RemovalDestination) {
      snapshot.apply({
        clearEmpty: (target) => {
          if (typeof target === "string") discardComposerDraft(target);
        },
        keepContent: (target) => {
          if (!destination && typeof target === "string") return;
          // A removed server thread has no composer route. Give its text a local draft the sidebar can reopen.
          const live = useComposerDraftStore.getState();
          const draftId = typeof target === "string" ? target : newDraftId();
          live.setLogicalProjectDraftThreadId(
            destination?.logicalProjectKey ?? scopedProjectKey(project),
            destination?.project ?? project,
            draftId,
            {
              preserveExistingMapping: true,
              environmentSelection: "manual",
              loadBalancedEnvironmentId: null,
              attachedParentThreadId: null,
              ...(destination?.scratch
                ? {
                    group: null,
                    branch: null,
                    worktreePath: null,
                    startFromOrigin: false,
                    workspaceExplicit: false,
                    envMode: "local" as const,
                  }
                : {}),
              ...(typeof target === "string" ? {} : { threadId: newThreadId() }),
            },
          );
          if (typeof target !== "string") live.moveComposerContent(target, draftId);
        },
      });
    },
  };
}

export function planWebDraftRemoval(
  project: ScopedProjectRef,
  threads: readonly ScopedThreadRef[],
  labels: { readonly draft: string; readonly scratch: string },
  checkout?: EnvironmentProject,
  deletingScratch = false,
) {
  const snapshot = snapshotProjectDrafts(project, threads, checkout?.environmentId);
  const environment = readEnvironment(project.environmentId);
  const migrate =
    snapshot.movable > 0 &&
    !checkout &&
    !deletingScratch &&
    !!availableScratchWorkspaceRoot(environment?.connection.phase, environment?.serverConfig);
  return {
    project,
    count: snapshot.count,
    summarize: (message: string) =>
      removalDraftSummary(
        message,
        labels.draft,
        snapshot,
        checkout?.title ?? (migrate ? labels.scratch : undefined),
      ),
    async prepare() {
      const destination = migrate
        ? await requestScratchProject(appAtomRegistry, project.environmentId)
        : checkout;
      if (migrate && !destination) return null;
      const target = destination && {
        project: scopeProjectRef(destination.environmentId, destination.id),
        logicalProjectKey: deriveLogicalProjectKeyFromSettings(
          destination,
          selectProjectGroupingSettings(getClientSettings()),
          { groupScratchProjects: true },
        ),
        scratch: migrate,
      };
      return () => snapshot.apply(target ?? undefined);
    },
  };
}
