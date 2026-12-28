import {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  settingsSecretLiteral,
  type CodexSettings,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ManagedServerProvider, UsageAccount } from "@t3tools/provider-core/server/snapshot";
import {
  applyUsageLimitsUpdate,
  codexCoreWindows,
  matchesUsageFailure,
  usageProbeTime,
} from "@t3tools/provider-core/server/usageLimits";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  remoteUsageAccount,
  remoteUsageIdentity,
  remoteUsageReady,
} from "@t3tools/shared/remoteWorkspace";
import { usageWindowExpired } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

const POST_TURN_COOLDOWN_MS = 3 * 60_000;
const FAILURE_BACKOFF_MS = 15_000;

// Only the displayed windows and opaque account stamps belong on disk.
const CachedUsage = Schema.fromJsonString(
  Schema.Struct({
    checkedAt: ServerProviderUsageLimits.fields.checkedAt,
    windows: Schema.Array(ServerProviderUsageWindow),
    selection: Schema.Literals(["explicit", "default"]),
    identity: Schema.String,
  }),
);
const decode = Schema.decodeUnknownEffect(CachedUsage);
const encode = Schema.encodeEffect(CachedUsage);

interface RemoteUsageBinding {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly config: Pick<
    CodexSettings,
    | "remoteDeviceId"
    | "remoteWorkspaceUrl"
    | "remotePairingToken"
    | "remoteAccountId"
    | "remoteExecutionMode"
  >;
  readonly snapshot: ManagedServerProvider;
  readonly usageAccess: Effect.Effect<boolean>;
  readonly onAccessRevoked?: Effect.Effect<void>;
}

function hasWindows(limits: ServerProviderUsageLimits | undefined, now: number) {
  return (
    limits &&
    !limits.needsUsageAccess &&
    !limits.unavailable &&
    limits.windows.some((window) => !usageWindowExpired(window, now))
  );
}

export function matchesRemoteUsageAccount(
  current: ServerProvider["auth"],
  source: UsageAccount | undefined,
) {
  if (!source || current.status === "unauthenticated") return false;
  const identity = remoteUsageAccount(current);
  return remoteUsageAccount(source).every((value, index) => value === identity[index]);
}

