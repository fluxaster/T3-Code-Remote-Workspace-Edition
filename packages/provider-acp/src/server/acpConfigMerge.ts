import type { SessionConfigOption, SessionNotification } from "effect-acp/compat";

type Options = ReadonlyArray<SessionConfigOption>;

export function mergeOptions(current: Options, fields: Options): Options {
  const next = new Map(current.map((field) => [field.id, field]));
  for (const field of fields) next.set(field.id, field);
  return [...next.values()];
}

export function bufferStartupMetadata(
  current: readonly SessionNotification[],
  notification: SessionNotification,
) {
  const { sessionId, update } = notification;
  const previous = current.find(
    (item) => item.sessionId === sessionId && item.update.sessionUpdate === update.sessionUpdate,
  );
  const next =
    previous?.update.sessionUpdate === "config_option_update" &&
    update.sessionUpdate === "config_option_update"
      ? {
          ...notification,
          update: {
            ...update,
            configOptions: mergeOptions(previous.update.configOptions, update.configOptions),
          },
        }
      : notification;
  return [...current.filter((item) => item !== previous), next];
}

// One activation owns the live projection. A response for an earlier activation (even of
// the same session) must never be applied to the new projection.
export function makeConfigMerge(sessionId: string) {
  let sequence = 0;
  const received = new Map<string, number>();
  const uncertain = new Set<string>();
  const confirmed = new Set<string>();

  function merge(
    current: Options,
    incoming: Options,
    write?: {
      readonly id: string;
      readonly value: string | boolean;
      readonly since: number;
    },
  ): Options {
    const next = new Map(current.map((field) => [field.id, field]));
    const order = ++sequence;
    for (const field of incoming) {
      const id = field.id;
      const concurrent = write !== undefined && (received.get(id) ?? 0) > write.since;
      // A reply acknowledges its own field. Its incidental snapshot can predate
      // notifications delivered during the RPC, including a new model catalog.
      const previous = next.get(id);
      if (
        write &&
        id !== write.id &&
        (concurrent || (confirmed.has(id) && previous?.currentValue !== field.currentValue))
      ) {
        if (previous?.currentValue !== field.currentValue) uncertain.add(id);
        continue;
      }
      if (write && id === write.id) {
        const matches = field.currentValue === write.value;
        if (matches) confirmed.add(id);
        if (matches && (!concurrent || previous?.currentValue === field.currentValue)) {
          uncertain.delete(id);
        } else {
          uncertain.add(id);
        }
        if (!matches && concurrent) continue;
      } else if (!write) {
        confirmed.add(id);
        uncertain.delete(id);
      }
      next.set(id, field);
      received.set(id, order);
    }
    return [...next.values()];
  }

  return {
    sessionId,
    canSkip: (id: string) => !uncertain.has(id),
    notify: (current: Options, fields: Options) => merge(current, fields),
    begin(id: string, value: string | boolean) {
      uncertain.add(id);
      const since = sequence;
      return (current: Options, fields: Options) => merge(current, fields, { id, value, since });
    },
  };
}
