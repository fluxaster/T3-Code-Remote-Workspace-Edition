import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { canReceiveCrossThreadMessage } from "@t3tools/client-runtime/state/cross-thread-targets";
import {
  peerTaskActions,
  stillOwnsSubagentTask,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  AuthOrchestrationOperateScope,
  type OrchestrationV2Subagent,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, SquareIcon } from "lucide-react";
import { useState } from "react";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

export function PeerTaskActions({
  task,
  shell,
  owner,
  connected,
  open,
  title,
}: {
  task: OrchestrationV2Subagent & {
    remoteChild: NonNullable<OrchestrationV2Subagent["remoteChild"]>;
  };
  shell: EnvironmentThreadShell | null;
  owner: ScopedThreadRef;
  connected: boolean;
  open: () => void;
  title: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const [stopping, setStopping] = useState(false);
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const loadTask = useAtomQueryRunner(orchestrationEnvironment.threadTaskProjection, {
    refresh: true,
    reportFailure: false,
  });
  const peer = task.remoteChild;
  const canOperate = useEnvironmentScope(peer.environmentId, AuthOrchestrationOperateScope);
  const { canTakeOver, stop } = peerTaskActions(task, owner, {
    connected,
    canOperate,
    activeRunId: shell?.source?.activeRunId,
    writable: !!shell?.source && canReceiveCrossThreadMessage(shell),
  });
  const stopTask = async () => {
    if (!stop || stopping) return;
    setStopping(true);
    const failed = (error?: unknown) => {
      const description = errorDisplayMessage(error, m);
      toastManager.add({
        type: "error",
        title: gt`Could not stop subagent`,
        ...(description ? { description } : {}),
      });
    };
    const runStop = async () => {
      const parent = await loadTask({
        environmentId: owner.environmentId,
        input: { threadId: owner.threadId, subagentId: task.id },
      });
      if (parent._tag === "Failure") return failed(squashAtomCommandFailure(parent));
      const live = parent.value.subagents.find((item) => item.id === task.id);
      if (!stillOwnsSubagentTask(task, live)) return failed();
      const result = await interrupt(stop);
      if (result._tag === "Failure") failed(squashAtomCommandFailure(result));
    };
    await runStop().finally(() => {
      setStopping(false);
    });
  };
  const label = canTakeOver ? gt`Resume thread` : gt`Open source session`;
  return (
    <>
      {stop && (
        <SharedTooltipTrigger
          label={gt`Stop subagent ${{ threadTitle: title }}`}
          render={
            <Button
              data-subagent-action=""
              size="icon-micro"
              variant="ghost"
              disabled={stopping}
              aria-label={gt`Stop subagent ${{ threadTitle: title }}`}
              onClick={() => void stopTask()}
            />
          }
        >
          {stopping ? (
            <Spinner size="xs" />
          ) : (
            <SquareIcon className="size-3 fill-current text-destructive" />
          )}
        </SharedTooltipTrigger>
      )}
      <SharedTooltipTrigger
        label={label}
        render={
          <Button
            data-subagent-action=""
            size="icon-micro"
            variant="ghost"
            aria-label={label}
            onClick={open}
          />
        }
      >
        <ArrowUpRightIcon className="size-3.5" />
      </SharedTooltipTrigger>
    </>
  );
}
