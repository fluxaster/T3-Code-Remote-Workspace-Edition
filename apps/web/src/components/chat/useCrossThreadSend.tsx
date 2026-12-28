import { useAtomValue } from "@effect/atom-react";
import {
  createCrossThreadSends,
  type CrossThreadDispatch,
  type CrossThreadReceipt,
  type CrossThreadSendScope,
} from "@t3tools/client-runtime/state/cross-thread-send";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  FORGET_SIDE_CHAT_ATTEMPT,
  SIDE_CHAT_UNCONFIRMED,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react";
import { useSyncExternalStore } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

const sendsAtom = Atom.make(() => createCrossThreadSends(() => window.sessionStorage)).pipe(
  Atom.keepAlive,
);
const emptySubscribe = () => () => {};
const emptySnapshot = () => undefined;

export function useCrossThreadSend(scope: CrossThreadSendScope | null) {
  const gt = useGT();
  const m = useMessages();
  const sends = useAtomValue(sendsAtom);
  const slot = scope && sends(scope);
  const state = useSyncExternalStore(
    slot?.subscribe ?? emptySubscribe,
    slot?.read ?? emptySnapshot,
  );
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const attempt = state?.delivery.phase === "unconfirmed" ? state.delivery : null;
  const sending = state?.sending === true;

  function report(title: string, error: unknown) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: error instanceof Error ? error.message : gt`An error occurred.`,
      }),
    );
  }

  function confirmation(receipt: CrossThreadReceipt, title: string, legacy: string) {
    switch (receipt.delivery) {
      case "started":
        return m(msg`Started in ${{ title }}`);
      case "queued":
        return m(msg`Queued in ${{ title }}`);
      case "steered":
        return m(msg`Steered the running turn in ${{ title }}`);
      case "restarted":
        return m(msg`Restarted the turn in ${{ title }}`);
      case undefined:
        return legacy;
    }
  }

  async function submit(create: () => CrossThreadDispatch, failureTitle: string) {
    if (!slot || !state || !scope) return;
    const { environmentId } = scope;
    try {
      const outcome = await slot.submit(state, create, (input) =>
        startTurn({ environmentId, input }),
      );
      if (!outcome) return;
      if (outcome.result._tag === "Failure") {
        if (outcome.confirmed) report(failureTitle, squashAtomCommandFailure(outcome.result));
        return;
      }
      return outcome.confirmed ? outcome.receipt : undefined;
    } catch (error) {
      report(failureTitle, error);
    }
  }

  async function forget() {
    if (!attempt || !slot) return;
    const confirmed = await requestConfirmDialog(
      `${m(FORGET_SIDE_CHAT_ATTEMPT)}\n${m(SIDE_CHAT_UNCONFIRMED)}`,
      { variant: "destructive" },
    );
    if (confirmed) slot.abandon(attempt.input.commandId);
  }

  return {
    sending,
    submit,
    confirmation,
    text: state?.text ?? "",
    edit: (text: string) => slot?.edit(text),
    retry: attempt !== null && !sending,
    notice:
      attempt && !sending ? (
        <div
          role="status"
          className="flex items-center gap-2 px-2 py-1 text-2xs text-muted-foreground"
        >
          <span className="min-w-0 flex-1">{m(SIDE_CHAT_UNCONFIRMED)}</span>
          <Button variant="outline" size="micro" onClick={() => void forget()}>
            <T>Discard</T>
          </Button>
        </div>
      ) : null,
  };
}
