import { refreshLimitsVisit, usageLimitsRefreshPolicyAtom } from "./usageLimitsRefreshPolicy.ts";
import {
  UsageProviderKind,
  EnvironmentId,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { errorDisplayMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { executeAtomQuery, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** The Usage tab asks each environment with that environment's configured model filter. */
export function usageSummaryInput(
  input: UsageSummaryInput,
  modelFilter: UsageModelFilter | undefined,
): UsageSummaryInput {
  return modelFilter === undefined ? input : { ...input, modelFilter };
}

export function withoutUsageProviders<E extends { readonly summary: UsageSummary | null }>(
  environments: readonly E[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly E[] {
  if (hiddenProviders.size === 0) return environments;
  return environments.map((environment) =>
    environment.summary === null
      ? environment
      : {
          ...environment,
          summary: {
            ...environment.summary,
            buckets: environment.summary.buckets.filter(
              (bucket) => !hiddenProviders.has(bucket.provider),
            ),
            sources: environment.summary.sources.filter(
              (source) => !hiddenProviders.has(source.fingerprint.provider),
            ),
          },
        },
  );
}

export function toggleUsageProvider(
  hidden: ReadonlySet<UsageProviderKind>,
  provider: UsageProviderKind | null,
) {
  if (provider === null) return new Set(hidden.size === 0 ? UsageProviderKind.literals : []);
  const next = new Set(hidden);
  if (next.has(provider)) next.delete(provider);
  else next.add(provider);
  return next;
}

/** The server's reason a reset credit could not be used, or a generic line when it gave none. */
export function resetCreditFailureText(
  result: { readonly cause: Cause.Cause<unknown> },
  resolve: M = mSource,
): string {
  // Squashing an interrupt-only cause invents Effect's own "All fibers interrupted" text.
  const failed = Cause.hasFails(result.cause) || Cause.hasDies(result.cause);
  return (
    (failed ? errorDisplayMessage(squashAtomCommandFailure(result), resolve) : null) ??
    resolve(msg("Could not use the reset credit."))
  );
}

/** One key per environment selection; JSON keeps an id containing a comma whole. */
export function environmentIdsKey(environmentIds: Iterable<EnvironmentId>): string {
  const sorted = [...environmentIds].sort();
  return sorted.length === 0 ? "" : JSON.stringify(sorted);
}

export function createLimitsRefreshAtoms(
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "refreshProviders" | "configValueAtom"
  >,
) {
  const failure = Atom.family((id: EnvironmentId) =>
    Atom.make(false).pipe(Atom.withLabel(`limits-refresh-failed:${id}`)),
  );
  const latest = Atom.family((_id: EnvironmentId) =>
    Atom.make(() => ({ request: 0 })).pipe(Atom.keepAlive),
  );
  async function refreshEnvironmentLimits(
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    options: { readonly automatic?: boolean } = {},
  ) {
    const config = registry.get(server.configValueAtom(environmentId));
    const version = registry.get(latest(environmentId));
    let current: number | undefined;
    const result = await refreshLimitsVisit(
      registry.get(usageLimitsRefreshPolicyAtom),
      (target) => {
        current ??= ++version.request;
        return runAtomCommand(registry, server.refreshProviders, target, { reportFailure: false });
      },
      {
        environmentId,
        connected: true,
        settings: config?.settings,
        providers: config?.providers ?? [],
        readConfig: () => registry.get(server.configValueAtom(environmentId)),
      },
      options.automatic === true,
    );
    if (result !== undefined && version.request === current)
      registry.set(failure(environmentId), !result);
  }

  const automatic = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      void refreshEnvironmentLimits(get.registry, environmentId, { automatic: true });
    }).pipe(Atom.withLabel(`limits-auto-refresh:${environmentId}`)),
  );
  const split = (key: string) =>
    key === "" ? [] : (JSON.parse(key) as string[]).map((id) => EnvironmentId.make(id));
  const limitsAutoRefreshSetAtom = Atom.family((ids: string) =>
    Atom.make((get) => {
      for (const id of split(ids)) get(automatic(id));
    }),
  );
  const limitsRefreshFailuresAtom = Atom.family((ids: string) =>
    Atom.make((get) => split(ids).filter((id) => get(failure(id)))),
  );
  return { refreshEnvironmentLimits, limitsAutoRefreshSetAtom, limitsRefreshFailuresAtom };
}

/**
 * Rescans the window in each environment after asking it for new rates. Reads of that window
 * wait for the rates, so a view mounted meanwhile neither asks early nor reuses a recent scan.
 */
export async function refreshUsage({
  registry,
  server,
  presentations,
  environmentIds,
  input,
}: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "usageSummary" | "holdUsageSummary" | "refreshUsageRates" | "usageModelFilterAtom"
  >;
  presentations: {
    readonly presentationAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<Pick<EnvironmentPresentation, "connection"> | null>;
  };
  environmentIds: readonly EnvironmentId[];
  input: UsageSummaryInput;
}): Promise<void> {
  await Promise.all(
    environmentIds.map((environmentId) => {
      const target = {
        environmentId,
        input: usageSummaryInput(input, registry.get(server.usageModelFilterAtom(environmentId))),
      };
      return server.holdUsageSummary(registry, target, async (ready) => {
        const query = server.usageSummary(target);
        const presentation = presentations.presentationAtom(environmentId);
        const controller = new AbortController();
        const abortWhenDisconnected = () => {
          if (registry.get(presentation)?.connection.phase !== "connected") controller.abort();
        };
        const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
        abortWhenDisconnected();
        try {
          const ratesResult = await runAtomCommand(
            registry,
            server.refreshUsageRates,
            { environmentId, input: {} },
            { reportFailure: false, signal: controller.signal },
          );
          const sessionUnavailable =
            ratesResult._tag === "Failure" &&
            isEnvironmentRpcUnavailable(squashAtomCommandFailure(ratesResult));
          const forced = !sessionUnavailable && !controller.signal.aborted;
          // Restart a read mounted meanwhile while it still waits, so it never asks the server.
          registry.refresh(query);
          ready(forced);
          if (!forced) return;
          await executeAtomQuery(registry, query, {
            reportFailure: false,
            signal: controller.signal,
          });
        } finally {
          unsubscribe();
        }
      });
    }),
  );
}
