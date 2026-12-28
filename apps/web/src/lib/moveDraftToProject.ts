import { hasUserAuthoredDraftContent } from "./attachedDraftReuse";
import { releaseDraftParentTab } from "./sideChatPane";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import { hasPendingKeys } from "../components/chat/pendingKeys";
import { carryFanoutSelections } from "../components/chat/useDraftEnvironmentRouting";
import {
  composerTargetKey,
  type ComposerThreadDraftState,
  type DraftId,
  type DraftSessionState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings } from "../hooks/useSettings";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Checks whether a draft has any user-authored content beyond a system-auto-injected
 * attached-parent context chip, so switching projects on an untouched attached draft
 * treats it as empty instead of stranding tabs or carrying over the old parent's chip.
 */
export function composerDraftHasContentBeyondAutoParent(
  draft: ComposerThreadDraftState | null,
  session: DraftSessionState,
): boolean {
  return hasUserAuthoredDraftContent(draft, session, false);
}

/**
 * Moves an unsent draft with content, pending keys or active dictation to `project`. For an empty draft with
 * no active dictation, the caller should open the project's own draft to avoid replacing it
 * and stranding browser tabs on it.
 */
export function moveDraftToProject(draftId: DraftId, project: EnvironmentProject): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const draft = store.getComposerDraft(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    (session.environmentId !== project.environmentId &&
      pastedSecretReferenceFiles(draft?.prompt ?? "").length > 0) ||
    (!composerDraftHasContentBeyondAutoParent(draft, session) &&
      !hasPendingKeys(composerTargetKey(draftId)) &&
      !hasActiveVoiceInput(composerTargetKey(draftId)))
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  const projectChanged =
    session.environmentId !== project.environmentId || session.projectId !== project.id;
  carryFanoutSelections(session, project.environmentId);
  store.setLogicalProjectDraftThreadId(
    deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    ),
    projectRef,
    draftId,
    projectChanged ? { attachedParentThreadId: null } : undefined,
  );
  if (projectChanged) {
    if (session.attachedParentThreadId) {
      releaseDraftParentTab(
        scopeThreadRef(session.environmentId, session.threadId),
        session.attachedParentThreadId,
      );
    }
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    // A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((workspace) => ({
        ...current,
        ...workspace,
      })),
    );
  }
  seedDraftModelSelection(draftId, projectRef);
  return true;
}

/**
 * When an empty attached draft switches to a different project, clear its `attachedParentThreadId`
 * so the draft is cleanly detached from the previous project's parent session instead of being
 * pulled back to the parent's project on open.
 */
export function detachEmptyAttachedDraftOnProjectSwitch(
  draftId: DraftId | null | undefined,
  targetProject: Pick<EnvironmentProject, "environmentId" | "id">,
): boolean {
  if (!draftId) return false;
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (!session || session.promotedTo != null || !session.attachedParentThreadId) {
    return false;
  }
  const projectChanged =
    session.environmentId !== targetProject.environmentId || session.projectId !== targetProject.id;
  if (!projectChanged) return false;
  releaseDraftParentTab(
    scopeThreadRef(session.environmentId, session.threadId),
    session.attachedParentThreadId,
  );
  store.setDraftThreadContext(draftId, { attachedParentThreadId: null });
  return true;
}
