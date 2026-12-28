import type {
  ManagedServerProvider,
  ProviderUsageLimitsReport,
  UsageAccount,
} from "@t3tools/provider-core/server/snapshot";
import { matchesRemoteUsageAccount } from "../../remote/remoteUsage.ts";
import * as Effect from "effect/Effect";

export type ClaudeUsageSession = {
  readonly confirm: (account: UsageAccount | undefined) => Effect.Effect<void>;
  readonly report: ManagedServerProvider["applyUsageLimits"];
};

/** Each query keeps its own ACK. A later query may open before an older ACK arrives. */
export function createClaudeUsageSessions(
  snapshot: Pick<ManagedServerProvider, "getSnapshot" | "applyUsageLimits" | "confirmUsageAccount">,
) {
  let issued = 0;
  let confirmed = 0;
  return Effect.gen(function* (): Effect.fn.Return<ClaudeUsageSession> {
    const order = ++issued;
    const { auth: openedWith } = yield* snapshot.getSnapshot;
    let sourceAccount: UsageAccount | undefined;
    return {
      confirm: Effect.fn("ClaudeUsageSession.confirm")(function* (account) {
        if (sourceAccount || !snapshot.confirmUsageAccount) return;
        if (order <= confirmed) {
          const { auth } = yield* snapshot.getSnapshot;
          if (matchesRemoteUsageAccount(auth, account)) {
            sourceAccount = account;
          }
          return;
        }
        confirmed = order;
        if (!account) return;
        yield* snapshot.confirmUsageAccount(account, openedWith);
        sourceAccount = account;
      }),
      report: (update: ProviderUsageLimitsReport) =>
        sourceAccount ? snapshot.applyUsageLimits({ ...update, sourceAccount }) : Effect.void,
    };
  });
}
