import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { AssistantCitation, ScopedThreadRef } from "@t3tools/contracts";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { useGT } from "gt-react";
import { useImperativeHandle } from "react";

import { formatAssistantCitationForComposer } from "../../composer-logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { resolveSideChatTab, toggleExistingSideChat } from "../../lib/sideChatPane";
import type { ThreadRightPanelState } from "../../rightPanelStore";
import { useSideChatCommand } from "../../sideChatCommandContext";
import { useSideChatShells } from "../../state/entities";
import { useSideChat } from "./useSideChat";

export interface SideChatToggleController {
  readonly active: boolean;
  readonly pending: boolean;
  readonly disabledReason: string | null;
  readonly toggle: () => void;
}

export function useSideChatToggle(input: {
  readonly parent: ScopedThreadRef | null;
  readonly panel: ThreadRightPanelState;
  readonly embedded: boolean;
  readonly background: boolean;
  readonly poppedOut: boolean;
  readonly canOperate: boolean;
  readonly sideChat: boolean;
  readonly subagent: boolean;
  readonly ready: boolean;
  readonly supported: boolean;
  readonly serverThread: boolean;
  readonly worktreePath: string | null;
  readonly runs: ThreadStructure["runs"];
  readonly readSettings: Parameters<typeof useSideChat>[0]["readSettings"];
  readonly onError: (message: string) => void;
}) {
  const gt = useGT();
  const { embedded, poppedOut, parent, panel } = input;
  const offered =
    !embedded &&
    !poppedOut &&
    input.canOperate &&
    !input.sideChat &&
    !input.subagent &&
    input.supported;
  const threadRef = offered && input.serverThread ? parent : null;
  const sideChat = useSideChat({
    threadRef,
    readSettings: input.readSettings,
    onError: input.onError,
  });
  const children = useSideChatShells(embedded ? null : parent);
  const tab = resolveSideChatTab(parent, panel, children);
  const active = tab !== null && panel.isOpen && tab.id === panel.activeSurfaceId;
  const reason = input.sideChat
    ? gt`Side chats cannot start side chats.`
    : input.subagent
      ? gt`Subagent threads cannot start side chats.`
      : !input.ready
        ? gt`Side chats are not ready yet. Try again in a moment.`
        : !input.supported
          ? gt`Update this environment's T3 Code server to use side chats.`
          : poppedOut
            ? gt`Return to the main window to start a side chat.`
            : !input.serverThread
              ? gt`Side chats start after the first message.`
              : !input.canOperate
                ? gt`This session is read-only.`
                : orchestrationV2WorktreePending(input.worktreePath, input.runs)
                  ? gt`Available once the thread's worktree is set up.`
                  : null;
  const disabledReason = tab && !poppedOut ? null : reason;
  const toggle = useStableCallback(() => {
    if (!parent || embedded || poppedOut || sideChat.pending) return;
    if (disabledReason) {
      input.onError(disabledReason);
      return;
    }
    if (tab) toggleExistingSideChat(parent, tab);
    else void sideChat.open();
  });
  const command = useSideChatCommand();
  const key = parent ? scopedThreadKey(parent) : null;
  useImperativeHandle(
    embedded || poppedOut || input.background ? null : command,
    () => ({ threadKey: key, toggle }),
    [key, toggle],
  );
  const openSideChatStable = useStableCallback(() => void sideChat.open());
  const askInSideChatStable = useStableCallback((citation: AssistantCitation) =>
    sideChat.openDraft(formatAssistantCitationForComposer(citation)),
  );
  return {
    sideChat,
    sideChatsOffered: offered,
    sideChatDisabledReason: reason,
    openSideChatStable,
    askInSideChatStable,
    controller:
      !embedded && !poppedOut && !input.sideChat && !input.subagent
        ? { active, pending: sideChat.pending, disabledReason, toggle }
        : null,
  };
}
