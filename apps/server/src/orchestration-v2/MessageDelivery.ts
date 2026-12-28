import type {
  CommandId,
  MessageDeliveryReceipt,
  MessageId,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const RESTART_AS_NEXT_TURN_REASON = "Stopped to send a new message";

type UserItem = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;
type Destination = {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
};

function steerReceipt(item: UserItem): MessageDeliveryReceipt {
  // Dispatch can write a completed steer before the provider acknowledges it.
  const read =
    item.status === "completed" &&
    item.startedAt !== null &&
    item.completedAt !== null &&
    DateTime.toEpochMillis(item.completedAt) > DateTime.toEpochMillis(item.startedAt);
  return { delivery: "steered", read };
}

export function resolveMessageDelivery(
  target: Destination,
  stored: readonly OrchestrationV2StoredEvent[],
  projected?: { readonly run: OrchestrationV2Run; readonly turnItem: UserItem | null },
): MessageDeliveryReceipt | null {
  const events = stored
    .filter(
      ({ commandId, event }) =>
        commandId === target.commandId && event.threadId === target.threadId,
    )
    .map(({ event }) => event);
  const accepted = events.find(
    (event) => event.type === "message.updated" && event.payload.id === target.messageId,
  );
  if (stored.length && !accepted) return null;
  const runId = accepted?.type === "message.updated" ? accepted.payload.runId : projected?.run.id;
  if (!runId) return null;
  if (projected) {
    const { run, turnItem } = projected;
    if (run.threadId !== target.threadId || run.id !== runId) return null;
    if (
      turnItem &&
      (turnItem.messageId !== target.messageId ||
        turnItem.threadId !== target.threadId ||
        turnItem.runId !== runId)
    )
      return null;
    if (!turnItem && run.userMessageId !== target.messageId) return null;
  }
  const runEvent = events.find(
    (event) =>
      event.type === "run.created" &&
      event.payload.id === runId &&
      event.payload.userMessageId === target.messageId,
  );
  const run = runEvent?.type === "run.created" ? runEvent.payload : projected?.run;
  const itemEvent = events.find(
    (event) =>
      event.type === "turn-item.updated" &&
      event.payload.type === "user_message" &&
      event.payload.messageId === target.messageId &&
      event.payload.runId === runId,
  );
  const item =
    itemEvent?.type === "turn-item.updated" && itemEvent.payload.type === "user_message"
      ? itemEvent.payload
      : projected?.turnItem;
  const restarted = events.some(
    (event) =>
      (event.type === "run-attempt.created" &&
        event.payload.runId === runId &&
        event.payload.reason === "steering_restart") ||
      (event.type === "turn-item.updated" &&
        event.payload.type === "run_interrupt_request" &&
        event.payload.runId !== runId &&
        event.payload.message === RESTART_AS_NEXT_TURN_REASON &&
        runEvent !== undefined),
  );
  if (restarted) return { delivery: "restarted" };
  if (
    run?.status === "queued" ||
    item?.inputIntent === "queued_turn" ||
    item?.inputIntent === "promoted_queued_to_steer"
  )
    return { delivery: "queued" };
  if (item?.inputIntent === "turn_start" || runEvent) return { delivery: "started" };
  if (item?.inputIntent === "steer") return steerReceipt(projected?.turnItem ?? item);
  return null;
}

export function clientDispatchResult(
  result: OrchestrationV2DispatchCommandResult,
): OrchestrationV2DispatchCommandResult {
  const { sequence, delivery, read, deliveryUnconfirmed } = result;
  return {
    sequence,
    ...(delivery === undefined ? {} : { delivery }),
    ...(read === undefined ? {} : { read }),
    ...(deliveryUnconfirmed ? { deliveryUnconfirmed } : {}),
  };
}