export function createRemoteUsage(fingerprint: (value: string) => string) {
  const writers = new Map<string, { readonly lock: Semaphore.Semaphore; readonly owner: symbol }>();

  return Effect.fn("RemoteUsage.bind")(function* ({
    instanceId,
    driver,
    config,
    snapshot,
    usageAccess,
    onAccessRevoked,
  }: RemoteUsageBinding) {
    const host = yield* ProviderHost.ProviderHost;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const read = snapshot.refreshUsage;
    if (!read) return { snapshot };
    // The wire configuration id deliberately changes on every rebuild. Bind disk state
    // to the actual connection instead, so key rotation invalidates a warm restart.
    const remoteConfigurationId = fingerprint(
      [
        fingerprint(config.remoteDeviceId.trim()),
        fingerprint(config.remoteWorkspaceUrl.trim()),
        fingerprint(settingsSecretLiteral(config.remotePairingToken).trim()),
      ].join("."),
    );
    const selection = config.remoteAccountId.trim() ? "explicit" : "default";
    const key = fingerprint(
      remoteUsageIdentity(
        host.paths.stateDir,
        { instanceId, driver, remoteConfigurationId, auth: { status: "unknown" } },
        { driver, config, usageAccess: "allowed" },
      ),
    );
    const filePath = path.join(host.paths.providerStatusCacheDir, "remote-usage", `${key}.json`);
    const lock = writers.get(key)?.lock ?? Semaphore.makeUnsafe(1);
    const owner = Symbol();
    writers.set(key, { lock, owner });
    const current = () => writers.get(key)?.owner === owner;
    yield* Effect.addFinalizer(() =>
      lock.withPermit(
        Effect.sync(() => {
          if (current()) writers.delete(key);
        }),
      ),
    );

    const load = fs.readFileString(filePath).pipe(
      Effect.flatMap(decode),
      Effect.catch((error) =>
        error._tag === "PlatformError" && error.reason._tag === "NotFound"
          ? Effect.undefined
          : Effect.logWarning("Could not read remote usage cache", { error: error._tag }).pipe(
              Effect.as(undefined),
            ),
      ),
      lock.withPermit,
    );
    const cached = (yield* usageAccess) ? yield* load : undefined;
    function identityOf(auth: Parameters<typeof remoteUsageAccount>[0]) {
      const [email, workspace, profile] = remoteUsageAccount(auth);
      if (!profile && !email && !workspace) return undefined;
      return fingerprint(JSON.stringify([selection, profile, email, workspace]));
    }
    let saved =
      cached?.selection === selection
        ? {
            identity: cached.identity,
            limits: { checkedAt: cached.checkedAt, windows: cached.windows },
          }
        : undefined;
    function emptyCooldown(identity: string | undefined) {
      return {
        identity,
        changed: Deferred.makeUnsafe<void>(),
        retryAfter: 0,
        freshUntil: 0,
        sessionAt: -Infinity,
        weekAt: -Infinity,
      };
    }
    let cooldown = emptyCooldown(undefined);
    function resetCooldown(identity: string | undefined) {
      Deferred.doneUnsafe(cooldown.changed, Effect.void);
      cooldown = emptyCooldown(identity);
    }
    function reconcile(auth: ServerProvider["auth"]) {
      const identity = identityOf(auth);
      if (cooldown.identity !== identity) resetCooldown(identity);
      if (identity && identity !== saved?.identity) saved = undefined;
      return cooldown;
    }
    const hydrate = Effect.fnUntraced(function* (
      provider: ServerProvider,
    ): Effect.fn.Return<ServerProvider> {
      const { auth, usageLimits: limits } = provider;
      if (!provider.enabled || auth.status === "unauthenticated" || !(yield* usageAccess)) {
        if (!limits || limits.needsUsageAccess) return provider;
        const { usageLimits: _limits, ...rest } = provider;
        return rest;
      }
      if (limits?.unavailable?.failure?.origin === "authChanged") return provider;
      if (!saved || (limits && limits.unavailable?.reason !== "probeFailed")) return provider;
      if (saved.identity !== identityOf(auth)) return provider;
      const previous = saved.limits;
      if (!hasWindows(previous, yield* Clock.currentTimeMillis)) return provider;
      if (!limits) return { ...provider, usageLimits: previous };
      if (!limits.windows.length) {
        return { ...provider, usageLimits: { ...previous, unavailable: limits.unavailable } };
      }
      // The first stream tick after restart can report just one window, before any live probe.
      if (!usageProbeTime(provider)) {
        const merged = applyUsageLimitsUpdate({
          previous,
          update: limits,
          checkedAt: limits.checkedAt,
        });
        if (merged)
          return { ...provider, usageLimits: { ...merged, checkedAt: previous.checkedAt } };
      }
      return provider;
    });
    const save = Effect.fn("RemoteUsage.save")(
      function* (origin: string | undefined) {
        if (!current() || !(yield* usageAccess)) return;
        const { auth, usageLimits } = yield* snapshot.getSnapshot;
        if (usageLimits?.unavailable?.failure?.origin === "authChanged") {
          saved = undefined;
          resetCooldown(undefined);
          yield* fs.remove(filePath, { force: true });
          return;
        }
        const identity = identityOf(auth);
        if (
          !identity ||
          origin !== identity ||
          !usageLimits ||
          usageLimits === saved?.limits ||
          auth.status === "unauthenticated"
        )
          return;
        if (!hasWindows(usageLimits, yield* Clock.currentTimeMillis)) return;
        if (saved && Date.parse(saved.limits.checkedAt) > Date.parse(usageLimits.checkedAt)) return;
        const contents = yield* encode({
          checkedAt: usageLimits.checkedAt,
          windows: usageLimits.windows,
          selection,
          identity,
        });
        if (!(yield* usageAccess)) return;
        const live = yield* snapshot.getSnapshot;
        if (!current() || live.usageLimits !== usageLimits || identityOf(live.auth) !== origin)
          return;
        yield* writeFileStringAtomically({ filePath, contents });
        if (
          current() &&
          origin === cooldown.identity &&
          identityOf((yield* snapshot.getSnapshot).auth) === origin
        )
          saved = { limits: usageLimits, identity };
      },
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catch((error) =>
        Effect.logWarning("Could not persist remote usage", { error: error._tag }),
      ),
      lock.withPermit,
    );

    const getSnapshot = snapshot.getSnapshot.pipe(Effect.flatMap(hydrate));
    const confirmUsageAccount = Effect.fn("RemoteUsage.confirmUsageAccount")(function* (
      account: UsageAccount,
      openedWith: ServerProvider["auth"],
    ) {
      if (!current() || !snapshot.confirmUsageAccount || !(yield* usageAccess)) return;
      if (
        selection === "explicit" &&
        fingerprint(config.remoteAccountId.trim().toLowerCase()) !==
          account.remoteAccountFingerprint
      )
        return;
      yield* snapshot.confirmUsageAccount(account, openedWith);
      reconcile((yield* snapshot.getSnapshot).auth);
    }, lock.withPermit);
    const applyUsageLimits: ManagedServerProvider["applyUsageLimits"] = Effect.fn(
      "RemoteUsage.applyUsageLimits",
    )(function* (update) {
      if (!current() || !(yield* usageAccess)) return;
      const { auth } = yield* snapshot.getSnapshot;
      const markers = reconcile(auth);
      const origin = update.sourceAccount ? identityOf(update.sourceAccount) : undefined;
      if (
        (driver === "claudeAgent" || driver === "codex") &&
        !update.needsUsageAccess &&
        !matchesRemoteUsageAccount(auth, update.sourceAccount)
      )
        return;
      yield* snapshot.applyUsageLimits(update);
      if (markers !== cooldown || !current()) return;
      // A sparse rate-limit event advances checkedAt for the whole display, even for an old week.
      const at = Date.parse(update.checkedAt);
      for (const window of update.windows) {
        if (window.id === "five_hour" || window.id === codexCoreWindows[0]) markers.sessionAt = at;
        if (window.id === "seven_day" || window.id === codexCoreWindows[1]) markers.weekAt = at;
      }
      const completeAt = update.complete ? at : Math.min(markers.sessionAt, markers.weekAt);
      markers.freshUntil = Math.max(markers.freshUntil, completeAt + POST_TURN_COOLDOWN_MS);
      const limits = (yield* snapshot.getSnapshot).usageLimits;
      if (!limits || limits === saved?.limits) return;
      yield* save(origin ?? markers.identity);
    });
    const refreshUsage: NonNullable<ManagedServerProvider["refreshUsage"]> = Effect.fn(
      "RemoteUsage.refresh",
    )(function* (options) {
      if (!current()) return;
      if (!(yield* usageAccess)) {
        resetCooldown(undefined);
        saved = undefined;
        if (onAccessRevoked) yield* onAccessRevoked;
        return;
      }
      if (options?.recoverFromFailedAt) {
        const { usageLimits } = yield* getSnapshot;
        if (!options.fresh || !matchesUsageFailure(usageLimits, options.recoverFromFailedAt))
          return;
      }
      const before = reconcile((yield* snapshot.getSnapshot).auth);
      yield* read(options).pipe(Effect.raceFirst(Deferred.await(before.changed)));
      if (before !== cooldown || !current()) return;
      const now = yield* Clock.currentTimeMillis;
      const { auth, usageLimits } = yield* snapshot.getSnapshot;
      const markers = reconcile(auth);
      if (hasWindows(usageLimits, now)) {
        markers.freshUntil = now + POST_TURN_COOLDOWN_MS;
        markers.retryAfter = 0;
      } else {
        markers.retryAfter = now + FAILURE_BACKOFF_MS;
      }
      yield* save(markers.identity);
    });
    const onTurnCompleted: NonNullable<ProviderInstance["onTurnCompleted"]> = Effect.fn(
      "RemoteUsage.onTurnCompleted",
    )(function* (turn) {
      if (turn.status !== "completed" && !turn.isUsageLimit) return;
      const provider = yield* getSnapshot;
      if (!remoteUsageReady(provider)) return;
      const now = yield* Clock.currentTimeMillis;
      const markers = reconcile(provider.auth);
      if (!turn.isUsageLimit) {
        if (now < markers.retryAfter) return;
        const limits = provider.usageLimits;
        if (limits && hasWindows(limits, now)) {
          const checkedAt = usageProbeTime(provider);
          if (
            now < markers.freshUntil ||
            (checkedAt && now - Date.parse(checkedAt) < POST_TURN_COOLDOWN_MS)
          )
            return;
        }
      }
      yield* refreshUsage({ fresh: true }).pipe(Effect.ignoreCause({ log: true }));
    });
    return {
      snapshot: {
        ...snapshot,
        getSnapshot,
        refresh: snapshot.refresh.pipe(
          Effect.tap(() => snapshot.getSnapshot.pipe(Effect.map((live) => reconcile(live.auth)))),
          Effect.flatMap(hydrate),
        ),
        streamChanges: snapshot.streamChanges.pipe(Stream.mapEffect(hydrate)),
        confirmUsageAccount,
        applyUsageLimits,
        refreshUsage,
      } satisfies ManagedServerProvider,
      onTurnCompleted,
    };
  });
}
