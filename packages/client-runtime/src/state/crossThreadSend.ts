import {
  CommandId,
  type EnvironmentId,
  MessageId,
  MessageDeliveryReceipt,
  OrchestrationMessageContext,
  OrchestrationV2DispatchExpectations,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { messageCommandOutcome, type AtomCommandResult } from "./runtime.ts";

const isMessageReceipt = Schema.is(MessageDeliveryReceipt);
export type CrossThreadReceipt = { readonly cleared: boolean } & Partial<MessageDeliveryReceipt>;

const CrossThreadDispatch = Schema.Struct({
  ...OrchestrationV2DispatchExpectations.fields,
  expectedProjectId: ProjectId,
  expectedWorktreePath: Schema.NullOr(Schema.String),
  commandId: CommandId,
  senderThreadId: ThreadId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Tuple([]),
    context: OrchestrationMessageContext,
  }),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  createdAt: Schema.String,
  dispatchMode: Schema.Literal("auto"),
});
export type CrossThreadDispatch = typeof CrossThreadDispatch.Type;

const Entry = Schema.fromJsonString(
  Schema.Struct({
    text: Schema.String,
    version: Schema.Number,
    delivery: Schema.Union([
      Schema.Struct({ phase: Schema.Literal("draft") }),
      Schema.Struct({
        phase: Schema.Literal("unconfirmed"),
        input: CrossThreadDispatch,
        inputVersion: Schema.Number,
      }),
      Schema.Struct({
        phase: Schema.Literals(["accepted", "rejected", "abandoned"]),
        commandId: CommandId,
        messageId: MessageId,
      }),
    ]),
  }),
);
type Entry = typeof Entry.Type;
const decode = Schema.decodeSync(Entry);
const encode = Schema.encodeSync(Entry);

export interface CrossThreadSendScope {
  readonly environmentId: EnvironmentId;
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly form: "report" | "child" | { readonly forwardedMessageId: MessageId };
}

interface SendStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

function makeSlot(scope: CrossThreadSendScope, storage: SendStorage, key: string) {
  function validate(input: CrossThreadDispatch) {
    if (input.threadId !== scope.targetThreadId || input.senderThreadId !== scope.sourceThreadId) {
      throw new Error("Cross-thread delivery scope mismatch.");
    }
  }
  const saved = storage.getItem(key);
  let entry: Entry =
    saved === null ? { text: "", version: 0, delivery: { phase: "draft" } } : decode(saved);
  if (entry.delivery.phase === "unconfirmed") validate(entry.delivery.input);
  let active: CommandId | null = null;
  let snapshot = { ...entry, sending: false };
  const listeners = new Set<() => void>();
  function publish() {
    snapshot = { ...entry, sending: active !== null };
    for (const listener of listeners) listener();
  }
  function save(next: Entry) {
    storage.setItem(key, encode(next));
    entry = next;
    publish();
  }
  function edit(text: string) {
    if (text === entry.text) return;
    save({
      version: entry.version + 1,
      text,
      delivery: entry.delivery.phase === "unconfirmed" ? entry.delivery : { phase: "draft" },
    });
  }
  function abandon(commandId: CommandId) {
    const { delivery } = entry;
    if (active || delivery.phase !== "unconfirmed" || delivery.input.commandId !== commandId)
      return;
    save({
      ...entry,
      delivery: { phase: "abandoned", commandId, messageId: delivery.input.message.messageId },
    });
  }

  async function submit<A, E>(
    observed: typeof snapshot,
    create: () => CrossThreadDispatch,
    dispatch: (input: CrossThreadDispatch) => Promise<AtomCommandResult<A, E>>,
  ) {
    if (active !== null || observed !== snapshot) return;
    const retry = entry.delivery.phase === "unconfirmed";
    const pending =
      entry.delivery.phase === "unconfirmed"
        ? entry.delivery
        : { phase: "unconfirmed" as const, input: create(), inputVersion: entry.version };
    const { input, inputVersion } = pending;
    validate(input);
    active = input.commandId;
    try {
      // Persist before handing control to the socket. A reload can race the very first send.
      save({ ...entry, delivery: pending });
      const result = await dispatch(input);
      const { confirmed, rejected } = messageCommandOutcome(result, input.commandId, retry);
      const matches =
        entry.delivery.phase === "unconfirmed" &&
        entry.delivery.input.threadId === input.threadId &&
        entry.delivery.input.commandId === input.commandId;
      const cleared = matches && result._tag === "Success" && entry.version === inputVersion;
      if (matches && confirmed) {
        save({
          text: cleared ? "" : entry.text,
          version: cleared ? entry.version + 1 : entry.version,
          delivery:
            result._tag === "Failure" && !rejected
              ? { phase: "draft" }
              : {
                  phase: result._tag === "Success" ? "accepted" : "rejected",
                  commandId: input.commandId,
                  messageId: input.message.messageId,
                },
        });
      }
      const value = result._tag === "Success" ? result.value : undefined;
      const receipt: CrossThreadReceipt = isMessageReceipt(value)
        ? {
            cleared,
            delivery: value.delivery,
            ...(value.read === undefined ? {} : { read: value.read }),
          }
        : { cleared };
      return { result, cleared, confirmed, receipt };
    } finally {
      if (active === input.commandId) {
        active = null;
        publish();
      }
    }
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => snapshot,
    edit,
    abandon,
    submit,
  };
}

export function createCrossThreadSends(storage: () => SendStorage) {
  const slots = new Map<string, ReturnType<typeof makeSlot>>();
  return (scope: CrossThreadSendScope) => {
    const key =
      "t3code.cross-thread.v1." +
      JSON.stringify([scope.environmentId, scope.sourceThreadId, scope.targetThreadId, scope.form]);
    let slot = slots.get(key);
    if (!slot) {
      slot = makeSlot(scope, storage(), key);
      slots.set(key, slot);
    }
    return slot;
  };
}
