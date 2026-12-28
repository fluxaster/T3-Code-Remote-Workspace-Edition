import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import * as ProviderInstallationGate from "../ProviderInstallationGate.ts";
import * as ClaudeAdapterSupport from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { ClaudeDriver } from "./ClaudeDriver.ts";
import { claudeRateLimitEventToUpdate } from "../claudeUsageLimits.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  claudeSessionAccount,
  makeRemoteWorkspaceRuntime,
  probeRemoteProviderLimitsSnapshot,
  remoteLimitsFromSnapshot,
  resolveRemoteLimitsResponse,
  type RemoteClaudeProxyHandleLike,
  type RemoteCodexProxyHandleLike,
} from "../../remote/remoteWorkspaceRuntime.ts";
import { createRemoteClaudeSpawnProcess } from "../../orchestration-v2/Adapters/RemoteClaudeProcess.ts";
import {
  checkUsageRecovery,
  recoveryCases,
  registerUsageDrivers,
} from "../../../testkit/RemoteUsageRecovery.ts";
import { createClaudeUsageSessions, type ClaudeUsageSession } from "./ClaudeUsageSession.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ModelManifest from "../ModelManifest.ts";
import {
  createProviderVersionAdvisory,
  resolveLatestProviderVersion,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { codexAppServerArgs } from "../codexLaunchArgs.ts";
import { CodexDriver, CodexHomeParentWatcher } from "./CodexDriver.ts";
import * as CodexAdapterSupport from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProviderCredentialStore from "../ProviderCredentialStore.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-codex-driver-maintenance-",
}).pipe(
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(
    Layer.succeed(
      CodexAdapterSupport.CodexAppServerClientFactory,
      CodexAdapterSupport.CodexAppServerClientFactory.of({
        open: () => Effect.die("Maintenance resolution must not open a Codex session"),
      }),
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      CodexManagedTokenBroker.CodexManagedTokenBroker,
      CodexManagedTokenBroker.CodexManagedTokenBroker.of({
        endpoint: Effect.succeed("unused-private-pipe"),
        awaitIdle: Effect.void,
      }),
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
  ),
  Layer.provideMerge(
    BackgroundPolicy.layer.pipe(
      Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(ResetCreditCoordinator.layerTest),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Disabled Codex must not make an HTTP request")),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(
    CodexInstallation.CodexInstallation.layer.pipe(
      Layer.provide(Layer.succeed(HostProcess.Environment, {})),
    ),
  ),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

// The `#!/bin/sh` stub below cannot be resolved as an executable on Windows.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const pathDelimiter = windowsHost ? ";" : ":";

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("Disabled Codex must not spawn a process"),
);
const encodeCredentials = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// An adjust waits for the work its timers wake, so an event sent from a timer reaches the
// debounce within the same adjust, however many fibers the watch pipeline hands it through.
const fromTimer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.delay("1 millis"), Effect.forkChild);

const silentParentWatcher = (_path: string, ready: Deferred.Deferred<void>) =>
  Stream.unwrap(Deferred.succeed(ready, undefined).pipe(Effect.as(Stream.never)));

it.layer(layerTest)("CodexDriver", (it) => {
  const checkManagedAccount = (replacementTiming: "unchanged" | "during-probe") =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("restored-managed-account");
      const catalogTokens: Array<string | undefined> = [];
      const probeEntered = yield* Deferred.make<void>();
      const resumeProbe = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
        const json = yield* encodeCredentials({
          clientId: "oaiapp_test",
          accessToken: "dummy-owned-access",
          refreshToken: "dummy-refresh",
          expiresAt: Number.MAX_SAFE_INTEGER,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
          subject: "test-user",
          email: "account@example.test",
        });
        yield* store.set(new TextEncoder().encode(json));
        const replacement = yield* encodeCredentials({
          clientId: "oaiapp_replacement",
          subject: "replacement-user",
          email: "replacement@example.test",
          accessToken: "replacement-access",
          refreshToken: "replacement-refresh",
          expiresAt: Number.MAX_SAFE_INTEGER,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
        });
        const replaceAccount = store.set(new TextEncoder().encode(replacement)).pipe(Effect.orDie);
        const executable = {
          executablePath: "/user/bin/codex",
          managedVersionDirectory: null,
          source: "local" as const,
          version: "0.156.1",
        };
        const path = yield* Path.Path;
        const installation = yield* CodexInstallation.CodexInstallation;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const sharedHome = path.join(serverConfig.stateDir, "shared-codex-home");
        const launches: Array<
          Parameters<CodexAdapterSupport.CodexAppServerClientFactoryShape["open"]>[0]
        > = [];

        let interruptedChecks = 0;
        let failAcquire = false;
        const startupChecksInterrupted = yield* Deferred.make<void>();
        // Interrupt the initial probe and both startup auth emissions (initial idle + methods load).
        const expectedStartupChecks = 3;
        const acquire = () =>
          Effect.suspend(() => {
            if (failAcquire)
              return Effect.fail(
                new CodexInstallation.CodexInstallationError({
                  operation: "acquire",
                  detail: "The fixture runtime is unavailable",
                }),
              );
            if (interruptedChecks === expectedStartupChecks) return Effect.succeed(executable);
            interruptedChecks += 1;
            return (
              interruptedChecks === expectedStartupChecks
                ? Deferred.succeed(startupChecksInterrupted, undefined)
                : Effect.void
            ).pipe(Effect.andThen(Effect.interrupt));
          });
        const instance = yield* CodexDriver.create({
          instanceId,
          displayName: "Restored account",
          enabled: true,
          environment: [{ name: "OPENAI_API_KEY", value: "ambient-key", sensitive: true }],
          config: { ...CodexDriver.defaultConfig(), setupMode: "managed", homePath: sharedHome },
        }).pipe(
          Effect.provideService(
            CodexAdapterSupport.CodexAppServerClientFactory,
            CodexAdapterSupport.CodexAppServerClientFactory.of({
              open: (launch) =>
                Effect.sync(() => launches.push(launch)).pipe(
                  Effect.andThen(Effect.die("The fixture stops after recording the launch")),
                ),
            }),
          ),
          Effect.provideService(
            CodexInstallation.CodexInstallation,
            CodexInstallation.CodexInstallation.of({
              ...installation,
              managedDirectory: "unused-managed-installation",
              resolve: () => Effect.succeed(executable),
              acquire,
            }),
          ),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.gen(function* () {
                if (replacementTiming === "during-probe") {
                  yield* Deferred.succeed(probeEntered, undefined);
                  yield* Deferred.await(resumeProbe);
                }
                return yield* PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture app-server is unavailable",
                });
              }),
            ),
          ),
        );
        const observedAccount = yield* Deferred.make<void>();
        const disconnected = yield* instance.snapshot.streamChanges.pipe(
          Stream.tap((provider) =>
            provider.auth.status === "authenticated"
              ? Deferred.succeed(observedAccount, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Stream.filter((provider) => provider.auth.status === "unauthenticated"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(startupChecksInterrupted);
        expect((yield* instance.snapshot.getSnapshot).auth).toMatchObject({
          status: "unknown",
          subscriptionSharing: true,
        });
        const refresh = yield* instance.snapshot.refresh.pipe(Effect.forkChild);
        if (replacementTiming === "during-probe") {
          yield* Deferred.await(probeEntered);
          yield* replaceAccount;
          yield* Deferred.succeed(resumeProbe, undefined);
        }
        const restored = yield* Fiber.join(refresh);
        expect(restored.slashCommands.map((command) => command.name)).toContain("compact");
        if (replacementTiming === "during-probe") {
          expect(catalogTokens).toEqual([]);
          expect(restored.models).toEqual([]);
          expect(restored.auth.email).toBe("replacement@example.test");
          expect(restored.auth.profileId).toBe("oaiapp_replacement");
          return;
        }
        expect(catalogTokens).toEqual(["Bearer dummy-owned-access"]);
        expect(restored.auth.email).toBe("account@example.test");
        expect(restored.runtimePaths?.homePath).toBe(sharedHome);
        expect(restored.runtimePaths?.shadowHomePath).toContain(
          path.join("providers", "codex", instanceId, "shadow"),
        );
        const scan = yield* instance.snapshotForCwd!(serverConfig.stateDir).pipe(Effect.exit);
        expect(Exit.isFailure(scan)).toBe(true);
        failAcquire = true;
        const runtimeScan = yield* instance.snapshotForCwd!(serverConfig.stateDir).pipe(
          Effect.exit,
        );
        failAcquire = false;
        expect(Exit.isFailure(runtimeScan)).toBe(true);
        yield* Deferred.await(observedAccount);

        const threadId = ThreadId.make("managed-account-thread");
        yield* instance.orchestrationAdapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("managed-account-session"),
            modelSelection: { instanceId, model: "gpt-5.4" },
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: serverConfig.stateDir,
            }),
          })
          .pipe(Effect.scoped, Effect.exit);
        expect(launches).toHaveLength(1);
        const launch = launches[0]!;
        expect(launch.settings.binaryPath).toBe(executable.executablePath);
        expect(launch.settings.launchArgs).toContain("openai_token_sharing");
        expect(launch.environment.ACCESS_TOKEN).toBeUndefined();
        expect(launch.settings.launchArgs).toContain("__managed-chatgpt-token");
        expect(launch.settings.launchArgs).not.toContain("dummy-owned-access");
        expect(launch.environment.OPENAI_API_KEY).toBeUndefined();
        expect(launch.environment.CODEX_HOME).toBe(launch.settings.homePath);
        const before = yield* instance.auth!.subscribe("test-owner").pipe(Stream.runHead);
        expect(Option.getOrThrow(before).phase).toBe("idle");
        yield* instance.auth!.logout(Effect.void);
        const after = Option.getOrThrow(yield* Fiber.join(disconnected));
        expect(after.auth.status).toBe("unauthenticated");
        expect(after.auth.email).toBeUndefined();
        expect(after.installed).toBe(true);
        expect(after.models).toEqual([]);
        expect(Option.isNone(yield* store.get)).toBe(true);
        const signedOutScan = yield* instance.snapshotForCwd!(serverConfig.stateDir);
        expect(signedOutScan.skills).toEqual([]);
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-codex-driver-secrets-" }),
            ),
          ),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              expect([
                "https://auth.openai.com/.well-known/openid-configuration",
                "https://auth.openai.com/revoke",
                "https://api.openai.com/v1/models",
              ]).toContain(request.url);
              if (request.url.endsWith("/models")) {
                catalogTokens.push(request.headers.authorization);
                return HttpClientResponse.fromWeb(request, Response.json({ models: [] }));
              }
              return HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/revoke")
                  ? new Response(null, { status: 200 })
                  : Response.json({
                      issuer: "https://auth.openai.com",
                      authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
                      token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
                      jwks_uri: "https://auth.openai.com/jwks",
                      revocation_endpoint: "https://auth.openai.com/revoke",
                    }),
              );
            }),
          ),
        ),
      );
    }).pipe(Effect.scoped);
  // regression: a sign-in that replaces the account mid-probe must not label the old
  // account's catalog with the new identity.
  it.effect.each(["unchanged", "during-probe"] as const)(
    "managed catalog keeps its account label and token together: %s",
    checkManagedAccount,
  );

  // P2-19: Background provider update checks are permanently disabled in this edition,
  // so snapshots do not emit update advisories; version comparison itself is tested separately below.
  it.effect(
    "omits background update advisories for an outdated managed Codex when update checks are disabled",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const installation = yield* CodexInstallation.CodexInstallation;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const executable = {
          executablePath: "/managed/tools/codex/0.166.0/bin/codex",
          managedVersionDirectory: "/managed/tools/codex/0.166.0",
          source: "managed" as const,
          version: "0.166.0",
        };
        const installState = {
          driver: CodexDriver.driverKind,
          operationId: null,
          phase: "succeeded" as const,
          downloadedBytes: 0,
          totalBytes: null,
          version: "0.177.3",
          installedVersion: "0.166.0",
          executablePath: executable.executablePath,
          source: "managed" as const,
          canRemove: true,
          message: null,
        };
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("outdated-managed"),
          displayName: "Codex (managed)",
          enabled: true,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            setupMode: "managed",
            homePath: path.join(serverConfig.stateDir, "outdated-managed-home"),
          },
        }).pipe(
          Effect.provideService(
            CodexInstallation.CodexInstallation,
            CodexInstallation.CodexInstallation.of({
              ...installation,
              managedDirectory: "/managed/tools/codex",
              resolve: () => Effect.succeed(executable),
              acquire: () => Effect.succeed(executable),
              state: Effect.succeed(installState),
              changes: Stream.make(installState),
              checkForUpdate: Effect.void,
            }),
          ),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        );

        const snapshot = yield* instance.snapshot.refresh;
        expect(snapshot.version).toBe("0.166.0");
        expect(snapshot.versionAdvisory).toBeUndefined();
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-codex-driver-outdated-secrets-",
              }),
            ),
          ),
        ),
        Effect.scoped,
      ),
  );

  it("computes behind_latest advisory from controlled version inputs independently of background checks", () => {
    const advisory = createProviderVersionAdvisory({
      driver: CodexDriver.driverKind,
      currentVersion: "0.166.0",
      latestVersion: "0.177.3",
      checkedAt: "2026-10-01T00:00:00.000Z",
      maintenanceCapabilities: {
        provider: CodexDriver.driverKind,
        packageName: null,
        update: null,
        latestVersion: "0.177.3",
        managedUpdate: { lockKey: "codex-managed", run: () => Effect.void },
      },
    });
    expect(advisory).toMatchObject({
      status: "behind_latest",
      currentVersion: "0.166.0",
      latestVersion: "0.177.3",
      canUpdate: true,
      updateCommand: null,
    });
  });

  it.effect.skipIf(windowsHost)(
    "runs the standalone updater against the shared home, not the shadow home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const sharedHome = path.join(tempDir, "codex-home");
        const shadowHome = path.join(tempDir, "codex-shadow");
        const binaryPath = path.join(sharedHome, "packages", "standalone", "bin", "codex");
        yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-shadow"),
          displayName: "Codex test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          },
        });

        const capabilities = yield* instance.snapshot.resolveMaintenance();
        expect(capabilities.update).toMatchObject({
          executable: binaryPath,
          args: ["update"],
          lockKey: "codex-native",
          env: { CODEX_HOME: sharedHome },
        });
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect("points a shadow home's bundled marketplace at the shadow CODEX_HOME", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-driver-" });
      const sharedHome = path.join(tempDir, "codex home");
      const shadowHome = path.join(tempDir, "codex shadow");
      const launches: Array<
        Parameters<CodexAdapterSupport.CodexAppServerClientFactoryShape["open"]>[0]
      > = [];
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-shadow"),
        displayName: "Codex test",
        enabled: false,
        environment: [],
        config: {
          ...CodexDriver.defaultConfig(),
          homePath: sharedHome,
          shadowHomePath: shadowHome,
          launchArgs: "-c model_auto_compact_token_limit=250000",
        },
      }).pipe(
        Effect.provideService(
          CodexAdapterSupport.CodexAppServerClientFactory,
          CodexAdapterSupport.CodexAppServerClientFactory.of({
            open: (launch) =>
              Effect.sync(() => launches.push(launch)).pipe(
                Effect.andThen(Effect.die("The fixture stops after recording the launch")),
              ),
          }),
        ),
      );

      yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("shadow-home-thread"),
          providerSessionId: ProviderSessionId.make("shadow-home-session"),
          modelSelection: { instanceId: instance.instanceId, model: "gpt-5.4" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: tempDir,
          }),
        })
        .pipe(Effect.scoped, Effect.exit);

      expect(launches).toHaveLength(1);
      const settings = launches[0]!.settings;
      expect(settings.homePath).toBe(shadowHome);
      const bundledSource = path.join(shadowHome, ".tmp", "bundled-marketplaces", "openai-bundled");
      expect(codexAppServerArgs(settings.launchArgs)).toEqual([
        "app-server",
        "-c",
        "thread_unload_delay_secs=0",
        "-c",
        `marketplaces.openai-bundled.source=${JSON.stringify(bundledSource)}`,
        "-c",
        "model_auto_compact_token_limit=250000",
      ]);
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn), Effect.scoped),
  );

  it.effect("uses each instance's environment CODEX_HOME for continuation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-driver-" });
      for (const [index, account] of ["work", "personal", "work "].entries()) {
        const codexHome = path.join(tempDir, account);
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make(`account-${index}`),
          displayName: account,
          enabled: false,
          environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
          config: CodexDriver.defaultConfig(),
        });
        expect(instance.continuationIdentity.continuationKey).toBe(`codex:home:${codexHome}`);
      }
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  for (const fixture of [
    {
      name: "leaves mise npm-backend installations manual-only",
      installSegments: ["mise", "installs", "npm-openai-codex", "0.110.0"],
      npmOwned: false,
    },
    {
      name: "keeps npm updates for globals in a mise Node installation",
      installSegments: ["mise", "installs", "node", "24.0.0"],
      npmOwned: true,
    },
    {
      name: "keeps npm updates for ordinary global installations",
      installSegments: ["npm-global"],
      npmOwned: true,
    },
  ] as const) {
    it.effect.skipIf(windowsHost)(fixture.name, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-installer-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const installPath = path.join(tempDir, ...fixture.installSegments);
        const realBinaryPath = path.join(
          installPath,
          "lib",
          "node_modules",
          "@openai",
          "codex",
          "bin",
          "codex.js",
        );
        const binaryPath = path.join(tempDir, "bin", "codex");
        yield* fs.makeDirectory(path.dirname(realBinaryPath), { recursive: true });
        yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
        yield* fs.chmod(realBinaryPath, 0o755);
        yield* fs.symlink(realBinaryPath, binaryPath);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-installer"),
          displayName: "Codex installer test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: path.join(tempDir, "codex-home"),
          },
        });

        const update = (yield* instance.snapshot.resolveMaintenance()).update;
        if (fixture.npmOwned) {
          expect(update).toMatchObject({
            executable: "npm",
            args: [
              "install",
              "-g",
              "--prefix",
              installPath,
              "--allow-scripts=@openai/codex",
              "@openai/codex@latest",
            ],
          });
        } else {
          expect(update).toBeNull();
        }
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
    );
  }

  it.effect.skipIf(windowsHost)("does not mistake Homebrew mise for Codex's installer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-codex-mise-shim-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const brewPrefix = path.join(tempDir, "homebrew");
      const brewPath = path.join(brewPrefix, "bin", "brew");
      const misePath = path.join(brewPrefix, "Cellar", "mise", "2026.9.1", "bin", "mise");
      const shimDir = path.join(tempDir, "mise", "shims");
      const npmPrefix = path.join(tempDir, "mise", "installs", "node", "24.13.0");
      const npmBin = path.join(npmPrefix, "bin");
      const npmPath = path.join(npmBin, "npm");
      const npmEntry = path.join(
        npmPrefix,
        "lib",
        "node_modules",
        "@openai",
        "codex",
        "bin",
        "codex.js",
      );
      for (const file of [brewPath, misePath, npmPath, npmEntry]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "#!/bin/sh\n");
        yield* fs.chmod(file, 0o755);
      }
      yield* fs.makeDirectory(shimDir, { recursive: true });
      yield* fs.makeDirectory(npmBin, { recursive: true });
      yield* fs.symlink(misePath, path.join(shimDir, "codex"));
      yield* fs.symlink(npmEntry, path.join(npmBin, "codex"));
      const lookupPath = [shimDir, npmBin, path.dirname(brewPath)].join(pathDelimiter);
      const probes: Array<ReadonlyArray<string>> = [];
      const metadataSpawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command) || command.command !== brewPath) {
          return Effect.die("Provider resolution must not execute a provider or updater");
        }
        probes.push(command.args.map(String));
        const stdout =
          command.args[0] === "--prefix"
            ? brewPrefix
            : JSON.stringify({ formulae: [{ versions: { stable: "2026.9.1" } }] });
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-mise-shim"),
        displayName: "Codex shim test",
        enabled: false,
        environment: [{ name: "PATH", value: lookupPath, sensitive: false }],
        config: {
          ...CodexDriver.defaultConfig(),
          binaryPath: "codex",
          homePath: path.join(tempDir, "codex-home"),
        },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, metadataSpawner));
      const capabilities = yield* instance.snapshot
        .resolveMaintenance()
        .pipe(Effect.provideService(HostProcess.Environment, { PATH: "" }));
      const latestVersion = yield* resolveLatestProviderVersion(capabilities).pipe(
        Effect.provideServiceEffect(
          ProviderLatestVersions.ProviderLatestVersions,
          ProviderLatestVersions.make([["@openai/codex", "0.153.4"]]),
        ),
      );
      expect(probes).toEqual([]);
      expect(latestVersion).toBe("0.153.4");
      expect(
        createProviderVersionAdvisory({
          driver: CodexDriver.driverKind,
          currentVersion: "0.153.4",
          latestVersion,
          maintenanceCapabilities: capabilities,
        }),
      ).toMatchObject({
        status: "current",
        currentVersion: "0.153.4",
        latestVersion: "0.153.4",
        canUpdate: false,
      });
      expect(capabilities.update).toBeNull();
    }),
  );

  const isCodexAppServerSpawnCommand = (command: ChildProcess.Command): boolean => {
    if (!ChildProcess.isStandardCommand(command)) return false;
    if (command.args.includes("app-server")) return true;
    // On Windows, `.cmd`/`.bat` shims merge executable and args into a single command string
    // with empty `args` and caret-escaped quotes (e.g. `^"app-server^"`).
    return command.args.length === 0 && /(?:^|[\s"^])app-server(?:$|[\s"^])/.test(command.command);
  };

  it("matches both split-arg and Windows shell-wrapped Codex app-server commands (P2-22)", () => {
    expect(isCodexAppServerSpawnCommand(ChildProcess.make("codex", ["app-server"]))).toBe(true);
    expect(
      isCodexAppServerSpawnCommand(
        ChildProcess.make('^"C:\\Program^ Files\\codex\\codex.cmd^" ^"app-server^"', [], {
          shell: true,
        }),
      ),
    ).toBe(true);
    expect(
      isCodexAppServerSpawnCommand(
        ChildProcess.make('"C:\\Program Files\\codex\\codex.cmd" app-server --stdio', [], {
          shell: true,
        }),
      ),
    ).toBe(true);
    expect(isCodexAppServerSpawnCommand(ChildProcess.make("codex", ["--version"]))).toBe(false);
    expect(
      isCodexAppServerSpawnCommand(
        ChildProcess.make('^"C:\\Program^ Files\\codex\\codex.cmd^" ^"--version^"', [], {
          shell: true,
        }),
      ),
    ).toBe(false);
  });

  it.effect("ends idle retention and probes again when auth.json in the Codex home changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-auth-watch-" });
      const watchedPath = yield* Deferred.make<string>();
      const homeEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const probes = yield* Queue.unbounded<void>();
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-auth-watch"),
        displayName: "Codex auth watch",
        enabled: true,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
      }).pipe(
        // OS watchers can miss events written right after they start, so the test supplies them.
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          watch: (path) =>
            Stream.unwrap(
              Deferred.succeed(watchedPath, path).pipe(Effect.as(Stream.fromQueue(homeEvents))),
            ),
        }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            (isCodexAppServerSpawnCommand(command)
              ? Queue.offer(probes, undefined)
              : Effect.void
            ).pipe(
              Effect.andThen(
                PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture has no Codex executable",
                }),
              ),
            ),
          ),
        ),
      );
      expect(yield* Deferred.await(watchedPath)).toBe(codexHome);
      yield* Queue.take(probes);
      const policy = instance.orchestrationAdapter.viewedIdlePolicy!();
      const invalidated = yield* Effect.forkScoped(policy.invalidated);

      yield* fromTimer(Queue.offer(homeEvents, { _tag: "Update", path: "auth.json" }));
      yield* TestClock.adjust("251 millis");

      yield* Queue.take(probes);
      expect(invalidated.pollUnsafe()).toEqual(Exit.void);
    }),
  );

  it.effect("does not rewatch the Codex home when files inside it change", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-home-change-" });
      const codexHome = path.join(parent, "home");
      yield* fs.makeDirectory(codexHome, { mode: 0o700 });
      let homeWatches = 0;
      const firstWatch = yield* Deferred.make<void>();
      const probes = yield* Queue.unbounded<void>();
      yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-home-change"),
        displayName: "Codex home change",
        enabled: true,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          watch: (_path, options) =>
            Stream.unwrap(
              Effect.sync(() => {
                homeWatches += 1;
                options?.onReady?.();
                return Stream.never;
              }).pipe(Effect.tap(() => Deferred.succeed(firstWatch, undefined))),
            ),
        }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            (isCodexAppServerSpawnCommand(command)
              ? Queue.offer(probes, undefined)
              : Effect.void
            ).pipe(
              Effect.andThen(
                PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture has no Codex executable",
                }),
              ),
            ),
          ),
        ),
      );
      yield* Queue.take(probes);
      yield* Deferred.await(firstWatch);
      expect(homeWatches).toBe(1);

      // Writing inside the home or changing its metadata without replacing the directory
      // must not trigger a parent-watch replacement rebuild.
      yield* fs.writeFileString(path.join(codexHome, "note.txt"), "hello");
      if (!windowsHost) {
        yield* fs.chmod(codexHome, 0o700);
      }
      yield* TestClock.adjust("2 seconds");

      // A rewatch rechecks sign-in status, which starts another Codex app-server.
      expect(homeWatches).toBe(1);
    }),
  );

  it.effect("probes again once a missing Codex home is created and watched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-missing-home-" });
      const codexHome = path.join(parent, "fresh");
      const homeChecks = yield* Queue.unbounded<boolean>();
      const watchedPath = yield* Deferred.make<string>();
      const watchRegistered = yield* Deferred.make<void>();
      let registered = false;
      const probes = yield* Queue.unbounded<boolean>();
      yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-missing-home"),
        displayName: "Codex missing home",
        enabled: true,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
      }).pipe(
        Effect.provideService(CodexHomeParentWatcher, silentParentWatcher),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: (path) =>
            path === codexHome
              ? fs.exists(path).pipe(Effect.tap((exists) => Queue.offer(homeChecks, exists)))
              : fs.exists(path),
          // The test controls when the watch is ready; a login written before then has no event.
          watch: (path, options) =>
            Stream.unwrap(
              fs.exists(path).pipe(
                Effect.flatMap((exists) =>
                  exists
                    ? Deferred.await(watchRegistered).pipe(
                        Effect.andThen(
                          Effect.sync(() => {
                            registered = true;
                            options?.onReady?.();
                          }),
                        ),
                        Effect.forkDetach,
                        Effect.andThen(Deferred.succeed(watchedPath, path)),
                        Effect.as(Stream.never),
                      )
                    : Effect.succeed(
                        Stream.fail(
                          PlatformError.systemError({
                            _tag: "NotFound",
                            module: "FileSystem",
                            method: "watch",
                            pathOrDescriptor: path,
                          }),
                        ),
                      ),
                ),
              ),
            ),
        }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            (isCodexAppServerSpawnCommand(command)
              ? Queue.offer(probes, registered)
              : Effect.void
            ).pipe(
              Effect.andThen(
                PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture has no Codex executable",
                }),
              ),
            ),
          ),
        ),
      );
      expect(yield* Queue.take(probes)).toBe(false);
      expect(yield* Queue.take(homeChecks)).toBe(false);

      yield* fs.makeDirectory(codexHome);
      yield* TestClock.adjust("1 second");
      expect(yield* Queue.take(homeChecks)).toBe(true);
      expect(yield* Deferred.await(watchedPath)).toBe(codexHome);
      yield* TestClock.adjust("250 millis");

      yield* Deferred.succeed(watchRegistered, undefined);
      yield* TestClock.adjust("250 millis");
      expect(yield* Queue.take(probes)).toBe(true);
    }),
  );

  it.effect("stops the warm app-server helper on beforeUpdate and invalidateCaches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-helper-update-" });
      const skillHelpers: Array<{ closed: boolean }> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (ChildProcess.isStandardCommand(command) && command.args.includes("--version")) {
            const code = ChildProcessSpawner.ExitCode(0);
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(code),
              exitStatus: Effect.succeed({ _tag: "Exited", code } as const),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(new TextEncoder().encode("codex-cli 0.156.1\n")),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }
          const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
          const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
          const helper = { closed: false };
          const close = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
            Effect.andThen(Queue.end(output)),
            Effect.andThen(Effect.sync(() => (helper.closed = true))),
            Effect.asVoid,
          );
          yield* Effect.addFinalizer(() => close);
          const respond = (id: unknown, result: unknown) =>
            Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(900_000 + skillHelpers.length + 1),
            exitCode: Deferred.await(exited),
            exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
            isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
            kill: () => close,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.forEach((chunk: string | Uint8Array) =>
              Effect.forEach(
                (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
                  .split("\n")
                  .filter(Boolean),
                (line) => {
                  const frame = JSON.parse(line) as {
                    readonly id?: number;
                    readonly method: string;
                    readonly params?: {
                      readonly cwds?: ReadonlyArray<string>;
                      readonly forceReload?: boolean;
                    };
                  };
                  if (frame.id === undefined) return Effect.void;
                  if (frame.method === "initialize") {
                    return respond(frame.id, {
                      codexHome,
                      platformFamily: "unix",
                      platformOs: "linux",
                      userAgent: "codex/test",
                    });
                  }
                  if (frame.method === "account/read") {
                    return respond(frame.id, { account: null, requiresOpenaiAuth: false });
                  }
                  if (frame.method === "model/list") {
                    return respond(frame.id, { data: [] });
                  }
                  if (frame.method === "skills/list") {
                    // Only the warm helper forces a reload; the provider check spawns its own.
                    if (frame.params?.forceReload && !skillHelpers.includes(helper)) {
                      skillHelpers.push(helper);
                    }
                    return respond(frame.id, {
                      data: (frame.params?.cwds ?? []).map((cwd) => ({
                        cwd,
                        errors: [],
                        skills: [],
                      })),
                    });
                  }
                  return respond(frame.id, {});
                },
                { discard: true },
              ),
            ),
            stdout: Stream.fromQueue(output),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      yield* Effect.gen(function* () {
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-helper-update"),
          displayName: "Codex helper update",
          enabled: true,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
        }).pipe(
          Effect.provideService(CodexHomeParentWatcher, silentParentWatcher),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            watch: () => Stream.never,
          }),
        );

        yield* instance.snapshotForCwd!(codexHome);
        expect(skillHelpers.map((helper) => helper.closed)).toEqual([false]);
        yield* instance.beforeUpdate ?? Effect.void;
        expect(skillHelpers.map((helper) => helper.closed)).toEqual([true]);

        yield* instance.snapshotForCwd!(codexHome);
        expect(skillHelpers.map((helper) => helper.closed)).toEqual([true, false]);
        yield* instance.invalidateCaches ?? Effect.void;
        expect(skillHelpers.map((helper) => helper.closed)).toEqual([true, true]);
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    }),
  );
});

