import { CommandId, type EnvironmentId, type ThreadRecoveryAction } from "@t3tools/contracts";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import { performRecovery } from "@t3tools/client-runtime/state/recovery-attempt";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { recoveryTarget, resolveThreadRecoveryPlan } from "@t3tools/shared/threadRecovery";
import * as DateTime from "effect/DateTime";
import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { newMessageId, randomUUID } from "~/lib/utils";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { toastManager } from "../ui/toast";
import { draftSendState } from "./chatViewSend";

export interface ThreadRecoveryInput {
  readonly routeThreadKey: string;
  readonly projection: ThreadStructure;
  readonly canOperateThread: boolean;
  readonly offline: boolean;
  readonly reconnectEnvironment: (id: EnvironmentId) => Promise<void>;
  readonly available: boolean;
  readonly busy: boolean;
}

const failures = {
  retry: msg("Could not retry this turn."),
  continue: msg("Could not continue this turn."),
  reconnect: msg("Could not reconnect the session."),
};

export function useThreadRecovery(
  input: ThreadRecoveryInput,
  environmentId: EnvironmentId,
  error: string,
  onRecovered: () => void,
) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const m = useMessages();
  const [pending, setPending] = useState<ThreadRecoveryAction | null>(null);
  const start = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const reconnect = useOrchestrationCommand(threadEnvironment.reconnectSession, {
    reportFailure: false,
  });
  const { projection, routeThreadKey, offline } = input;
  const { thread } = projection;
  const plan = resolveThreadRecoveryPlan(projection);
  const { provider, failure, sourceKey, sourceRunId } = plan;
  if (
    !failure ||
    failure.failure.message !== error ||
    !sourceKey ||
    !sourceRunId ||
    failure.failure.class === "usage_limit"
  )
    return null;
  const disabledReason = offline
    ? null
    : !input.available
      ? gt`Update the server to use this action.`
      : !input.canOperateThread
        ? gt`This session is read-only.`
        : projection.runtimeRequests.some((request) => request.status === "pending")
          ? gt`Resolve the pending request first.`
          : input.busy || plan.blockedReason
            ? m(msg("Working"))
            : null;
  const primary = offline ? ("reconnect" as const) : plan.primary;
  const secondary = !offline && plan.reconnectAvailable && primary !== "reconnect";
  const details = [
    [provider?.driver, thread.modelSelection.instanceId, thread.modelSelection.model]
      .filter(Boolean)
      .join(" · "),
    DateTime.formatIso(failure.updatedAt),
    failure.failure.code,
    error,
  ]
    .filter(Boolean)
    .join("\n");

  const run = async (action: ThreadRecoveryAction) => {
    if (pending || disabledReason || (action !== primary && !(action === "reconnect" && secondary)))
      return;
    const { sendInFlight } = draftSendState(routeThreadKey);
    if (sendInFlight.current) return;
    setPending(action);
    const execute = async () => {
      if (offline) {
        await input.reconnectEnvironment(environmentId);
        return;
      }
      const target = recoveryTarget(plan, action);
      if (target === null) return;
      const attempt = {
        action,
        routeThreadKey,
        sourceKey,
        sendInFlight,
        storage: ownerWindow.sessionStorage,
        allocate: () => ({ commandId: CommandId.make(randomUUID()), messageId: newMessageId() }),
      };
      const outcome =
        target.action === "reconnect"
          ? await performRecovery({
              ...attempt,
              dispatch: ({ commandId }) =>
                reconnect({
                  environmentId,
                  input: { ...target.input, threadId: thread.id, commandId },
                }),
            })
          : await performRecovery({
              ...attempt,
              dispatch: ({ commandId, messageId }) =>
                start({
                  environmentId,
                  input: {
                    commandId,
                    threadId: thread.id,
                    dispatchMode: "start",
                    ...target.input,
                    expectedProjectId: thread.projectId,
                    expectedWorktreePath: thread.worktreePath,
                    modelSelection: thread.modelSelection,
                    interactionMode: thread.interactionMode,
                    runtimeMode: thread.runtimeMode,
                    message: { messageId, role: "user", text: "", attachments: [] },
                  },
                }),
            });
      if (!outcome) return;
      const { result, confirmed } = outcome;
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result))
          toastManager.add({
            type: "error",
            title: m(failures[action]),
            ...(!confirmed && action !== "reconnect"
              ? {
                  description: gt`Delivery is unconfirmed. The original message may still arrive.`,
                }
              : {}),
          });
        return;
      }
      if (action === "reconnect") {
        const status = "status" in result.value ? result.value.status : undefined;
        if (status === "deferred") {
          toastManager.add({
            type: "info",
            title: gt`The session will reconnect on your next message.`,
          });
          return;
        }
        if (status !== "connected") {
          toastManager.add({ type: "error", title: m(failures.reconnect) });
          return;
        }
        toastManager.add({ type: "success", title: gt`Session reconnected.` });
      }
      onRecovered();
    };
    await execute()
      .catch((cause: unknown) => {
        toastManager.add({
          type: "error",
          title: m(failures[action]),
          ...(cause instanceof Error ? { description: cause.message } : {}),
        });
      })
      .finally(() => setPending(null));
  };
  return { plan, details, disabledReason, primary, secondary, pending, offline, run };
}

export type ThreadRecoveryController = NonNullable<ReturnType<typeof useThreadRecovery>>;
