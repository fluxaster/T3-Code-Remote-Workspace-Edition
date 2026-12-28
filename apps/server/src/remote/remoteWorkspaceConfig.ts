/* oxlint-disable effecttsgo/node-builtin-import -- Device identity must be available to synchronous CLI spawn callbacks. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isRemoteExecution } from "./remoteExecutionPolicy.ts";
import { settingsSecretLiteral, type CodexSettings } from "@t3tools/contracts";
import {
  normalizeRemoteWorkspaceWsUrl,
  tryNormalizeRemoteWorkspaceWsUrl,
} from "@t3tools/shared/remoteWorkspace";

export { normalizeRemoteWorkspaceWsUrl };

export function normalizeRemoteWorkspaceWsUrlSafe(rawUrl: string): string {
  return tryNormalizeRemoteWorkspaceWsUrl(rawUrl) ?? rawUrl.trim();
}

export interface ResolvedRemoteWorkspaceConfig {
  readonly serverUrl: string;
  readonly deviceId: string;
  readonly token: string;
}

const REMOTE_ACCESS_KEY_PREFIX = "t3k_";
export const REMOTE_API_KEY_PREFIX = "t3sk_";

export function getOrCreatePersistentRemoteClientId(stateDir: string | undefined): string {
  if (!stateDir)
    throw new Error("Remote workspace device identity requires the server state directory.");
  const idFile = NodePath.join(stateDir, "remote-client-id");
  const read = () => {
    const id = NodeFS.readFileSync(idFile, "utf8").trim();
    if (!/^[A-Za-z0-9_.-]{3,96}$/.test(id))
      throw new Error("Invalid remote workspace device identity.");
    return id;
  };
  if (NodeFS.existsSync(idFile)) return read();
  // oxlint-disable-next-line t3code/no-global-process-runtime -- pure sync client-id prefix helper outside Effect runtime
  const rawPlatform = NodeOS.platform();
  const plat = rawPlatform === "win32" ? "win" : rawPlatform === "darwin" ? "mac" : "lin";
  const hostSlug =
    NodeOS.hostname()
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 24) || "client";
  const generated = `${plat}-${hostSlug}-${NodeCrypto.randomBytes(3).toString("hex")}`;
  NodeFS.mkdirSync(stateDir, { recursive: true });
  try {
    NodeFS.writeFileSync(idFile, `${generated}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if (NodeFS.existsSync(idFile)) return read();
    throw error;
  }
  return generated;
}

export function decodeRemoteAccessKeyInput(
  rawKey: string,
  fallbackDeviceId?: string,
  stateDir?: string,
): {
  readonly kind: "api-key" | "device-key" | "legacy";
  readonly deviceId: string;
  readonly token: string;
} | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(REMOTE_API_KEY_PREFIX)) {
    if (trimmed.length < REMOTE_API_KEY_PREFIX.length + 16) return null;
    const clientId = fallbackDeviceId?.trim() || getOrCreatePersistentRemoteClientId(stateDir);
    return { kind: "api-key", deviceId: clientId, token: trimmed };
  }
  if (trimmed.startsWith(REMOTE_ACCESS_KEY_PREFIX)) {
    const encoded = trimmed.slice(REMOTE_ACCESS_KEY_PREFIX.length);
    if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
        d?: unknown;
        t?: unknown;
      };
      if (
        typeof parsed?.d === "string" &&
        parsed.d.trim().length > 0 &&
        typeof parsed?.t === "string" &&
        parsed.t.trim().length > 0
      ) {
        return { kind: "device-key", deviceId: parsed.d.trim(), token: parsed.t.trim() };
      }
      return null;
    } catch {
      return null;
    }
  }
  const deviceId = fallbackDeviceId?.trim() || getOrCreatePersistentRemoteClientId(stateDir);
  return { kind: "legacy", deviceId, token: trimmed };
}

export function resolveRemoteWorkspaceConfig(
  settings: {
    readonly remoteWorkspaceUrl: string;
    readonly remoteDeviceId: string;
    readonly remotePairingToken: CodexSettings["remotePairingToken"];
  },
  providerLabel: string,
  stateDir: string | undefined,
): ResolvedRemoteWorkspaceConfig {
  const serverUrl = normalizeRemoteWorkspaceWsUrl(settings.remoteWorkspaceUrl);
  const rawSecret = settingsSecretLiteral(settings.remotePairingToken).trim();
  if (!rawSecret) {
    throw new Error(
      `Remote access key is empty or unresolved. Configure Settings -> Providers -> Remote Workspace Host (or ${providerLabel}).`,
    );
  }
  const decoded = decodeRemoteAccessKeyInput(rawSecret, settings.remoteDeviceId, stateDir);
  if (!decoded) {
    throw new Error(
      `Invalid Remote API key for ${providerLabel}. Paste a valid t3sk_... API key (or legacy t3k_... key) from your Remote Workspace Host.`,
    );
  }
  return { serverUrl, deviceId: decoded.deviceId, token: decoded.token };
}

export function withRemoteDeviceIdentity<Settings extends { readonly remoteDeviceId: string }>(
  settings: Settings,
  stateDir: string,
): Settings {
  if (!isRemoteExecution(settings) || settings.remoteDeviceId.trim()) return settings;
  return { ...settings, remoteDeviceId: getOrCreatePersistentRemoteClientId(stateDir) };
}