const remoteDriverLayer = Layer.mergeAll(
  AntigravityInstallation.AntigravityInstallation.layer,
  ClaudeAdapterSupport.layerQueryRunner,
  ProviderInstallationGate.layer,
).pipe(Layer.provideMerge(layerTest));

const remoteUsageFixture = Effect.fnUntraced(function* (
  claudeId: string,
  readSnapshot?: typeof probeRemoteProviderLimitsSnapshot,
) {
  const service = yield* ServerSettings.ServerSettingsService;
  const baseHost = yield* ProviderHost.ProviderHost;
  const path = yield* Path.Path;
  const host = {
    ...baseHost,
    paths: {
      ...baseHost.paths,
      providerStatusCacheDir: path.join(baseHost.paths.providerStatusCacheDir, claudeId),
    },
  };
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const requests: string[] = [];
  let health = 0;
  const limits: string[] = [];
  const clock = yield* Clock.Clock;
  const simulation = {
    accountId: "fixture-a",
    email: "test@example.com",
    metadataAvailable: true,
    fullPlan: false,
    failProbe: false,
    allowed: true,
  };
  class TestHost {
    isConnected = false;
    remoteHostName = "fixture";
    get capabilities() {
      health++;
      return {
        platform: "linux",
        engines: (["agy", "claude", "codex"] as const).map((kind) => ({
          kind,
          version: "1.0.0",
          available: true,
          proxyEnforced: true,
          ...(kind === "claude"
            ? { slashCommands: [{ name: "review" }, { name: "Compact" }, { name: "review" }] }
            : {}),
        })),
      };
    }
    async connect() {
      this.isConnected = true;
      return { hostName: this.remoteHostName, capabilities: this.capabilities };
    }
    async disconnect() {
      this.isConnected = false;
    }
    async openAgyProxy(): Promise<never> {
      throw new Error("An idle driver cannot open a session");
    }
    async openClaudeProxy({
      threadId,
    }: {
      threadId?: string;
    }): Promise<RemoteClaudeProxyHandleLike> {
      if (!threadId?.startsWith("usage-session-")) throw new Error("Unexpected Claude session");
      return {
        threadId,
        leaseId: threadId,
        workspaceId: "fixture",
        leaseGeneration: 1,
        primaryDir: stateDir,
        ...(simulation.metadataAvailable
          ? { resolvedAccountId: simulation.accountId, resolvedAccountEmail: simulation.email }
          : {}),
        writeLine() {},
        endStdin() {},
        onStdoutLine: (listener) => {
          listener("ready");
          return () => {};
        },
        onStderrLine: () => () => {},
        onTerminated: () => () => {},
        close: async () => {},
      };
    }
    async openCodexProxy(): Promise<RemoteCodexProxyHandleLike> {
      return {
        leaseId: "probe",
        leaseGeneration: 1,
        threadId: "health",
        workspaceId: "fixture",
        primaryDir: stateDir,
        notify() {},
        onNotification: () => () => {},
        onServerRequest: () => () => {},
        respondServerRequest() {},
        respondServerRequestError() {},
        onTerminated: () => () => {},
        close: async () => {},
        request: async (method) => {
          requests.push(method);
          switch (method) {
            case "initialize":
              return {
                userAgent: "Codex/0.179.0",
                codexHome: stateDir,
                platformFamily: "unix",
                platformOs: "linux",
              };
            case "account/read":
              return {
                requiresOpenaiAuth: true,
                account: { type: "chatgpt", email: "test@example.com", planType: "pro" },
              };
            case "model/list":
              return { data: [], nextCursor: null };
            case "config/read":
              return { config: {}, origins: {} };
            case "configRequirements/read":
              return { requirements: null };
            default:
              throw new Error(`Unexpected remote probe: ${method}`);
          }
        },
      };
    }
  }
  let metadataReads = 0;
  const makeRuntime = () =>
    makeRemoteWorkspaceRuntime(
      stateDir,
      async () => ({ RemoteWorkspaceClient: TestHost }),
      readSnapshot ??
        (async (_, engine, dir, fresh) => {
          expect(dir).toBe(stateDir);
          limits.push(`${engine}:${fresh}`);
          if (simulation.failProbe) throw new Error("fixture offline");
          return {
            accountId: simulation.accountId,
            email: simulation.email,
            usageLimits: {
              checkedAt: DateTime.formatIso(DateTime.makeUnsafe(clock.currentTimeMillisUnsafe())),
              windows: [
                ...(simulation.fullPlan
                  ? [
                      {
                        id: "five_hour",
                        kind: "session" as const,
                        label: "Session",
                        usedPercent: simulation.accountId === "fixture-a" ? 8 : 62,
                      },
                    ]
                  : []),
                {
                  id: "seven_day",
                  kind: "weekly",
                  label: "Weekly",
                  usedPercent: simulation.accountId === "fixture-a" ? 23 : 79,
                },
              ],
            },
          };
        }),
      async (settings) => {
        metadataReads++;
        return simulation.metadataAvailable
          ? {
              accountId: settings.remoteAccountId?.trim() || simulation.accountId,
              email: simulation.email,
            }
          : undefined;
      },
    );
  const remote = {
    remoteExecutionMode: "remote" as const,
    remoteWorkspaceUrl: "wss://fixture.example/ws",
    remoteDeviceId: "fixture",
    remotePairingToken: "test-token",
    remoteSyncLocalSkills: false,
  };
  const common = {
    displayName: "Remote test",
    enabled: true,
    environment: [],
    usageAccess: Effect.sync(() => simulation.allowed),
  };
  const open = Effect.gen(function* () {
    const runtime = makeRuntime();
    yield* Effect.addFinalizer(() => Effect.promise(runtime.close));
    const openCodex = CodexDriver.create({
      ...common,
      instanceId: ProviderInstanceId.make("remote-codex"),
      config: { ...CodexDriver.defaultConfig(), ...remote },
    });
    const openClaude = (patch: Partial<ReturnType<typeof ClaudeDriver.defaultConfig>> = {}) =>
      ClaudeDriver.create({
        ...common,
        instanceId: ProviderInstanceId.make(claudeId),
        config: { ...ClaudeDriver.defaultConfig(), ...remote, ...patch },
      });
    const openAgy = AntigravityDriver.create({
      ...common,
      instanceId: ProviderInstanceId.make("remote-agy"),
      config: { ...AntigravityDriver.defaultConfig(), ...remote },
    });
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          ...service,
          remoteWorkspace: runtime,
        }),
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          shouldRunBackgroundWork: () => Effect.succeed(true),
        }),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      );
    return {
      all: provide(Effect.all([openCodex, openClaude(), openAgy])),
      attach: Effect.fnUntraced(function* (session: ClaudeUsageSession, id: string) {
        const account = Promise.withResolvers<Parameters<ClaudeUsageSession["confirm"]>[0]>();
        const bound = Promise.withResolvers<void>();
        let confirmed = false;
        const spawn = createRemoteClaudeSpawnProcess({
          remoteWorkspace: runtime,
          settings: { ...ClaudeDriver.defaultConfig(), ...remote, remoteBridgeLocalHooks: false },
          threadId: `usage-session-${id}`,
          runtimeMode: "approval-required",
          cwd: stateDir,
          onAccountConfirmed: (identity) => {
            account.resolve(identity);
            return bound.promise;
          },
        });
        const child = spawn({
          command: "fixture",
          args: [],
          cwd: stateDir,
          env: {},
          signal: yield* Effect.abortSignal,
        });
        const ready = Promise.withResolvers<boolean>();
        const exited = Promise.withResolvers<void>();
        child.once("exit", () => exited.resolve());
        child.once("error", (error) => {
          if (confirmed) ready.reject(error);
          else account.reject(error);
        });
        child.stdout.once("data", () => ready.resolve(confirmed));
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => {
            child.kill("SIGTERM");
            return exited.promise;
          }),
        );
        yield* session.confirm(yield* Effect.promise(() => account.promise));
        confirmed = true;
        bound.resolve();
        expect(yield* Effect.promise(() => ready.promise)).toBe(true);
      }),
      claude: (patch: Partial<ReturnType<typeof ClaudeDriver.defaultConfig>> = {}) =>
        provide(openClaude(patch)),
    };
  });
  const idleDay = Effect.fnUntraced(function* (stage: string) {
    yield* TestClock.adjust("0 millis");
    const before = { health, metadataReads, requests: [...requests], limits: [...limits] };
    yield* TestClock.adjust("24 hours");
    expect({ health, metadataReads, requests, limits }, stage).toEqual(before);
  });
  const sessionAccount = () =>
    claudeSessionAccount({
      resolvedAccountId: simulation.accountId,
      resolvedAccountEmail: simulation.email,
    })!;
  return { simulation, sessionAccount, open, idleDay, limits, requests, remote, stateDir, host };
});

