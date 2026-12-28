import { ProjectId, ProviderInstanceId, type ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { splitPatch } from "../../hooks/useSettings.ts";
import {
  buildEnvironmentRemoteSyncUrl,
  buildProviderInstanceForRemoteHost,
  decodeRemoteAccessKeyBrowser,
  defaultRemoteTargetInstanceId,
  formatBytesCompact,
  formatRemoteAdminConsoleUrl,
  formatRemoteHostDisplayUrl,
  normalizeRemoteHostWsUrlBrowser,
  planRemoteHostApplyTargets,
  planRemoteHostDisconnectTargets,
  readUnifiedRemoteHostSummary,
  resolveAutoBackupBindingStatus,
  resolveAutoBackupPausedState,
  shouldManuallyBumpSyncScopeAfterApply,
} from "./RemoteWorkspaceHostSection.logic.ts";

describe("RemoteWorkspaceHostSection.logic", () => {
  it("normalizes https, http, wss, ws, bare host:port URLs and derives /admin console URL", () => {
    expect(normalizeRemoteHostWsUrlBrowser("https://203.0.113.20:52018")).toBe(
      "wss://203.0.113.20:52018/ws",
    );
    expect(normalizeRemoteHostWsUrlBrowser("https://t3.example.com/relay/")).toBe(
      "wss://t3.example.com/relay/ws",
    );
    expect(normalizeRemoteHostWsUrlBrowser("203.0.113.20:52018")).toBe(
      "wss://203.0.113.20:52018/ws",
    );
    expect(normalizeRemoteHostWsUrlBrowser("127.0.0.1:18920")).toBe("ws://127.0.0.1:18920/ws");
    expect(normalizeRemoteHostWsUrlBrowser("ftp://bad")).toBeNull();
    expect(formatRemoteHostDisplayUrl("wss://203.0.113.20:52018/ws")).toBe(
      "https://203.0.113.20:52018",
    );
    expect(formatRemoteAdminConsoleUrl("https://203.0.113.20:52018")).toBe(
      "https://203.0.113.20:52018/admin",
    );
    expect(formatBytesCompact(2048)).toBe("2.0 KB");
  });

  it("decodes both standard multi-device t3sk_ API keys and legacy t3k_ device keys", () => {
    const apiKey = "t3sk_abcdefghijklmnopqrstuvwxyz123456";
    expect(decodeRemoteAccessKeyBrowser(apiKey)).toEqual({
      kind: "api-key",
      deviceId: "",
      token: apiKey,
    });
    expect(decodeRemoteAccessKeyBrowser("t3sk_short")).toBeNull();

    const payload = Buffer.from(
      JSON.stringify({ v: 1, d: "school-B-win", t: "t3rw_secret_token" }),
      "utf8",
    ).toString("base64url");
    const decoded = decodeRemoteAccessKeyBrowser(`t3k_${payload}`);
    expect(decoded).toEqual({
      kind: "device-key",
      deviceId: "school-B-win",
      token: "t3rw_secret_token",
    });
    expect(decodeRemoteAccessKeyBrowser("t3rw_legacy")).toBeNull();
    expect(decodeRemoteAccessKeyBrowser("t3k_not_valid_json")).toBeNull();
  });

  it("reads unified remote host summary and builds connect/disconnect patches cleanly", () => {
    const codexId = defaultRemoteTargetInstanceId("codex");
    const claudeId = defaultRemoteTargetInstanceId("claudeAgent");
    const agyId = defaultRemoteTargetInstanceId("antigravity");

    const codexConnected = buildProviderInstanceForRemoteHost({
      driver: "codex",
      existing: undefined,
      enableRemote: true,
      normalizedWsUrl: "wss://203.0.113.20:52018/ws",
      deviceId: "",
      accessKeyValue: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
    });
    expect(codexConnected.enabled).toBe(true);
    expect(codexConnected.config).toEqual({
      remoteExecutionMode: "remote",
      remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
      remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
    });

    const summary = readUnifiedRemoteHostSummary({
      [codexId]: codexConnected,
      [claudeId]: buildProviderInstanceForRemoteHost({
        driver: "claudeAgent",
        existing: undefined,
        enableRemote: false,
        normalizedWsUrl: "",
        deviceId: "",
        accessKeyValue: "",
      }),
      [agyId]: buildProviderInstanceForRemoteHost({
        driver: "antigravity",
        existing: {
          driver: "antigravity" as ProviderDriverKind,
          enabled: true,
          config: { binaryPath: "" },
        },
        enableRemote: true,
        normalizedWsUrl: "wss://203.0.113.20:52018/ws",
        deviceId: "",
        accessKeyValue: { valueRedacted: true },
      }),
    });

    expect(summary.url).toBe("https://203.0.113.20:52018");
    expect(summary.deviceId).toBe("");
    expect(summary.connectedCount).toBe(2);
    expect(summary.hasSavedKey).toBe(true);
    expect(summary.enabledDrivers).toEqual({
      codex: true,
      claudeAgent: false,
      antigravity: true,
    });

    const preservedLocal = buildProviderInstanceForRemoteHost({
      driver: "codex",
      existing: codexConnected,
      enableRemote: false,
      normalizedWsUrl: "",
      deviceId: "",
      accessKeyValue: "",
      preserveCredentials: true,
    });
    expect(preservedLocal.config).toEqual({
      remoteExecutionMode: "local",
      remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
      remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
    });

    const disconnected = buildProviderInstanceForRemoteHost({
      driver: "codex",
      existing: codexConnected,
      enableRemote: false,
      normalizedWsUrl: "",
      deviceId: "",
      accessKeyValue: "",
    });
    expect(disconnected.config).toEqual({ remoteExecutionMode: "local" });

    // Explicit local mode overrides any leftover remoteWorkspaceUrl
    const forcedLocalSummary = readUnifiedRemoteHostSummary({
      [codexId]: {
        driver: "codex" as ProviderDriverKind,
        enabled: true,
        config: {
          remoteExecutionMode: "local",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
        },
      },
    });
    expect(forcedLocalSummary.connectedCount).toBe(0);
    expect(forcedLocalSummary.enabledDrivers.codex).toBe(false);
  });

  it("counts device-disabled remote instances enabled via project overrides (R22-P1-01)", () => {
    const codexId = defaultRemoteTargetInstanceId("codex");
    const extraId = "claude-remote-team";
    const instances = {
      [codexId]: {
        driver: "codex" as ProviderDriverKind,
        enabled: false,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
        },
      },
      [extraId]: {
        driver: "claudeAgent" as ProviderDriverKind,
        enabled: false,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
        },
      },
    };

    const withoutOverrides = readUnifiedRemoteHostSummary(instances);
    expect(withoutOverrides.connectedCount).toBe(0);
    expect(withoutOverrides.remoteInstanceIds).toEqual([]);
    expect(withoutOverrides.enabledDrivers.codex).toBe(false);

    const withOverrides = readUnifiedRemoteHostSummary(instances, {
      "proj-1": {
        providerInstances: {
          [codexId]: { enabled: true },
          [extraId]: { enabled: true },
        },
      },
    });
    expect(withOverrides.connectedCount).toBe(2);
    expect(withOverrides.remoteInstanceIds).toEqual([codexId, extraId]);
    expect(withOverrides.enabledDrivers.codex).toBe(true);
    expect(withOverrides.url).toBe("https://203.0.113.20:52018");
  });

  it("routes ID-colliding custom instances via extra loop instead of default slot (R22-P2-01)", () => {
    const agyDefaultId = defaultRemoteTargetInstanceId("antigravity");
    const summary = readUnifiedRemoteHostSummary({
      [agyDefaultId]: {
        driver: "codex" as ProviderDriverKind,
        enabled: true,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
        },
      },
    });

    expect(summary.enabledDrivers.antigravity).toBe(false);
    expect(summary.savedKeyByDriver.antigravity).toBeUndefined();
    expect(summary.connectedCount).toBe(1);
    expect(summary.remoteInstanceIds).toEqual([agyDefaultId]);
  });

  it("disconnects extra remote accounts of an unchecked driver while isolating other hosts (R23-P1-02)", () => {
    const codexId = defaultRemoteTargetInstanceId("codex");
    const claudeId = defaultRemoteTargetInstanceId("claudeAgent");
    const extraSameHost = "codex-remote-secondary";
    const extraOtherHost = "codex-remote-other";

    const instances = {
      [codexId]: {
        driver: "codex" as ProviderDriverKind,
        enabled: false,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
        },
      },
      [extraSameHost]: {
        driver: "codex" as ProviderDriverKind,
        enabled: false,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
        },
      },
      [extraOtherHost]: {
        driver: "codex" as ProviderDriverKind,
        enabled: true,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://198.51.100.99:52018/ws",
          remotePairingToken: "t3sk_otherhostkey1234567890abcdef",
        },
      },
      [claudeId]: {
        driver: "claudeAgent" as ProviderDriverKind,
        enabled: true,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
        },
      },
    };
    const overrides = {
      "proj-1": {
        providerInstances: {
          [codexId]: { enabled: true },
          [extraSameHost]: { enabled: true },
        },
      },
    };

    const summary = readUnifiedRemoteHostSummary(instances, overrides);
    const plan = planRemoteHostApplyTargets({
      serverInstances: instances,
      effectiveInstances: instances,
      serverSummary: summary,
      effectiveSummary: summary,
      selectedDrivers: { codex: false, claudeAgent: true, antigravity: false },
      normalizedWsUrl: "wss://203.0.113.20:52018/ws",
      trimmedKey: "",
      decodedKey: null,
    });

    const ids = plan.targets.map((t) => t.instanceId);
    expect(ids).toContain(claudeId);
    expect(ids).toContain(codexId);
    expect(ids).toContain(extraSameHost);
    expect(ids).not.toContain(extraOtherHost);

    const extraTarget = plan.targets.find((t) => t.instanceId === extraSameHost)!;
    expect(extraTarget.patch.config).toContainEqual({
      key: "remoteExecutionMode",
      hasKey: true,
      value: "local",
    });
    expect(extraTarget.patch.topLevel).toContainEqual({
      key: "enabled",
      hasKey: true,
      value: false,
    });
  });

  it("preserves device-disabled state for project-only default instances when applying changes to other drivers (R23-P1-03)", () => {
    const codexId = defaultRemoteTargetInstanceId("codex");
    const claudeId = defaultRemoteTargetInstanceId("claudeAgent");
    const instances = {
      [codexId]: {
        driver: "codex" as ProviderDriverKind,
        enabled: false,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
        },
      },
      [claudeId]: {
        driver: "claudeAgent" as ProviderDriverKind,
        enabled: true,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
        },
      },
    };
    const overrides = {
      "proj-a": { providerInstances: { [codexId]: { enabled: true } } },
    };

    const summary = readUnifiedRemoteHostSummary(instances, overrides);
    expect(summary.projectOnlyDefaultDrivers.codex).toBe(true);
    expect(summary.deviceEnabledDrivers.codex).toBe(false);
    expect(summary.deviceEnabledDrivers.claudeAgent).toBe(true);

    const plan = planRemoteHostApplyTargets({
      serverInstances: instances,
      effectiveInstances: instances,
      serverSummary: summary,
      effectiveSummary: summary,
      selectedDrivers: { codex: true, claudeAgent: false, antigravity: false },
      normalizedWsUrl: "wss://203.0.113.20:52018/ws",
      trimmedKey: "",
      decodedKey: null,
    });

    const codexTarget = plan.targets.find((t) => t.instanceId === codexId)!;
    // Top-level `enabled` MUST be omitted so project B does not unexpectedly inherit enabled=true!
    expect(codexTarget.patch.topLevel.find((d) => d.key === "enabled")).toBeUndefined();
    const claudeTarget = plan.targets.find((t) => t.instanceId === claudeId)!;
    expect(claudeTarget.patch.config).toContainEqual({
      key: "remoteExecutionMode",
      hasKey: true,
      value: "local",
    });

    // Disconnect planner still includes both instances cleanly.
    const disconnectPlan = planRemoteHostDisconnectTargets({
      serverInstances: instances,
      effectiveInstances: instances,
      serverSummary: summary,
      effectiveSummary: summary,
    });
    expect(disconnectPlan.map((t) => t.instanceId)).toEqual([codexId, claudeId]);
  });

  it("selects a device-enabled remote instance for syncTargetInstanceId instead of a project-only disabled instance (R23-P2-01)", () => {
    const codexId = defaultRemoteTargetInstanceId("codex");
    const claudeId = defaultRemoteTargetInstanceId("claudeAgent");

    const mixedSummary = readUnifiedRemoteHostSummary(
      {
        [codexId]: {
          driver: "codex" as ProviderDriverKind,
          enabled: false,
          config: {
            remoteExecutionMode: "remote",
            remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          },
        },
        [claudeId]: {
          driver: "claudeAgent" as ProviderDriverKind,
          enabled: true,
          config: {
            remoteExecutionMode: "remote",
            remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          },
        },
      },
      { "proj-a": { providerInstances: { [codexId]: { enabled: true } } } },
    );
    expect(mixedSummary.remoteInstanceIds).toEqual([codexId, claudeId]);
    expect(mixedSummary.syncTargetInstanceId).toBe(claudeId);

    const projectOnlySummary = readUnifiedRemoteHostSummary(
      {
        [codexId]: {
          driver: "codex" as ProviderDriverKind,
          enabled: false,
          config: {
            remoteExecutionMode: "remote",
            remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          },
        },
      },
      { "proj-a": { providerInstances: { [codexId]: { enabled: true } } } },
    );
    expect(projectOnlySummary.connectedCount).toBe(1);
    expect(projectOnlySummary.syncTargetInstanceId).toBeNull();

    // R24-P0-01: When displayed Host A only has a project-only disabled instance and independent Host B
    // (or different subpath) has a device-enabled instance, syncTargetInstanceId MUST be null (NEVER cross-host fallback!).
    const crossHostSummary = readUnifiedRemoteHostSummary(
      {
        [codexId]: {
          driver: "codex" as ProviderDriverKind,
          enabled: false,
          config: {
            remoteExecutionMode: "remote",
            remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          },
        },
        [claudeId]: {
          driver: "claudeAgent" as ProviderDriverKind,
          enabled: true,
          config: {
            remoteExecutionMode: "remote",
            remoteWorkspaceUrl: "wss://198.51.100.40:52018/ws",
          },
        },
      },
      { "proj-a": { providerInstances: { [codexId]: { enabled: true } } } },
    );
    expect(crossHostSummary.url).toBe("https://203.0.113.20:52018");
    expect(crossHostSummary.syncTargetInstanceId).toBeNull();
  });

  it("retains project-only identity across local/remote round-trip and isolates independent hosts uniformly (R24-P1-02, R24-P1-03, R24-P2-01)", () => {
    const codexId = defaultRemoteTargetInstanceId("codex");
    const claudeId = defaultRemoteTargetInstanceId("claudeAgent");
    const extraCodexId = "codex-remote-secondary";

    // R24-P1-02: Project-only Codex switched back to local MUST still retain projectOnlyDefaultDrivers=true on reconnect!
    const localRoundTripSummary = readUnifiedRemoteHostSummary(
      {
        [codexId]: {
          driver: "codex" as ProviderDriverKind,
          enabled: false,
          config: {
            remoteExecutionMode: "local",
            remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
            remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
          },
        },
      },
      { "proj-a": { providerInstances: { [codexId]: { enabled: true } } } },
    );
    expect(localRoundTripSummary.projectOnlyDefaultDrivers.codex).toBe(true);
    const reconnectPlan = planRemoteHostApplyTargets({
      serverInstances: {
        [codexId]: {
          driver: "codex" as ProviderDriverKind,
          enabled: false,
          config: {
            remoteExecutionMode: "local",
            remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
            remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
          },
        },
      },
      effectiveInstances: {
        [codexId]: {
          driver: "codex" as ProviderDriverKind,
          enabled: false,
          config: {
            remoteExecutionMode: "local",
            remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
            remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
          },
        },
      },
      serverSummary: localRoundTripSummary,
      effectiveSummary: localRoundTripSummary,
      selectedDrivers: { codex: true, claudeAgent: false, antigravity: false },
      normalizedWsUrl: "wss://203.0.113.20:52018/ws",
      trimmedKey: "",
      decodedKey: null,
    });
    const codexReconnect = reconnectPlan.targets.find((t) => t.instanceId === codexId)!;
    expect(codexReconnect.intent).toBe("connect");
    expect(codexReconnect.patch.topLevel.find((d) => d.key === "enabled")).toBeUndefined();

    // R24-P1-03A: Independent Host B default instance is NOT disconnected when editing Host A!
    const dualHostInstances = {
      [codexId]: {
        driver: "codex" as ProviderDriverKind,
        enabled: true,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
        },
      },
      [claudeId]: {
        driver: "claudeAgent" as ProviderDriverKind,
        enabled: true,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://198.51.100.40:52018/ws",
          remotePairingToken: "t3sk_otherhostkey1234567890abcdef",
        },
      },
    };
    const dualSummary = readUnifiedRemoteHostSummary(dualHostInstances);
    const dualPlan = planRemoteHostApplyTargets({
      serverInstances: dualHostInstances,
      effectiveInstances: dualHostInstances,
      serverSummary: dualSummary,
      effectiveSummary: dualSummary,
      selectedDrivers: { codex: true, claudeAgent: false, antigravity: false },
      explicitlyUncheckedDrivers: new Set(["claudeAgent"]),
      normalizedWsUrl: "wss://203.0.113.20:52018/ws",
      trimmedKey: "",
      decodedKey: null,
    });
    expect(dualPlan.targets.map((t) => t.instanceId)).toEqual([codexId]);

    // R24-P1-03B: Untouched extra account whose driver default was never checked is NOT disabled on Apply!
    const extraOnlyInstances = {
      [claudeId]: {
        driver: "claudeAgent" as ProviderDriverKind,
        enabled: true,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
        },
      },
      [extraCodexId]: {
        driver: "codex" as ProviderDriverKind,
        enabled: true,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
          remotePairingToken: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
        },
      },
    };
    const extraOnlySummary = readUnifiedRemoteHostSummary(extraOnlyInstances);
    const extraOnlyPlan = planRemoteHostApplyTargets({
      serverInstances: extraOnlyInstances,
      effectiveInstances: extraOnlyInstances,
      serverSummary: extraOnlySummary,
      effectiveSummary: extraOnlySummary,
      selectedDrivers: { codex: false, claudeAgent: true, antigravity: false },
      explicitlyUncheckedDrivers: new Set(),
      normalizedWsUrl: "wss://203.0.113.20:52018/ws",
      trimmedKey: "",
      decodedKey: null,
    });
    expect(extraOnlyPlan.targets.map((t) => t.instanceId)).toEqual([claudeId]);
  });

  it("routes patch-only projectProviderInstanceOverrides to serverPatch (R25-P1-01)", () => {
    const projectId = ProjectId.make("proj-r25");
    const codexId = ProviderInstanceId.make("codex");
    const { serverPatch, clientPatch } = splitPatch({
      projectProviderInstanceOverrides: {
        [projectId]: { [codexId]: { enabled: true } },
      },
    });
    expect(serverPatch.projectProviderInstanceOverrides).toEqual({
      [projectId]: { [codexId]: { enabled: true } },
    });
    expect(Object.keys(clientPatch)).toEqual([]);
  });

  it("builds environment-scoped remote-sync URLs with clean query strings and never falls back to primary for secondary envs (R25-P0-01, R25-P1-02)", () => {
    const secondaryUrl = buildEnvironmentRemoteSyncUrl({
      httpBaseUrl: "https://env-b.example.com:8443",
      isPrimary: false,
      pathname: "/api/remote-sync/accounts",
      query: { instanceId: "codex" },
      resolvePrimaryUrl: () => "https://primary.local/wrong",
    });
    expect(secondaryUrl).toBe(
      "https://env-b.example.com:8443/api/remote-sync/accounts?instanceId=codex",
    );
    expect(secondaryUrl).not.toContain("%3F");

    const disconnectedSecondary = buildEnvironmentRemoteSyncUrl({
      httpBaseUrl: null,
      isPrimary: false,
      pathname: "/api/remote-sync/backup",
      resolvePrimaryUrl: () => "https://primary.local/wrong",
    });
    expect(disconnectedSecondary).toBeNull();

    const primaryUrl = buildEnvironmentRemoteSyncUrl({
      httpBaseUrl: null,
      isPrimary: true,
      pathname: "/api/remote-sync/snapshots",
      query: { instanceId: "codex" },
      resolvePrimaryUrl: (pathname, query) => {
        const u = new URL(pathname, "http://127.0.0.1:3773");
        for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v);
        return u.toString();
      },
    });
    expect(primaryUrl).toBe("http://127.0.0.1:3773/api/remote-sync/snapshots?instanceId=codex");
  });

  it("reports paused auto-backup binding states accurately when incomplete, mismatched, or ambiguous (R25-P2-01, R25-P2-02)", () => {
    const codexId = defaultRemoteTargetInstanceId("codex");
    const claudeId = defaultRemoteTargetInstanceId("claudeAgent");
    const instances = {
      [codexId]: {
        driver: "codex" as ProviderDriverKind,
        enabled: true,
        config: {
          remoteExecutionMode: "remote",
          remoteWorkspaceUrl: "wss://203.0.113.20:52018/ws",
        },
      },
    };
    expect(
      resolveAutoBackupBindingStatus({
        autoBackupEnabled: true,
        targetInstanceId: codexId,
        targetHostUrl: "wss://203.0.113.20:52018/ws",
        providerInstances: instances,
      }),
    ).toBe("active");
    expect(
      resolveAutoBackupBindingStatus({
        autoBackupEnabled: true,
        targetInstanceId: codexId,
        targetHostUrl: "",
        providerInstances: instances,
      }),
    ).toBe("paused_incomplete");
    expect(
      resolveAutoBackupBindingStatus({
        autoBackupEnabled: true,
        targetInstanceId: codexId,
        targetHostUrl: "wss://198.51.100.99:52018/ws",
        providerInstances: instances,
      }),
    ).toBe("paused_mismatch");
    expect(
      resolveAutoBackupBindingStatus({
        autoBackupEnabled: true,
        targetInstanceId: "",
        targetHostUrl: "",
        providerInstances: {
          ...instances,
          [claudeId]: {
            driver: "claudeAgent" as ProviderDriverKind,
            enabled: true,
            config: {
              remoteExecutionMode: "remote",
              remoteWorkspaceUrl: "wss://198.51.100.99:52018/ws",
            },
          },
        },
      }),
    ).toBe("paused_ambiguous");
    // R26-P0-01: Legacy unbound auto-backup MUST report paused_ambiguous when an enabled remote instance has an empty URL!
    expect(
      resolveAutoBackupBindingStatus({
        autoBackupEnabled: true,
        targetInstanceId: "",
        targetHostUrl: "",
        providerInstances: {
          ...instances,
          [claudeId]: {
            driver: "claudeAgent" as ProviderDriverKind,
            enabled: true,
            config: {
              remoteExecutionMode: "remote",
              remoteWorkspaceUrl: "",
            },
          },
        },
      }),
    ).toBe("paused_ambiguous");
  });

  it("matches host-level cloud sync disable by normalized Host URL and avoids multi-host pause false positives on legacy servers (R28-P2-01)", () => {
    const codexId = defaultRemoteTargetInstanceId("codex");
    const claudeId = defaultRemoteTargetInstanceId("claudeAgent");
    const hostA = "wss://203.0.113.20:52018/ws";
    const hostB = "wss://198.51.100.40:52018/ws";

    // Case 1: Bound to Claude on Host A, later Codex added on same Host A (so viewed instanceId is codex), Host A disables cloud sync -> MUST report paused!
    const sameHostDualInstance = {
      [codexId]: {
        driver: "codex" as ProviderDriverKind,
        enabled: true,
        config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: hostA },
      },
      [claudeId]: {
        driver: "claudeAgent" as ProviderDriverKind,
        enabled: true,
        config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: hostA },
      },
    };
    expect(
      resolveAutoBackupPausedState({
        autoBackupEnabled: true,
        supportsRemoteCloudBackupTargetBinding: true,
        targetInstanceId: claudeId,
        targetHostUrl: "https://203.0.113.20:52018",
        providerInstances: sameHostDualInstance,
        viewedHostNormalizedWsUrl: hostA,
        viewedHostSyncEnabled: false,
      }),
    ).toEqual({ bindingStatus: "active", isPaused: true });

    // Bound to Host B while viewing Host A (which disabled cloud sync) -> NOT paused!
    const dualHostInstances = {
      [codexId]: {
        driver: "codex" as ProviderDriverKind,
        enabled: true,
        config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: hostA },
      },
      [claudeId]: {
        driver: "claudeAgent" as ProviderDriverKind,
        enabled: true,
        config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: hostB },
      },
    };
    expect(
      resolveAutoBackupPausedState({
        autoBackupEnabled: true,
        supportsRemoteCloudBackupTargetBinding: true,
        targetInstanceId: claudeId,
        targetHostUrl: hostB,
        providerInstances: dualHostInstances,
        viewedHostNormalizedWsUrl: hostA,
        viewedHostSyncEnabled: false,
      }),
    ).toEqual({ bindingStatus: "active", isPaused: false });

    // Case 2: Legacy server without target-binding capability + multiple hosts + auto backup enabled -> NOT paused!
    expect(
      resolveAutoBackupPausedState({
        autoBackupEnabled: true,
        supportsRemoteCloudBackupTargetBinding: false,
        targetInstanceId: "",
        targetHostUrl: "",
        providerInstances: dualHostInstances,
        viewedHostNormalizedWsUrl: hostA,
        viewedHostSyncEnabled: true,
      }),
    ).toEqual({ bindingStatus: "active", isPaused: false });

    expect(
      resolveAutoBackupPausedState({
        autoBackupEnabled: true,
        supportsRemoteCloudBackupTargetBinding: false,
        targetInstanceId: "",
        targetHostUrl: "",
        providerInstances: {
          [claudeId]: dualHostInstances[claudeId]!,
          [codexId]: dualHostInstances[codexId]!,
        },
        viewedHostNormalizedWsUrl: hostA,
        viewedHostSyncEnabled: false,
      }),
    ).toEqual({ bindingStatus: "active", isPaused: false });

    // Legacy server where the primary remote host explicitly disabled cloud sync -> paused.
    expect(
      resolveAutoBackupPausedState({
        autoBackupEnabled: true,
        supportsRemoteCloudBackupTargetBinding: false,
        targetInstanceId: "",
        targetHostUrl: "",
        providerInstances: dualHostInstances,
        viewedHostNormalizedWsUrl: hostA,
        viewedHostSyncEnabled: false,
      }),
    ).toEqual({ bindingStatus: "active", isPaused: true });
  });

  it("only manually bumps sync scope generation when Host URL and syncScopeKey remain unchanged after Apply (R28-P2-02)", () => {
    const hostA = "wss://203.0.113.20:52018/ws";
    const hostB = "wss://198.51.100.40:52018/ws";

    // Host change (A -> B), whether echo arrived before or after ACK: do NOT manually bump!
    expect(
      shouldManuallyBumpSyncScopeAfterApply({
        submittedScopeKey: `env-1|codex|${hostA}`,
        projectedScopeKey: `env-1|codex|${hostB}`,
        currentScopeKey: `env-1|codex|${hostB}`,
        submittedNormalizedWsUrl: hostA,
        appliedNormalizedWsUrl: hostB,
      }),
    ).toBe(false);
    expect(
      shouldManuallyBumpSyncScopeAfterApply({
        submittedScopeKey: `env-1|codex|${hostA}`,
        projectedScopeKey: `env-1|codex|${hostB}`,
        currentScopeKey: `env-1|codex|${hostA}`,
        submittedNormalizedWsUrl: hostA,
        appliedNormalizedWsUrl: hostB,
      }),
    ).toBe(false);

    // First-time connect (null -> Host A): scope transition drives the single GET batch.
    expect(
      shouldManuallyBumpSyncScopeAfterApply({
        submittedScopeKey: "env-1||",
        projectedScopeKey: `env-1|codex|${hostA}`,
        currentScopeKey: "env-1||",
        submittedNormalizedWsUrl: null,
        appliedNormalizedWsUrl: hostA,
      }),
    ).toBe(false);

    // Same Host, higher-priority targetInstanceId change (claudeAgent -> codex): scope transition drives refresh.
    expect(
      shouldManuallyBumpSyncScopeAfterApply({
        submittedScopeKey: `env-1|claudeAgent|${hostA}`,
        projectedScopeKey: `env-1|codex|${hostA}`,
        currentScopeKey: `env-1|claudeAgent|${hostA}`,
        submittedNormalizedWsUrl: hostA,
        appliedNormalizedWsUrl: hostA,
      }),
    ).toBe(false);

    // Same Host and unchanged syncScopeKey (e.g. rotating API key): MUST bump once to refresh with new key.
    expect(
      shouldManuallyBumpSyncScopeAfterApply({
        submittedScopeKey: `env-1|codex|${hostA}`,
        projectedScopeKey: `env-1|codex|${hostA}`,
        currentScopeKey: `env-1|codex|${hostA}`,
        submittedNormalizedWsUrl: hostA,
        appliedNormalizedWsUrl: hostA,
      }),
    ).toBe(true);
  });
});
