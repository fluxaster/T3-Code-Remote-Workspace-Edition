import { removeInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef, ThreadId } from "@t3tools/contracts";
import {
  composerDraftHasUserContent,
  type ComposerThreadDraftState,
  type DraftId,
  type DraftSessionState,
  useComposerDraftStore,
} from "../composerDraftStore";

export function hasUserAuthoredDraftContent(
  draft: ComposerThreadDraftState | null,
  session: DraftSessionState | null,
  pendingKeys: boolean,
) {
  if (pendingKeys) return true;
  const automatic = session?.autoAttachedParentContextThreadId;
  const reference = draft?.threadContexts[0];
  if (
    !draft ||
    !automatic ||
    session.attachedParentThreadId !== automatic ||
    draft.threadContexts.length !== 1 ||
    reference?.threadId !== automatic ||
    reference.environmentId !== session.environmentId
  )
    return composerDraftHasUserContent(draft);
  return composerDraftHasUserContent({
    ...draft,
    prompt: removeInlineContextReference(draft.prompt, reference.contextId).prompt,
    threadContexts: [],
  });
}

export function matchesAttachedDraft(
  session: DraftSessionState | null | undefined,
  project: ScopedProjectRef,
  parentId: ThreadId,
  groupId: string | undefined,
) {
  return (
    session != null &&
    session.environmentId === project.environmentId &&
    session.projectId === project.projectId &&
    session.attachedParentThreadId === parentId &&
    session.group?.id === groupId &&
    session.promotedTo == null
  );
}

export function hasIndependentDraftState(id: DraftId, session: DraftSessionState) {
  const state = useComposerDraftStore.getState();
  const key = scopedThreadKey(scopeThreadRef(session.environmentId, session.threadId));
  return (
    session.workspaceExplicit ||
    session.worktreePath !== null ||
    !!session.checkoutPullRequest ||
    session.worktreeRepositories !== undefined ||
    session.environmentSelection === "manual" ||
    !!state.sendingDraftsByThreadKey[id] ||
    state.backgroundSubmissionThreadKeys[key] === true
  );
}
