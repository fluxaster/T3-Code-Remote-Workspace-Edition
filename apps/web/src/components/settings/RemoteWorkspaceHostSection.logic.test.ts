import type { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  buildProviderInstanceForRemoteHost,
  decodeRemoteAccessKeyBrowser,
  defaultRemoteTargetInstanceId,
  formatBytesCompact,
  formatRemoteAdminConsoleUrl,
  formatRemoteHostDisplayUrl,
  normalizeRemoteHostWsUrlBrowser,
  readUnifiedRemoteHostSummary,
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
});
