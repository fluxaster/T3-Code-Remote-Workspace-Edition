import type { ComposerHandleRef } from "../../composerHandleContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { isModelPickerOpen } from "../../modelPickerVisibility";

// Kept out of ChatView: a compiler-memoized closure there pins its render's scope, which pins the
// previous render's, so every thread copy ChatView showed stayed alive until it unmounted.
export function useComposerFocus(composerRef: ComposerHandleRef) {
  const view = useOwnerWindow();
  const focusComposer = useStableCallback(() => {
    composerRef.current?.focusAtEnd();
  });
  const scheduleComposerFocus = useStableCallback(() => {
    view.requestAnimationFrame(() => {
      // The model picker and workspace project picker keep focus while open.
      if (
        !isModelPickerOpen(view.document) &&
        !view.document.querySelector(
          "[data-workspace-project-picker-menu], [data-composer-context-popover]",
        )
      ) {
        focusComposer();
      }
    });
  });
  return { focusComposer, scheduleComposerFocus };
}
