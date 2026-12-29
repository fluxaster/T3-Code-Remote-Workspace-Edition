import {
  type EnvironmentId,
  type OrchestrationV2RemoteTaskChild,
  OrchestrationV2RunStatus,
  type OrchestratorMcpThreadInterruptResult,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { isTerminalRunStatus } from "../orchestration-v2/ThreadManagementService.ts";
import { peerFailure } from "./PeerErrorMapper.ts";
import type * as PeerForwarding from "./PeerForwarding.ts";

const isRunStatus = Schema.is(OrchestrationV2RunStatus);
export const isTerminal = (status: string) => isRunStatus(status) && isTerminalRunStatus(status);

export const followScope = (
  hereId: EnvironmentId,
  parent: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
  remote: OrchestrationV2RemoteTaskChild,
): McpThreadInvocationScope => ({
  environmentId: hereId,
  requestNamespace: `remote-task:${parent.threadId}`,
  thread: {
    threadId: parent.threadId,
    providerSessionId: `remote-task:${remote.threadId}`,
    providerInstanceId: parent.providerInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const unconfirmed = peerFailure(
  "The linked environment has not confirmed that the run stopped.",
  "STOP_UNCONFIRMED",
  "stop",
  "unknown",
  true,
);

export const stopRemote = Effect.fn("RemoteDelegation.stopRemote")(function* (
  forwarding: PeerForwarding.PeerForwarding["Service"],
  scope: McpThreadInvocationScope,
  remote: OrchestrationV2RemoteTaskChild,
  key: string,
  options: {
    reason?: string | undefined;
    wholeThread?: boolean;
    activeRunIds?: readonly RunId[];
    retry?: boolean;
  } = {},
) {
  const { environmentId, threadId } = remote;
  const runId = options.activeRunIds?.[0] ?? remote.runId;
  const read = () =>
    forwarding.readThread(scope, environmentId, { threadId, limit: 1, runLimit: 50 });
  let runScoped = false;
  if (!options.wholeThread && runId !== undefined) {
    const current = yield* read();
    if (current.thread.threadId !== threadId) return yield* unconfirmed;
    const own = current.recentRuns.find((run) => run.runId === runId);
    // A retry may find that a prior stop succeeded and another task now runs here.
    if (
      own !== undefined &&
      isTerminal(own.status) &&
      (options.retry || current.thread.activeRunId !== null)
    )
      return;
    runScoped =
      own?.status === "queued" ||
      (current.thread.activeRunId !== runId &&
        (own === undefined || current.thread.activeRunId !== null));
  }
  const stop = Effect.fn("RemoteDelegation.stop")(function* (target: RunId | undefined) {
    const receipt: OrchestratorMcpThreadInterruptResult = yield* forwarding.interruptThread(
      scope,
      environmentId,
      {
        threadId,
        ...(target === undefined ? { stop: true } : { runId: target }),
        ...(options.reason === undefined ? {} : { reason: options.reason }),
        clientRequestId: `${key}:${threadId}${target === undefined ? "" : `:${target}`}`,
      },
    );
    if (
      receipt.threadId !== threadId ||
      (target !== undefined && receipt.runId !== null && receipt.runId !== target)
    )
      return yield* unconfirmed;
    if (receipt.status === "no_active_run" && receipt.runId === null && target === undefined)
      return;
    if (isTerminal(receipt.status) && (target ?? runId) === receipt.runId) return;
    // interrupt_requested acknowledges the command, not the provider's exit.
    const current = yield* read();
    const stopped = target ?? runId ?? receipt.runId;
    if (
      current.thread.threadId !== threadId ||
      (target === undefined && current.thread.activeRunId !== null) ||
      (stopped !== null &&
        !current.recentRuns.some((run) => run.runId === stopped && isTerminal(run.status)))
    ) {
      return yield* unconfirmed;
    }
  });
  return yield* stop(runScoped ? runId : undefined);
});
