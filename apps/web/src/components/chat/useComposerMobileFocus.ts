import { useEffect, useRef, type RefObject } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { isInsideRestingComposerControlScope } from "./composerEventScope";

export function useComposerMobileFocus(input: {
  readonly mobile: boolean;
  readonly editor: RefObject<{ focusAtEnd: () => void } | null>;
  readonly form: RefObject<HTMLFormElement | null>;
  readonly surface: RefObject<HTMLDivElement | null>;
  readonly setFocused: (focused: boolean) => void;
  readonly pendingQuestion: string | null;
}) {
  const owner = useOwnerWindow();
  const blur = useRef<number | null>(null);
  const expand = useRef<number | null>(null);
  const cancelBlur = useStableCallback(() => {
    if (blur.current !== null) owner.cancelAnimationFrame(blur.current);
    blur.current = null;
  });
  const focusControls = useStableCallback(() => {
    cancelBlur();
    input.setFocused(true);
  });
  const expandMobileComposer = useStableCallback(() => {
    focusControls();
    if (expand.current !== null) owner.cancelAnimationFrame(expand.current);
    expand.current = owner.requestAnimationFrame(() => {
      input.editor.current?.focusAtEnd();
      expand.current = owner.requestAnimationFrame(() => {
        expand.current = null;
      });
    });
  });
  const scheduleComposerCollapseCheck = useStableCallback(() => {
    if (!input.mobile || expand.current !== null) return;
    cancelBlur();
    blur.current = owner.requestAnimationFrame(() => {
      blur.current = null;
      if (expand.current !== null) return;
      const active = owner.document.activeElement;
      if (isInsideRestingComposerControlScope(active)) return;
      if (
        active &&
        (input.surface.current?.contains(active) || input.form.current?.contains(active))
      )
        return;
      input.setFocused(false);
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A dismissed question can unmount focused controls without firing blur.
  useEffect(() => {
    if (input.pendingQuestion === null) scheduleComposerCollapseCheck();
  }, [input.pendingQuestion, scheduleComposerCollapseCheck]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Animation frames belong to the window that scheduled them.
  useEffect(
    () => () => {
      if (blur.current !== null) owner.cancelAnimationFrame(blur.current);
      if (expand.current !== null) owner.cancelAnimationFrame(expand.current);
      blur.current = null;
      expand.current = null;
    },
    [owner],
  );
  return { expandMobileComposer, scheduleComposerCollapseCheck, cancelBlur, focusControls };
}
