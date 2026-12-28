import { isCompactionCommandMessage, type ModelSelection, type RunId } from "@t3tools/contracts";
import type { ThreadStructureTurnItem } from "./models.ts";
import { modelSelectionsEqual } from "@t3tools/shared/model";

export type CompactBlockedReason =
  | "empty"
  | "busy"
  | "pending-request"
  | "unavailable"
  | "read-only"
  | "workspace"
  | "offline"
  | "model-transition"
  | "server-version";

export type CompactAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: CompactBlockedReason };

export function compactionAvailability(input: {
  readonly canOperate: boolean;
  readonly hasConversation: boolean;
  readonly supported: boolean;
  readonly unavailable: boolean;
  readonly workspaceReady: boolean;
  readonly blocked: boolean;
  readonly pendingRequest: boolean;
  readonly idle: boolean;
  readonly supportsRequireIdle: boolean;
  readonly switchingContext: boolean;
  readonly activeModel: ModelSelection | null | undefined;
  readonly selectedModel: ModelSelection | null | undefined;
}) {
  function disabled(reason: CompactBlockedReason): CompactAvailability {
    return { available: false, reason };
  }
  function common(): CompactAvailability {
    if (input.unavailable) return disabled("offline");
    if (!input.canOperate) return disabled("read-only");
    if (!input.hasConversation) return disabled("empty");
    if (!input.workspaceReady) return disabled("workspace");
    if (input.pendingRequest) return disabled("pending-request");
    if (input.blocked) return disabled("busy");
    if (!input.supported) return disabled("unavailable");
    return { available: true };
  }
  const command = common();
  function immediate(): CompactAvailability {
    if (!command.available) return command;
    if (!input.idle) return disabled("busy");
    if (
      input.switchingContext ||
      (input.selectedModel &&
        input.activeModel &&
        !modelSelectionsEqual(input.selectedModel, input.activeModel))
    )
      return disabled("model-transition");
    if (!input.supportsRequireIdle) return disabled("server-version");
    return command;
  }
  return { command, immediate: immediate() };
}

export function deriveCompactionActivity(input: {
  readonly visibleItems: ReadonlyArray<{ readonly item: ThreadStructureTurnItem }>;
  readonly latestRunId: RunId | undefined;
  readonly activeRunId: RunId | null | undefined;
  readonly settled: boolean;
  readonly optimisticCommand: boolean;
  readonly working: boolean;
}) {
  const { visibleItems, latestRunId, activeRunId } = input;
  const latestUserItem = visibleItems.findLast(({ item }) => item.type === "user_message")?.item;
  const requested =
    input.optimisticCommand ||
    (latestUserItem?.type === "user_message" &&
      latestUserItem.runId === latestRunId &&
      !input.settled &&
      isCompactionCommandMessage({ ...latestUserItem, role: "user" }));
  let ended = false;
  let compactionRunning = false;
  for (const { item } of visibleItems) {
    if (item.type !== "compaction") continue;
    if (item.runId != null && item.runId === activeRunId && item.status === "running") {
      compactionRunning = true;
    }
    if (
      item.runId === latestRunId &&
      (item.status === "completed" ||
        item.status === "failed" ||
        item.status === "cancelled" ||
        item.status === "interrupted")
    )
      ended = true;
  }
  const compactCommandIsActive = requested && !ended;
  return {
    compactCommandIsActive,
    compactionRunning,
    isCompacting: input.working && (compactCommandIsActive || compactionRunning),
  };
}
