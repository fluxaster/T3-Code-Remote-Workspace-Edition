import { captureRemovalDrafts } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { ThreadId, type ProjectId } from "@t3tools/contracts";
import { randomUUID } from "../platform/native.ts";
import {
  draftImportsPending,
  moveDraftAttachments,
  readDraftAttachments,
} from "./composerAttachments.ts";
import {
  composerDraftsAtom,
  forgetNewChatTarget,
  moveComposerDraft,
  setNewChatTarget,
} from "./composerDrafts.ts";
import {
  creationStartedAtom,
  newChatDraftAtom,
  newChatReadyAtom,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { threadPendingMessageAtom } from "./threadOutbox.ts";

export function snapshotNitroProjectDrafts(
  member: EnvironmentProject,
  threads: readonly EnvironmentThreadShell[] = [],
) {
  const { environmentId, id: projectId } = member;
  const drafts = appAtomRegistry.get(composerDraftsAtom);
  const keys = new Set(
    Object.entries(drafts).flatMap(([key, draft]) =>
      draft.newChat?.environmentId === environmentId && draft.newChat.projectId === projectId
        ? [key]
        : [],
    ),
  );
  for (const thread of threads) {
    if (thread.environmentId === environmentId && thread.projectId === projectId)
      keys.add(`${environmentId}:${thread.id}`);
  }
  const snapshot = captureRemovalDrafts(keys, (key) => {
    const content = appAtomRegistry.get(composerDraftsAtom)[key];
    const attachments = readDraftAttachments(key);
    if (!content && !attachments.length) return;
    return {
      content,
      session: attachments,
      hasContent: !!(
        content?.text.trim() ||
        content?.records.length ||
        attachments.length ||
        content?.newChatPicks?.attachments.length
      ),
      busy:
        draftImportsPending(key) ||
        !appAtomRegistry.get(newChatReadyAtom(key)) ||
        (content?.newChat
          ? appAtomRegistry.get(creationStartedAtom(content.newChat))
          : appAtomRegistry.get(threadPendingMessageAtom(key)) !== null),
    };
  });
  return {
    count: snapshot.count,
    movable: snapshot.movable,
    finish(destination?: ProjectId) {
      snapshot.apply({
        clearEmpty: (key) => {
          if (drafts[key]?.newChat) forgetNewChatTarget(key);
        },
        keepContent: (key) => {
          const saved = drafts[key];
          if (destination === undefined && saved?.newChat) return;
          const threadId = saved?.newChat?.threadId ?? ThreadId.make(randomUUID());
          const to = `${environmentId}:${threadId}`;
          if (key !== to) {
            moveComposerDraft(key, to);
            moveDraftAttachments(key, to, environmentId);
          }
          const workspace = {
            projectId: destination ?? projectId,
            workspaceMode: null,
            baseBranch: null,
            repositories: null,
            startFromOrigin: null,
          };
          const attachments = readDraftAttachments(to);
          setNewChatTarget(
            { environmentId, threadId, ...workspace },
            {
              ...saved?.newChatPicks,
              attachments: attachments.length
                ? attachments
                : (saved?.newChatPicks?.attachments ?? []),
            },
          );
          const active = appAtomRegistry.get(newChatDraftAtom);
          if (
            active?.threadId === threadId &&
            active.environmentId === environmentId &&
            active.projectId === projectId
          ) {
            updateNewChat(workspace);
          }
        },
      });
    },
  };
}
