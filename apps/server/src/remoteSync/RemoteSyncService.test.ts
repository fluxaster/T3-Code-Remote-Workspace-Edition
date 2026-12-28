import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  remoteAccountDefaults,
  remoteInstanceHost,
  explicitRemoteAccountId,
} from "@t3tools/shared/remoteWorkspace";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Fiber from "effect/Fiber";
import { HttpRouter, HttpServerRequest } from "effect/http";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

import {
  buildInitialSyncedAccountMap,
  layerSyncAccountsRoute,
  isRemoteSyncSourceInstanceStillBound,
  resolveAutoBackupRemoteSyncTarget,
  resolveRemoteSyncTarget,
  resolveSyncedAccountTargetInstanceId,
  synthesizeSyncedAccountInstance,
  verifyExpectedHostWsUrl,
} from "./RemoteSyncService.ts";
import { remoteWorkspaceFor, ServerSettingsService } from "../serverSettings.ts";
import { resolveRemoteWorkspaceConfig } from "../remote/remoteWorkspaceConfig.ts";

const defaultAccounts = remoteAccountDefaults([
  { engine: "codex", accountId: "default", isDefault: true },
  { engine: "claude", accountId: "default", isDefault: true },
]);

describe("RemoteSyncService auto-backup target binding & incremental project overrides (R24-P0-01, R24-P1-01)", () => {
  it.effect(
    "resolves bound auto-backup target strictly and halts on host change, disable, or multi-host ambiguity (R24-P0-01)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-sync-test-" });
        const codexId = ProviderInstanceId.make("codex");
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const baseSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          remoteCloudAutoBackupEnabled: true,
          providerInstances: {
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {
                remoteExecutionMode: "remote",
                remoteWorkspaceUrl: "wss://203.0.113.10:52018/ws",
                remotePairingToken: "t3sk_hosta_1234567890abcdefghij",
              },
            },
            [claudeId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: {
                remoteExecutionMode: "remote",
                remoteWorkspaceUrl: "wss://198.51.100.20:52018/ws",
                remotePairingToken: "t3sk_hostb_1234567890abcdefghij",
              },
            },
          },
        };

        expect(resolveAutoBackupRemoteSyncTarget(baseSettings, tmpDir)).toBeNull();

        const boundA: ServerSettings = {
          ...baseSettings,
          remoteCloudAutoBackupTargetInstanceId: codexId,
          remoteCloudAutoBackupTargetHostUrl: "wss://203.0.113.10:52018/ws",
        };
        const resolvedA = resolveAutoBackupRemoteSyncTarget(boundA, tmpDir);
        expect(resolvedA?.wsUrl).toBe("wss://203.0.113.10:52018/ws");

        const movedHost: ServerSettings = {
          ...boundA,
          providerInstances: {
            ...boundA.providerInstances,
            [codexId]: {
              ...boundA.providerInstances[codexId]!,
              config: {
                remoteExecutionMode: "remote",
                remoteWorkspaceUrl: "wss://198.51.100.99:52018/ws",
                remotePairingToken: "t3sk_hosta_1234567890abcdefghij",
              },
            },
          },
        };
        expect(resolveAutoBackupRemoteSyncTarget(movedHost, tmpDir)).toBeNull();

        const disabledBound: ServerSettings = {
          ...boundA,
          providerInstances: {
            ...boundA.providerInstances,
            [codexId]: {
              ...boundA.providerInstances[codexId]!,
              enabled: false,
            },
          },
        };
        expect(resolveAutoBackupRemoteSyncTarget(disabledBound, tmpDir)).toBeNull();

        // R25-P2-01: Incomplete binding (instanceId without hostUrl OR hostUrl without instanceId) MUST halt!
        expect(
          resolveAutoBackupRemoteSyncTarget(
            {
              ...baseSettings,
              remoteCloudAutoBackupTargetInstanceId: codexId,
              remoteCloudAutoBackupTargetHostUrl: "",
            },
            tmpDir,
          ),
        ).toBeNull();
        expect(
          resolveAutoBackupRemoteSyncTarget(
            {
              ...baseSettings,
              remoteCloudAutoBackupTargetInstanceId: "",
              remoteCloudAutoBackupTargetHostUrl: "wss://203.0.113.10:52018/ws",
            },
            tmpDir,
          ),
        ).toBeNull();

        // R25-P1-03: Malformed URL MUST return null cleanly without throwing synchronous defects!
        const badUrlSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          remoteCloudAutoBackupEnabled: true,
          providerInstances: {
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {
                remoteExecutionMode: "remote",
                remoteWorkspaceUrl: "http://[invalid::url",
                remotePairingToken: "t3sk_hosta_1234567890abcdefghij",
              },
            },
          },
        };
        expect(resolveRemoteSyncTarget(badUrlSettings, tmpDir, codexId)).toBeNull();
        expect(resolveAutoBackupRemoteSyncTarget(badUrlSettings, tmpDir)).toBeNull();

        // R25-P0-01 + R26-P0-02: expectedHostWsUrl is MANDATORY and must match resolved Host URL!
        expect(verifyExpectedHostWsUrl(resolvedA!, "wss://203.0.113.10:52018/ws")).toEqual({
          ok: true,
        });
        expect(verifyExpectedHostWsUrl(resolvedA!, undefined).ok).toBe(false);
        expect(verifyExpectedHostWsUrl(resolvedA!, null).ok).toBe(false);
        expect(verifyExpectedHostWsUrl(resolvedA!, "").ok).toBe(false);
        expect(verifyExpectedHostWsUrl(resolvedA!, "wss://198.51.100.20:52018/ws").ok).toBe(false);
        expect(verifyExpectedHostWsUrl(resolvedA!, "http://[invalid").ok).toBe(false);

        // R26-P0-01: Legacy unbound auto-backup MUST halt when ANY enabled remote instance has an empty URL!
        const clearedUrlSettings: ServerSettings = {
          ...baseSettings,
          providerInstances: {
            ...baseSettings.providerInstances,
            [codexId]: {
              ...baseSettings.providerInstances[codexId]!,
              config: {
                remoteExecutionMode: "remote",
                remoteWorkspaceUrl: "",
                remotePairingToken: "t3sk_hosta_1234567890abcdefghij",
              },
            },
          },
        };
        expect(resolveAutoBackupRemoteSyncTarget(clearedUrlSettings, tmpDir)).toBeNull();

        // R26-P1-01: Source binding check fails immediately once instance disconnects or switches host!
        expect(
          isRemoteSyncSourceInstanceStillBound(boundA, codexId, "wss://203.0.113.10:52018/ws"),
        ).toBe(true);
        expect(
          isRemoteSyncSourceInstanceStillBound(movedHost, codexId, "wss://203.0.113.10:52018/ws"),
        ).toBe(false);
        expect(
          isRemoteSyncSourceInstanceStillBound(
            disabledBound,
            codexId,
            "wss://203.0.113.10:52018/ws",
          ),
        ).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("merges projectProviderInstanceOverrides incrementally without clobbering sibling instances (R24-P1-01)", () => {
    const projectId = ProjectId.make("proj-a");
    const codexId = ProviderInstanceId.make("codex");
    const claudeId = ProviderInstanceId.make("claudeAgent");

    const s0 = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectProviderInstanceOverrides: {
        [projectId]: { [codexId]: { enabled: true } },
      },
    });
    const s1 = applyServerSettingsPatch(s0, {
      projectProviderInstanceOverrides: {
        [projectId]: { [codexId]: { enabled: false } },
      },
    });
    const s2 = applyServerSettingsPatch(s1, {
      projectProviderInstanceOverrides: {
        [projectId]: { [claudeId]: { enabled: true } },
      },
    });

    expect(s2.projectSettingsOverrides[projectId]?.providerInstances).toEqual({
      [codexId]: { enabled: false },
      [claudeId]: { enabled: true },
    });

    const s3 = applyServerSettingsPatch(s2, {
      projectProviderInstanceOverrides: {
        [projectId]: { [codexId]: null },
      },
    });
    expect(s3.projectSettingsOverrides[projectId]?.providerInstances).toEqual({
      [claudeId]: { enabled: true },
    });
  });

  it.effect(
    "enforces explicit valid binding when enabling auto-backup and supports atomic sync-account synthesis (R27-P0-02, R27-P1-01)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-sync-r28-" });
        const codexId = ProviderInstanceId.make("codex");
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const hostA = "wss://203.0.113.10:52018/ws";
        const hostB = "wss://198.51.100.20:52018/ws";

        const settingsSvc = yield* ServerSettingsService;

        // R27-P0-02: Legacy client trying to enable auto-backup without explicit binding in the same patch MUST fail!
        const legacyEnableExit = yield* settingsSvc
          .updateSettings({ remoteCloudAutoBackupEnabled: true })
          .pipe(Effect.result);
        expect(legacyEnableExit._tag).toBe("Failure");

        // Mismatched URL MUST fail!
        const mismatchEnableExit = yield* settingsSvc
          .updateSettings({
            remoteCloudAutoBackupEnabled: true,
            remoteCloudAutoBackupTargetInstanceId: codexId,
            remoteCloudAutoBackupTargetHostUrl: hostB,
          })
          .pipe(Effect.result);
        expect(mismatchEnableExit._tag).toBe("Failure");

        // Explicit matching binding succeeds!
        const validEnable = yield* settingsSvc.updateSettings({
          remoteCloudAutoBackupEnabled: true,
          remoteCloudAutoBackupTargetInstanceId: codexId,
          remoteCloudAutoBackupTargetHostUrl: hostA,
        });
        expect(validEnable.remoteCloudAutoBackupEnabled).toBe(true);
        expect(validEnable.remoteCloudAutoBackupTargetInstanceId).toBe(codexId);

        // Disabling auto-backup without binding fields remains allowed!
        const disabledOk = yield* settingsSvc.updateSettings({
          remoteCloudAutoBackupEnabled: false,
        });
        expect(disabledOk.remoteCloudAutoBackupEnabled).toBe(false);

        // Re-enabling without binding fields (even though stale binding remains stored) MUST fail!
        const staleReEnableExit = yield* settingsSvc
          .updateSettings({ remoteCloudAutoBackupEnabled: true })
          .pipe(Effect.result);
        expect(staleReEnableExit._tag).toBe("Failure");

        // R27-P1-01: synthesizeSyncedAccountInstance preserves usageAccess & rejects concurrent local/disable/delete/account drift!
        const initialSettings = yield* settingsSvc.getSettings;
        const target = resolveRemoteSyncTarget(initialSettings, tmpDir, codexId)!;
        expect(target).not.toBeNull();

        // Preserves non-sync attributes (e.g. usageAccess: "denied") modified concurrently on target.
        yield* settingsSvc.updateProviderInstance({
          operation: "upsert",
          instanceId: claudeId,
          instance: {
            ...initialSettings.providerInstances[claudeId]!,
            usageAccess: "denied",
          },
        });
        const preservedRes = yield* settingsSvc.updateProviderInstanceWithCurrent(
          claudeId,
          (current) => {
            const next = synthesizeSyncedAccountInstance({
              currentSettings: current,
              initialInstances: initialSettings.providerInstances,
              sourceInstanceId: codexId,
              defaults: defaultAccounts,
              target,
              instanceId: claudeId,
              driver: ProviderDriverKind.make("claudeAgent"),
              cleanAccountId: "default",
              defaultDisplayName: undefined,
            });
            return next ? { kind: "upsert", instance: next } : { kind: "skip" };
          },
        );
        expect(preservedRes.applied).toBe(true);
        expect(preservedRes.settings.providerInstances[claudeId]?.usageAccess).toBe("denied");

        // Concurrent switch of Claude to local -> skip (conflict)!
        yield* settingsSvc.updateProviderInstance({
          operation: "upsert",
          instanceId: claudeId,
          instance: {
            ...preservedRes.settings.providerInstances[claudeId]!,
            config: {
              ...(preservedRes.settings.providerInstances[claudeId]!.config as Record<
                string,
                unknown
              >),
              remoteExecutionMode: "local",
            },
          },
        });
        const localConflict = yield* settingsSvc.updateProviderInstanceWithCurrent(
          claudeId,
          (current) => {
            const next = synthesizeSyncedAccountInstance({
              currentSettings: current,
              initialInstances: initialSettings.providerInstances,
              sourceInstanceId: codexId,
              defaults: defaultAccounts,
              target,
              instanceId: claudeId,
              driver: ProviderDriverKind.make("claudeAgent"),
              cleanAccountId: "default",
              defaultDisplayName: undefined,
            });
            return next ? { kind: "upsert", instance: next } : { kind: "skip" };
          },
        );
        expect(localConflict.applied).toBe(false);
        expect(
          (localConflict.settings.providerInstances[claudeId]?.config as Record<string, unknown>)
            ?.remoteExecutionMode,
        ).toBe("local");

        // Concurrent delete of Claude -> skip (never recreate)!
        yield* settingsSvc.updateProviderInstance({
          operation: "remove",
          instanceId: claudeId,
        });
        const deleteConflict = yield* settingsSvc.updateProviderInstanceWithCurrent(
          claudeId,
          (current) => {
            const next = synthesizeSyncedAccountInstance({
              currentSettings: current,
              initialInstances: initialSettings.providerInstances,
              sourceInstanceId: codexId,
              defaults: defaultAccounts,
              target,
              instanceId: claudeId,
              driver: ProviderDriverKind.make("claudeAgent"),
              cleanAccountId: "default",
              defaultDisplayName: undefined,
            });
            return next ? { kind: "upsert", instance: next } : { kind: "skip" };
          },
        );
        expect(deleteConflict.applied).toBe(false);
        expect(deleteConflict.settings.providerInstances[claudeId]).toBeUndefined();
      }).pipe(
        Effect.provide(
          Layer.merge(
            NodeServices.layer,
            ServerSettingsService.layerTest({
              remoteCloudAutoBackupEnabled: false,
              remoteCloudAutoBackupTargetInstanceId: "claudeAgent",
              remoteCloudAutoBackupTargetHostUrl: "wss://198.51.100.20:52018/ws",
              providerInstances: {
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                  config: {
                    remoteExecutionMode: "remote",
                    remoteWorkspaceUrl: "wss://203.0.113.10:52018/ws",
                    remotePairingToken: "t3sk_hosta_1234567890abcdefghij",
                  },
                },
                [ProviderInstanceId.make("claudeAgent")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  enabled: true,
                  config: {
                    remoteExecutionMode: "remote",
                    remoteWorkspaceUrl: "wss://203.0.113.10:52018/ws",
                    remotePairingToken: "t3sk_hosta_1234567890abcdefghij",
                  },
                },
              },
            }),
          ),
        ),
      ),
  );

  it.effect(
    "locks originally bound accounts to their initial instance ID on pre-slot-selection conflicts (R28-P1-01) and allocates independent slot when default slot holds a non-default account (R28-P1-02)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-sync-r28-p1-" });
        const codexId = ProviderInstanceId.make("codex");
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const customClaudeId = ProviderInstanceId.make("claude-remote-team");
        const hostA = "wss://203.0.113.10:52018/ws";
        const hostB = "wss://198.51.100.20:52018/ws";

        // R28-P1-01: Pre-slot-selection concurrent mutations MUST keep original instance ID and conflict inside lock!
        const initialSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {
                remoteExecutionMode: "remote",
                remoteWorkspaceUrl: hostA,
                remotePairingToken: "t3sk_hosta_1234567890abcdefghij",
                remoteAccountId: "default",
              },
            },
            [claudeId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: {
                remoteExecutionMode: "remote",
                remoteWorkspaceUrl: hostA,
                remotePairingToken: "t3sk_hosta_1234567890abcdefghij",
                remoteAccountId: "default",
              },
            },
            [customClaudeId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: {
                remoteExecutionMode: "remote",
                remoteWorkspaceUrl: hostA,
                remotePairingToken: "t3sk_hosta_1234567890abcdefghij",
                remoteAccountId: "team",
              },
            },
          },
        };
        const target = resolveRemoteSyncTarget(initialSettings, tmpDir, codexId)!;
        const initialMap = buildInitialSyncedAccountMap(
          initialSettings.providerInstances,
          hostA,
          defaultAccounts,
        );

        const defaults = remoteAccountDefaults([
          { engine: "codex", accountId: "default", isDefault: true },
          { engine: "claude", accountId: "default", isDefault: false },
          { engine: "claude", accountId: "Work", isDefault: true },
        ]);
        const driver = ProviderDriverKind.make("claudeAgent");
        const dynamic = {
          driver,
          config: { remoteWorkspaceUrl: hostA, remoteAccountId: "" },
        };
        const initialInstances: ServerSettings["providerInstances"] = {
          ...initialSettings.providerInstances,
          [claudeId]: dynamic,
        };
        const pinned = buildInitialSyncedAccountMap(initialInstances, hostA, defaults);
        function syncDynamic(
          latestInstances: ServerSettings["providerInstances"],
          cleanAccountId: string,
        ) {
          const instanceId = resolveSyncedAccountTargetInstanceId({
            initialAccountInstanceIds: pinned,
            initialInstances,
            latestInstances,
            driver,
            defaults,
            enginePrefix: "claude",
            normalizedHostWsUrl: hostA,
            cleanAccountId,
          });
          const instance = synthesizeSyncedAccountInstance({
            currentSettings: { ...initialSettings, providerInstances: latestInstances },
            initialInstances,
            sourceInstanceId: codexId,
            defaults,
            target,
            instanceId,
            driver,
            cleanAccountId,
            defaultDisplayName: undefined,
          });
          return { instanceId, instance };
        }
        const firstNewSlot = (cleanAccountId: string) =>
          resolveSyncedAccountTargetInstanceId({
            initialAccountInstanceIds: new Map(),
            initialInstances: {},
            latestInstances: {},
            driver,
            defaults,
            enginePrefix: "claude",
            normalizedHostWsUrl: hostA,
            cleanAccountId,
          });
        expect(firstNewSlot("work")).toBe(claudeId);
        expect(firstNewSlot("default")).toBe("claude-remote-default");
        const literal = syncDynamic(initialInstances, "default");
        expect(literal.instanceId).not.toBe(claudeId);
        expect(literal.instance?.config).toMatchObject({ remoteAccountId: "default" });
        const following = syncDynamic(initialInstances, "work");
        expect(following.instanceId).toBe(claudeId);
        expect(following.instance?.config).toMatchObject({ remoteAccountId: "" });
        for (const latest of [
          { [codexId]: initialInstances[codexId]! },
          {
            ...initialInstances,
            [claudeId]: { ...dynamic, config: { remoteExecutionMode: "local" } },
          },
          {
            ...initialInstances,
            [claudeId]: { ...dynamic, config: { ...dynamic.config, remoteAccountId: "default" } },
          },
        ]) {
          expect(syncDynamic(latest, "work")).toEqual({ instanceId: claudeId, instance: null });
        }

        // Case 1: Default Claude switched to local before host returned accounts -> MUST still target `claudeAgent` and return null!
        const localClaudeSettings: ServerSettings = {
          ...initialSettings,
          providerInstances: {
            ...initialSettings.providerInstances,
            [claudeId]: {
              ...initialSettings.providerInstances[claudeId]!,
              config: { remoteExecutionMode: "local" },
            },
          },
        };
        const resolvedLocalConflictId = resolveSyncedAccountTargetInstanceId({
          defaults: defaultAccounts,
          initialAccountInstanceIds: initialMap,
          initialInstances: initialSettings.providerInstances,
          latestInstances: localClaudeSettings.providerInstances,
          driver: ProviderDriverKind.make("claudeAgent"),
          enginePrefix: "claude",
          normalizedHostWsUrl: hostA,
          cleanAccountId: "default",
        });
        expect(resolvedLocalConflictId).toBe(claudeId);
        expect(
          synthesizeSyncedAccountInstance({
            currentSettings: localClaudeSettings,
            initialInstances: initialSettings.providerInstances,
            sourceInstanceId: codexId,
            defaults: defaultAccounts,
            target,
            instanceId: resolvedLocalConflictId,
            driver: ProviderDriverKind.make("claudeAgent"),
            cleanAccountId: "default",
            defaultDisplayName: undefined,
          }),
        ).toBeNull();

        // Case 2: Default Claude re-hosted to Host B before slot selection -> MUST still target `claudeAgent` and return null!
        const rehostedClaudeSettings: ServerSettings = {
          ...initialSettings,
          providerInstances: {
            ...initialSettings.providerInstances,
            [claudeId]: {
              ...initialSettings.providerInstances[claudeId]!,
              config: {
                remoteExecutionMode: "remote",
                remoteWorkspaceUrl: hostB,
                remotePairingToken: "t3sk_hostb_1234567890abcdefghij",
                remoteAccountId: "default",
              },
            },
          },
        };
        const resolvedRehostId = resolveSyncedAccountTargetInstanceId({
          defaults: defaultAccounts,
          initialAccountInstanceIds: initialMap,
          initialInstances: initialSettings.providerInstances,
          latestInstances: rehostedClaudeSettings.providerInstances,
          driver: ProviderDriverKind.make("claudeAgent"),
          enginePrefix: "claude",
          normalizedHostWsUrl: hostA,
          cleanAccountId: "default",
        });
        expect(resolvedRehostId).toBe(claudeId);
        expect(
          synthesizeSyncedAccountInstance({
            currentSettings: rehostedClaudeSettings,
            initialInstances: initialSettings.providerInstances,
            sourceInstanceId: codexId,
            defaults: defaultAccounts,
            target,
            instanceId: resolvedRehostId,
            driver: ProviderDriverKind.make("claudeAgent"),
            cleanAccountId: "default",
            defaultDisplayName: undefined,
          }),
        ).toBeNull();

        // Case 3: Custom Claude instance deleted before slot selection -> MUST still target `claude-remote-team` and return null (never recreate in default slot)!
        const deletedCustomInstances = { ...initialSettings.providerInstances };
        delete deletedCustomInstances[customClaudeId];
        const deletedCustomSettings: ServerSettings = {
          ...initialSettings,
          providerInstances: deletedCustomInstances,
        };
        const resolvedDeletedCustomId = resolveSyncedAccountTargetInstanceId({
          defaults: defaultAccounts,
          initialAccountInstanceIds: initialMap,
          initialInstances: initialSettings.providerInstances,
          latestInstances: deletedCustomSettings.providerInstances,
          driver: ProviderDriverKind.make("claudeAgent"),
          enginePrefix: "claude",
          normalizedHostWsUrl: hostA,
          cleanAccountId: "team",
        });
        expect(resolvedDeletedCustomId).toBe(customClaudeId);
        expect(
          synthesizeSyncedAccountInstance({
            currentSettings: deletedCustomSettings,
            initialInstances: initialSettings.providerInstances,
            sourceInstanceId: codexId,
            defaults: defaultAccounts,
            target,
            instanceId: resolvedDeletedCustomId,
            driver: ProviderDriverKind.make("claudeAgent"),
            cleanAccountId: "team",
            defaultDisplayName: "Claude · Team",
          }),
        ).toBeNull();

        // Case 4: Custom Claude switched to local -> MUST still target `claude-remote-team` and return null!
        const localCustomSettings: ServerSettings = {
          ...initialSettings,
          providerInstances: {
            ...initialSettings.providerInstances,
            [customClaudeId]: {
              ...initialSettings.providerInstances[customClaudeId]!,
              config: { remoteExecutionMode: "local" },
            },
          },
        };
        const resolvedLocalCustomId = resolveSyncedAccountTargetInstanceId({
          defaults: defaultAccounts,
          initialAccountInstanceIds: initialMap,
          initialInstances: initialSettings.providerInstances,
          latestInstances: localCustomSettings.providerInstances,
          driver: ProviderDriverKind.make("claudeAgent"),
          enginePrefix: "claude",
          normalizedHostWsUrl: hostA,
          cleanAccountId: "team",
        });
        expect(resolvedLocalCustomId).toBe(customClaudeId);
        expect(
          synthesizeSyncedAccountInstance({
            currentSettings: localCustomSettings,
            initialInstances: initialSettings.providerInstances,
            sourceInstanceId: codexId,
            defaults: defaultAccounts,
            target,
            instanceId: resolvedLocalCustomId,
            driver: ProviderDriverKind.make("claudeAgent"),
            cleanAccountId: "team",
            defaultDisplayName: "Claude · Team",
          }),
        ).toBeNull();

        // R28-P1-02: Default `codex` slot bound to non-default account `"work"` -> syncing `["default", "work", "team"]`
        // allocates an independent slot for `"default"`, updates `"work"` in place on `codex`, and adds `"team"` cleanly!
        const workDefaultSlotSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [codexId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {
                remoteExecutionMode: "remote",
                remoteWorkspaceUrl: hostA,
                remotePairingToken: "t3sk_hosta_1234567890abcdefghij",
                remoteAccountId: "work",
              },
            },
          },
        };
        const workTarget = resolveRemoteSyncTarget(workDefaultSlotSettings, tmpDir, codexId)!;
        const workInitialMap = buildInitialSyncedAccountMap(
          workDefaultSlotSettings.providerInstances,
          hostA,
          defaultAccounts,
        );

        const mutableWorkInstances = { ...workDefaultSlotSettings.providerInstances };
        const syncedIds: Record<string, string> = {};
        for (const acctId of ["default", "work", "team"] as const) {
          const currentWorkSettings: ServerSettings = {
            ...workDefaultSlotSettings,
            providerInstances: mutableWorkInstances,
          };
          const chosenId = resolveSyncedAccountTargetInstanceId({
            defaults: defaultAccounts,
            initialAccountInstanceIds: workInitialMap,
            initialInstances: workDefaultSlotSettings.providerInstances,
            latestInstances: currentWorkSettings.providerInstances,
            driver: ProviderDriverKind.make("codex"),
            enginePrefix: "codex",
            normalizedHostWsUrl: hostA,
            cleanAccountId: acctId,
          });
          const synthesized = synthesizeSyncedAccountInstance({
            currentSettings: currentWorkSettings,
            initialInstances: workDefaultSlotSettings.providerInstances,
            sourceInstanceId: codexId,
            defaults: defaultAccounts,
            target: workTarget,
            instanceId: chosenId,
            driver: ProviderDriverKind.make("codex"),
            cleanAccountId: acctId,
            defaultDisplayName: acctId === "default" ? undefined : `Codex · ${acctId}`,
          });
          expect(synthesized).not.toBeNull();
          syncedIds[acctId] = chosenId;
          mutableWorkInstances[chosenId] = synthesized!;
        }

        expect(syncedIds.work).toBe(codexId);
        expect(syncedIds.default).not.toBe(codexId);
        expect(syncedIds.default).toMatch(/^codex-remote-[0-9a-f]{6}-default$/);
        expect(syncedIds.team).toBe("codex-remote-team");
        expect(Object.keys(mutableWorkInstances)).toHaveLength(3);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const accountSyncLayer = Layer.merge(
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
  ),
  ServerSettingsService.layerTest(),
).pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(".", { prefix: "account-sync-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

it.effect.each([
  { change: "follow", literalFirst: true },
  { change: "local", literalFirst: true },
  { change: "remove", literalFirst: true },
  { change: "follow", literalFirst: false },
  { change: "local", literalFirst: false },
  { change: "remove", literalFirst: false },
] as const)(
  "sync-accounts resolves the Host default at the write boundary ($change, literal first: $literalFirst)",
  ({ change, literalFirst }) =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] });
      const config = yield* ServerConfig.ServerConfig;
      const runtime = yield* remoteWorkspaceFor(config.stateDir);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      yield* fs.writeFileString(path.join(config.stateDir, "remote-client-id"), "shared-device\n");
      const host = "wss://accounts.example/ws";
      const source = ProviderInstanceId.make("codex");
      const target = ProviderInstanceId.make("claudeAgent");
      const claude = ProviderDriverKind.make("claudeAgent");
      const remoteConfig = {
        remoteExecutionMode: "remote",
        remoteWorkspaceUrl: host,
        remoteAccountId: "",
        remoteDeviceId: literalFirst ? "" : "test-device",
        remotePairingToken: "fixture-pairing",
      };
      yield* settings.updateProviderInstance({
        operation: "upsert",
        instanceId: source,
        instance: { driver: ProviderDriverKind.make("codex"), enabled: true, config: remoteConfig },
      });
      yield* settings.updateProviderInstance({
        operation: "upsert",
        instanceId: target,
        instance: { driver: claude, enabled: true, config: remoteConfig },
      });

      const requested = Promise.withResolvers<void>();
      const accounts = Promise.withResolvers<Response>();
      using remote = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
        requested.resolve();
        return accounts.promise;
      });
      const route = yield* HttpRouter.toHttpEffect(layerSyncAccountsRoute);
      const request = HttpServerRequest.fromWeb(
        new Request("https://backend.example/api/remote-sync/sync-accounts", {
          method: "POST",
          headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
          body: JSON.stringify({ instanceId: source, expectedHostWsUrl: host }),
        }),
      );
      const pending = yield* route.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.forkChild,
      );
      yield* Effect.raceFirst(
        Effect.promise(() => requested.promise),
        Fiber.join(pending).pipe(
          Effect.flatMap((response) => Effect.die(new Error(`Early response ${response.status}`))),
        ),
      );
      if (change === "remove") {
        yield* settings.updateProviderInstance({ operation: "remove", instanceId: target });
      } else if (change === "local") {
        yield* settings.updateProviderInstance({
          operation: "upsert",
          instanceId: target,
          instance: {
            driver: claude,
            enabled: true,
            config: { ...remoteConfig, remoteExecutionMode: "local" },
          },
        });
      }
      const literal = { engine: "claude", accountId: "default", isDefault: false, enabled: true };
      const dynamic = { engine: "claude", accountId: "work", isDefault: true, enabled: true };
      accounts.resolve(
        Response.json({
          ok: true,
          accounts: literalFirst ? [literal, dynamic] : [dynamic, literal],
        }),
      );
      const response = yield* Fiber.join(pending);
      expect(response.status).toBe(change === "follow" ? 200 : 409);
      expect(remote).toHaveBeenCalledOnce();
      const clientId = new Headers(remote.mock.calls[0]?.[1]?.headers).get("X-T3RW-Client-Id");
      expect(clientId).toBe(literalFirst ? "shared-device" : "test-device");
      for (const engine of ["codex", "claude", "agy"]) {
        expect(resolveRemoteWorkspaceConfig(remoteConfig, engine, runtime.stateDir).deviceId).toBe(
          clientId,
        );
      }
      const current = (yield* settings.getSettings).providerInstances;
      const selected = Object.values(current).filter(
        (entry) => entry.driver === claude && remoteInstanceHost(entry) === host,
      );
      if (change === "follow") {
        expect(current[target]?.config).toMatchObject({ remoteAccountId: "" });
        expect(selected).toHaveLength(2);
        expect(selected.some((entry) => explicitRemoteAccountId(entry) === "default")).toBe(true);
      } else {
        expect(selected).toHaveLength(0);
      }
    }).pipe(Effect.provide(accountSyncLayer)),
);