it.layer(remoteDriverLayer)("remote driver idle behavior", (it) => {
  it.effect("does not flag healthy subscriptions when the Host has no Antigravity login", () =>
    Effect.gen(function* () {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const { open } = yield* remoteUsageFixture("signed-out-agy", async (_, engine) =>
        remoteLimitsFromSnapshot({
          engine,
          checkedAt,
          accountId: "fixture-a",
          email: "test@example.com",
          ...(engine === "agy" ? { unavailableReason: "unauthenticated" } : {}),
          windows:
            engine === "agy"
              ? []
              : [
                  { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
                  { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 51 },
                ],
        }),
      );
      const drivers = yield* (yield* open).all;
      for (const driver of drivers) yield* driver.snapshot.refresh;
      const registry = yield* registerUsageDrivers(drivers);
      expect(yield* registry.refreshUsageLimits(undefined, { fresh: true })).toEqual([]);
      const providers = yield* registry.getProviders;
      expect(providers).toHaveLength(3);
      for (const { driver, usageLimits } of providers) {
        if (driver === "antigravity") {
          expect(usageLimits?.unavailable).toEqual({
            reason: "unsupported",
            remoteSignInRequired: true,
          });
        } else {
          expect(usageLimits?.unavailable).toBeUndefined();
          expect(usageLimits?.windows.map(({ usedPercent }) => 100 - usedPercent)).toEqual([
            60, 49,
          ]);
        }
      }
    }),
  );

  it.effect.each(recoveryCases)(
    "admits one bounded foreground retry through the Host (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const { open, stateDir } = yield* remoteUsageFixture(
          `recover-${scenario.replaceAll(" ", "-")}`,
          probeRemoteProviderLimitsSnapshot,
        );
        const drivers = yield* (yield* open).all;
        for (const driver of drivers) yield* driver.snapshot.refresh;
        yield* checkUsageRecovery(drivers, stateDir, scenario);
        if (scenario === "auth changed during recovery") {
          const restarted = yield* (yield* open).claude();
          yield* restarted.snapshot.refresh;
          expect((yield* restarted.snapshot.getSnapshot).usageLimits).toBeUndefined();
        }
      }),
  );

  it.effect("does not mistake the only cached profile for the current Claude default", () =>
    Effect.promise(async () => {
      const old = {
        engine: "claude" as const,
        checkedAt: "2026-12-27T12:00:00.000Z",
        accountId: "fixture-a",
        email: "a@example.com",
        windows: [{ id: "seven_day", kind: "weekly" as const, label: "Weekly", usedPercent: 23 }],
      };
      const active = {
        ...old,
        accountId: "fixture-b",
        email: "b@example.com",
        windows: [{ ...old.windows[0]!, usedPercent: 79 }],
      };
      const unexpected = async (): Promise<never> => {
        throw new Error("An explicit or resolved snapshot needs no account lookup");
      };
      const resolved = await resolveRemoteLimitsResponse(
        { snapshot: active, limits: [old] },
        "claude",
        undefined,
        unexpected,
      );
      expect(resolved.usageLimits.windows).toEqual(active.windows);
      const explicit = await resolveRemoteLimitsResponse(
        { limits: [old, active] },
        "claude",
        old.accountId,
        unexpected,
      );
      expect(explicit.usageLimits.windows).toEqual(old.windows);
      const lookup = async () => ({ accountId: active.accountId, email: active.email });
      for (const limits of [[old], [{ ...old, accountId: active.accountId }]]) {
        const stale = await resolveRemoteLimitsResponse({ limits }, "claude", undefined, lookup);
        expect(stale.accountId).toBe(active.accountId);
        expect(stale.usageLimits).toMatchObject({
          windows: [],
          unavailable: { reason: "probeFailed" },
        });
      }
      const unconfirmed = await resolveRemoteLimitsResponse(
        { limits: [old] },
        "claude",
        undefined,
        async () => undefined,
      );
      expect(unconfirmed.usageLimits.windows).toEqual([]);
      const selected = await resolveRemoteLimitsResponse(
        { limits: [old, active] },
        "claude",
        undefined,
        lookup,
      );
      expect(selected.usageLimits.windows).toEqual(active.windows);
    }),
  );

  it.effect(
    "keeps health and limits probes idle for 24 hours under active demand on all three drivers",
    () =>
      Effect.gen(function* () {
        const {
          simulation,
          sessionAccount,
          open,
          idleDay,
          limits,
          requests,
          remote,
          stateDir,
          host,
        } = yield* remoteUsageFixture("remote-claude");
        const first = yield* open;
        const drivers = yield* first.all;
        const [codex, claude, agy] = drivers;
        for (const driver of drivers) {
          expect(driver.isRemote).toBe(true);
          yield* driver.snapshot.refresh;
          const snapshot = yield* driver.snapshot.getSnapshot;
          expect(snapshot.installed, snapshot.message).toBe(true);
          expect(snapshot.status, snapshot.message).not.toBe("error");
          const commands = snapshot.slashCommands.map((command) => command.name);
          if (driver === claude) expect(commands).toEqual(["compact", "review"]);
          if (driver === codex) expect(commands).toContain("compact");
        }
        expect(limits).toEqual([]);
        expect(requests).toContain("account/read");
        expect(requests).not.toContain("account/rateLimits/read");
        yield* idleDay("cold start");
        simulation.failProbe = true;
        for (const driver of drivers) {
          yield* driver.snapshot.refreshUsage!({ fresh: true });
          expect((yield* driver.snapshot.getSnapshot).usageLimits?.unavailable?.reason).toBe(
            "probeFailed",
          );
        }
        expect(limits.splice(0)).toEqual(["codex:true", "claude:true", "agy:true"]);
        yield* idleDay("failed probes");
        simulation.failProbe = false;
        const completed = Effect.forEach(drivers, (driver) =>
          driver.onTurnCompleted!(
            driver === agy
              ? ({ status: "completed", account: sessionAccount() } as Parameters<
                  NonNullable<typeof driver.onTurnCompleted>
                >[0])
              : { status: "completed" },
          ),
        );
        yield* completed;
        expect(limits).toEqual(["codex:true", "claude:true", "agy:true"]);
        yield* TestClock.adjust("179999 millis");
        yield* completed;
        expect(limits).toHaveLength(3);
        yield* TestClock.adjust("1 millis");
        yield* completed;
        expect(limits.slice(3)).toEqual(["codex:true", "claude:true", "agy:true"]);
        yield* idleDay("loaded windows");
        expect(limits).toHaveLength(6);
        for (const driver of drivers) {
          yield* driver.snapshot.refreshUsage!({ fresh: true });
        }
        yield* completed;
        expect(limits).toHaveLength(9);
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        simulation.failProbe = true;
        yield* claude.onTurnCompleted!({ status: "failed", isUsageLimit: true });
        expect(limits).toHaveLength(10);
        expect((yield* claude.snapshot.getSnapshot).usageLimits?.unavailable?.reason).toBe(
          "probeFailed",
        );
        simulation.failProbe = false;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cacheDir = path.join(host.paths.providerStatusCacheDir, "remote-usage");
        const cacheFiles = yield* fs.readDirectory(cacheDir);
        expect(cacheFiles).toHaveLength(3);
        for (const file of cacheFiles) {
          const contents = yield* fs.readFileString(path.join(cacheDir, file));
          for (const value of [
            remote.remotePairingToken,
            remote.remoteDeviceId,
            "test@example.com",
            simulation.accountId,
            stateDir,
          ]) {
            expect(file.includes(value) || contents.includes(value)).toBe(false);
          }
        }
        const restart = yield* open;
        const reopened = yield* restart.all;
        for (const driver of reopened) {
          yield* driver.snapshot.refresh;
          const cached = (yield* driver.snapshot.getSnapshot).usageLimits;
          expect(cached).toEqual({
            checkedAt,
            windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 23 }],
          });
          yield* driver.snapshot.refresh;
          expect((yield* driver.snapshot.getSnapshot).usageLimits).toEqual(cached);
          yield* driver.onTurnCompleted!({ status: "completed" });
        }
        expect(limits).toHaveLength(10);
        for (const changes of [
          { remoteAccountId: "another" },
          { remoteDeviceId: "another-device" },
          { remotePairingToken: "fixture-replacement" },
          { remoteWorkspaceUrl: "wss://other.example/ws" },
        ]) {
          const replaced = yield* restart.claude(changes);
          yield* replaced.snapshot.refresh;
          expect((yield* replaced.snapshot.getSnapshot).usageLimits).toBeUndefined();
        }
        yield* idleDay("warm restart");
        expect(limits).toHaveLength(10);
        const [restoredCodex, restoredClaude, restoredAgy] = reopened;
        for (const [id, kind] of [
          ["five_hour", "session"],
          ["seven_day", "weekly"],
        ] as const) {
          yield* restoredClaude.snapshot.applyUsageLimits({
            sourceAccount: sessionAccount(),
            checkedAt: DateTime.formatIso(yield* DateTime.now),
            windows: [{ id, kind, label: id, usedPercent: 50 }],
          });
          const windows = (yield* restoredClaude.snapshot.getSnapshot).usageLimits?.windows;
          expect(windows?.map((window) => window.id).toSorted()).toEqual([
            "five_hour",
            "seven_day",
          ]);
        }
        yield* restoredClaude.onTurnCompleted!({ status: "completed" });
        expect(limits).toHaveLength(10);
        yield* TestClock.adjust("3 minutes");
        yield* restoredClaude.snapshot.applyUsageLimits({
          sourceAccount: sessionAccount(),
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 51 }],
        });
        yield* restoredClaude.onTurnCompleted!({ status: "completed" });
        expect(limits.slice(10)).toEqual(["claude:true"]);
        simulation.allowed = false;
        for (const driver of [restoredCodex, restoredClaude, restoredAgy]) {
          expect((yield* driver.snapshot.getSnapshot).usageLimits?.windows ?? []).toEqual([]);
          yield* driver.onTurnCompleted!({ status: "completed" });
        }
        yield* idleDay("usage access denied");
        expect(limits).toHaveLength(11);
      }),
  );

  it.effect(
    "keeps Claude stream reports bound to the opening ACK across live default changes",
    () =>
      Effect.gen(function* () {
        const { simulation, sessionAccount, open, limits } =
          yield* remoteUsageFixture("live-claude");
        simulation.fullPlan = true;
        const runtime = yield* open;
        const driver = yield* runtime.claude();
        const { snapshot } = driver;
        yield* snapshot.refresh;
        const start = createClaudeUsageSessions(snapshot);
        const old = yield* start;
        yield* runtime.attach(old, "old");
        yield* snapshot.refreshUsage!({ fresh: true });
        const readings = snapshot.getSnapshot.pipe(
          Effect.map((provider) =>
            provider.usageLimits?.windows.map((window) => window.usedPercent),
          ),
        );
        expect(yield* readings).toEqual([8, 23]);
        const report = Effect.fnUntraced(function* (
          session: ClaudeUsageSession,
          utilization: number,
        ) {
          const update = claudeRateLimitEventToUpdate(
            { status: "allowed", rateLimitType: "five_hour", utilization },
            { overageIncluded: undefined },
          )!;
          yield* session.report({ ...update, checkedAt: DateTime.formatIso(yield* DateTime.now) });
        });
        const delayed = yield* start;
        const oldIdentity = sessionAccount();
        yield* TestClock.adjust("1 minute");
        simulation.accountId = "fixture-b";
        const active = yield* start;
        yield* runtime.attach(active, "new");
        expect(yield* readings).toBeUndefined();
        yield* report(active, 0.62);
        expect(yield* readings).toEqual([62]);
        yield* delayed.confirm(oldIdentity);
        yield* report(delayed, 0.11);
        expect(yield* readings).toEqual([62]);
        yield* snapshot.refreshUsage!({ fresh: true });
        expect(yield* readings).toEqual([62, 79]);
        yield* report(old, 0.11);
        const legacy = yield* start;
        simulation.metadataAvailable = false;
        yield* runtime.attach(legacy, "legacy");
        simulation.metadataAvailable = true;
        yield* report(legacy, 0.12);
        yield* snapshot.applyUsageLimits({
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 13 }],
        });
        expect(yield* readings).toEqual([62, 79]);
        const restarted = yield* (yield* open).claude();
        yield* restarted.snapshot.refresh;
        const cached = (yield* restarted.snapshot.getSnapshot).usageLimits;
        expect(cached?.windows.map((window) => window.usedPercent)).toEqual([62, 79]);
        expect(limits).toEqual(["claude:true", "claude:true"]);
      }),
  );

  it.effect("keeps the account confirmed by a manual read ahead of a delayed Claude ACK", () =>
    Effect.gen(function* () {
      const { simulation, sessionAccount, open } = yield* remoteUsageFixture("delayed-claude");
      simulation.fullPlan = true;
      const { snapshot } = yield* (yield* open).claude();
      yield* snapshot.refresh;
      yield* snapshot.refreshUsage!({ fresh: true });
      const pending = yield* createClaudeUsageSessions(snapshot);
      const original = sessionAccount();
      simulation.accountId = "fixture-b";
      yield* TestClock.adjust("1 minute");
      yield* snapshot.refreshUsage!({ fresh: true });
      yield* pending.confirm(original);
      yield* pending.report({
        checkedAt: DateTime.formatIso(yield* DateTime.now),
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 11 }],
      });
      const live = yield* snapshot.getSnapshot;
      expect(live.auth.remoteAccountFingerprint).toBe(sessionAccount().remoteAccountFingerprint);
      expect(live.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([62, 79]);
    }),
  );

  it.effect(
    "isolates restored Claude windows and cooldowns across Host default account changes",
    () =>
      Effect.gen(function* () {
        const { simulation, sessionAccount, open, limits } =
          yield* remoteUsageFixture("switch-claude");
        const initial = yield* open;
        const original = yield* initial.claude();
        yield* original.snapshot.refresh;
        yield* original.snapshot.refreshUsage!({ fresh: true });
        expect((yield* original.snapshot.getSnapshot).usageLimits?.windows).toMatchObject([
          { id: "seven_day", usedPercent: 23 },
        ]);
        yield* TestClock.adjust("1 minute");
        // Both profiles deliberately have the same email.
        simulation.accountId = "fixture-b";
        simulation.metadataAvailable = false;
        const restarted = yield* open;
        const switched = yield* restarted.claude();
        const update = claudeRateLimitEventToUpdate(
          { status: "allowed", rateLimitType: "five_hour", utilization: 0.62 },
          { overageIncluded: undefined },
        )!;
        const tick = Effect.gen(function* () {
          yield* switched.snapshot.applyUsageLimits({
            ...update,
            sourceAccount: sessionAccount(),
            checkedAt: DateTime.formatIso(yield* DateTime.now),
          });
        });
        yield* switched.snapshot.refresh;
        yield* tick;
        expect((yield* switched.snapshot.getSnapshot).usageLimits).toBeUndefined();
        simulation.metadataAvailable = true;
        yield* switched.snapshot.refresh;
        expect((yield* switched.snapshot.getSnapshot).usageLimits).toBeUndefined();
        yield* tick;
        expect((yield* switched.snapshot.getSnapshot).usageLimits?.windows).toMatchObject([
          { id: "five_hour", usedPercent: 62 },
        ]);
        yield* switched.onTurnCompleted!({ status: "completed" });
        expect(limits.slice(1)).toEqual(["claude:true"]);
        yield* tick;
        expect((yield* switched.snapshot.getSnapshot).usageLimits?.windows).toMatchObject([
          { id: "five_hour", usedPercent: 62 },
          { id: "seven_day", usedPercent: 79 },
        ]);
        simulation.accountId = "fixture-a";
        yield* switched.snapshot.refresh;
        expect((yield* switched.snapshot.getSnapshot).usageLimits).toBeUndefined();
        yield* tick;
        yield* switched.onTurnCompleted!({ status: "completed" });
        expect(limits.slice(2)).toEqual(["claude:true"]);
        simulation.email = "other@example.com";
        yield* switched.snapshot.refresh;
        expect((yield* switched.snapshot.getSnapshot).usageLimits).toBeUndefined();
        yield* switched.onTurnCompleted!({ status: "completed" });
        expect(limits.slice(3)).toEqual(["claude:true"]);
        simulation.email = "";
        yield* switched.snapshot.refresh;
        expect((yield* switched.snapshot.getSnapshot).usageLimits).toBeUndefined();
        yield* tick;
        expect((yield* switched.snapshot.getSnapshot).usageLimits?.windows).toMatchObject([
          { id: "five_hour", usedPercent: 62 },
        ]);
        simulation.email = "third@example.com";
        yield* switched.snapshot.refresh;
        expect((yield* switched.snapshot.getSnapshot).usageLimits).toBeUndefined();
        yield* switched.onTurnCompleted!({ status: "completed" });
        expect(limits.slice(4)).toEqual(["claude:true"]);
      }),
  );
});
