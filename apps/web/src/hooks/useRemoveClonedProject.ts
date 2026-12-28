import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useRouter } from "@tanstack/react-router";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { useMessages, msg } from "gt-react";

import { useComposerDraftStore } from "../composerDraftStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { planWebDraftRemoval } from "../lib/projectDraftRemoval";
import { readLocalApi } from "../localApi";
import { waitForProjectRemoval } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../components/ui/toast";

export function useRemoveClonedProject() {
  const m = useMessages();
  const router = useRouter();
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });

  return async (projectRef: ScopedProjectRef) => {
    const drafts = planWebDraftRemoval(projectRef, [], {
      draft: m(msg("Unsent draft")),
      scratch: m(msg("No project")),
    });
    if (
      drafts.count > 0 &&
      !(await readLocalApi()?.dialogs.confirm(drafts.summarize(m(msg("Remove project"))), {
        variant: "destructive",
      }))
    )
      return false;
    const finishDrafts = await drafts.prepare();
    if (!finishDrafts) return false;
    const result = await deleteProject({
      environmentId: projectRef.environmentId,
      // Leave deletion unforced so a thread created since the failed clone cannot be silently deleted.
      input: { projectId: projectRef.projectId },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to remove project")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
      return false;
    }
    await waitForProjectRemoval(projectRef);
    // Re-read the route after deletion; the user may have left this project.
    const routeParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    const routeTarget = resolveThreadRouteTarget(routeParams);
    finishDrafts();
    if (
      routeTarget?.kind === "draft" &&
      !useComposerDraftStore.getState().getDraftSession(routeTarget.draftId)
    ) {
      void router.navigate({ to: "/", replace: true });
    }
    return true;
  };
}
