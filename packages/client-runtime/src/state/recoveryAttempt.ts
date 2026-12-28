import { CommandId, MessageId, type ThreadRecoveryAction } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { messageCommandOutcome, type AtomCommandResult } from "./runtime.ts";

const RecoveryIds = Schema.fromJsonString(
  Schema.Struct({ commandId: CommandId, messageId: MessageId }),
);
type Ids = typeof RecoveryIds.Type;
const encode = Schema.encodeSync(RecoveryIds);
const decode = Schema.decodeSync(RecoveryIds);

export async function performRecovery<A, E>(options: {
  readonly routeThreadKey: string;
  readonly sourceKey: string;
  readonly action: ThreadRecoveryAction;
  readonly sendInFlight: { current: boolean };
  readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  readonly allocate: () => Ids;
  readonly dispatch: (ids: Ids) => Promise<AtomCommandResult<A, E>>;
}) {
  const { sendInFlight, storage } = options;
  if (sendInFlight.current) return null;
  sendInFlight.current = true;
  try {
    const key =
      "t3code.recovery.v1." +
      JSON.stringify([options.routeThreadKey, options.sourceKey, options.action]);
    const saved = storage.getItem(key);
    const ids = saved === null ? options.allocate() : decode(saved);
    const serialized = encode(ids);
    if (saved === null) storage.setItem(key, serialized);
    const result = await options.dispatch(ids);
    const { confirmed } = messageCommandOutcome(result, ids.commandId, saved !== null);
    if (confirmed && storage.getItem(key) === serialized) storage.removeItem(key);
    return { result, confirmed };
  } finally {
    sendInFlight.current = false;
  }
}
