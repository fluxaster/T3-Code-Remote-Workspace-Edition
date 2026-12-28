import { captureRemovalDrafts } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { ProjectId } from "@t3tools/contracts";

import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { hasComposerDraftOperations } from "./composerDraftOperations";
import {
  clearComposerDraft,
  composerContextImportsAtom,
  composerDraftsAtom,
  createNewTaskDraft,
  findNewTaskDraftKeys,
  moveComposerDraftContent,
  retargetNewTaskDraft,
} from "./use-composer-drafts";

export function snapshotMobileProjectDrafts(
  member: Pick<EnvironmentProject, "environmentId" | "id">,
  threads: readonly Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId">[] = [],
) {
  const { environmentId, id: projectId } = member;
  const drafts = appAtomRegistry.get(composerDraftsAtom);
  const standalone = new Set(findNewTaskDraftKeys(drafts, { environmentId, projectId }));
  const threadKeys = threads
    .filter((thread) => thread.environmentId === environmentId && thread.projectId === projectId)
    .map((thread) => scopedThreadKey(environmentId, thread.id));
  const captured = captureRemovalDrafts([...standalone, ...threadKeys], (key) => {
    const content = appAtomRegistry.get(composerDraftsAtom)[key];
    if (!content) return;
    return {
      session: content.project,
      content,
      hasContent: !!(
        content.text.trim() ||
        content.attachments.length ||
        content.context?.records.length
      ),
      busy:
        hasComposerDraftOperations(key) ||
        appAtomRegistry.get(composerContextImportsAtom)[key] === true,
    };
  });
  return {
    ...captured,
    finish(destination?: ProjectId) {
      captured.apply({
        clearEmpty: (key) => {
          if (standalone.has(key)) clearComposerDraft(key);
        },
        keepContent: (key) => {
          if (destination === undefined && standalone.has(key)) return;
          const target = { projectId: destination ?? projectId, environmentId };
          if (standalone.has(key)) retargetNewTaskDraft(key, target);
          else moveComposerDraftContent(key, createNewTaskDraft(target));
        },
      });
    },
  };
}
