// oxlint-disable effecttsgo/node-builtin-import -- The test Host requires a native executable entry path for its separate MCP worker.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import type {
  AgentEngineKind,
  RemoteAccountSummary,
  RemoteProviderLimitsSnapshot,
} from "@t3tools/remote-workspace/client";
import type { UsageRefreshOptions } from "@t3tools/provider-core/server/snapshot";

export interface RemoteHostTestRuntime {
  readonly DeviceRegistry: new (storePath?: string) => {
    pairDevice(id: string, name: string): { deviceId: string; token: string };
  };
  readonly RemoteWorkspaceHost: new (opts: Record<string, unknown>) => {
    readonly url: string;
    start(): Promise<void>;
    stop(): Promise<void>;
  };
}

function hostSource() {
  const override = process.env.T3_REMOTE_WORKSPACE_DIST?.trim();
  if (override) {
    const resolved = NodePath.resolve(override);
    return {
      dir: /\.m?js$/.test(resolved) ? NodePath.dirname(resolved) : resolved,
      extension: ".js",
    };
  }
  return {
    dir: NodePath.resolve(import.meta.dirname, "../../../../../packages/remote-workspace/src"),
    extension: ".ts",
  };
}

function entryPath(entry: string) {
  const { dir, extension } = hostSource();
  const file = NodePath.join(dir, entry + extension);
  if (!NodeFS.existsSync(file)) throw new Error(`Missing remote test entry: ${entry}${extension}`);
  return file;
}

export function resolveRemoteWorkspaceMcpBridgePath() {
  return entryPath("mcp/stdioBridge");
}

export async function loadRemoteHostRuntime(): Promise<RemoteHostTestRuntime> {
  return (await import(NodeURL.pathToFileURL(entryPath("index")).href)) as RemoteHostTestRuntime;
}

// The Host uses TypeScript parameter properties outside the server's erasable syntax subset.
export async function loadLimitsBridge() {
  type Bridge = new (host: {
    hostId: string;
    opts: { hostName: string };
    authenticateCredential: () => { ok: true; keyId: string };
    adminStore: { getApiKeyById: () => { defaultAccounts: Record<AgentEngineKind, string> } };
    listAuthorizedAccountsForKey: () => RemoteAccountSummary[];
    probeEngineAccountLimits: (
      engine: AgentEngineKind,
      accountId: string,
      options: UsageRefreshOptions,
    ) => Promise<RemoteProviderLimitsSnapshot>;
  }) => {
    handleClientSyncHttpInner(
      request: { method: string | undefined; headers: Record<string, string> },
      response: { writeHead(code: number): void; end(body: string): void },
      pathname: string,
      url: URL,
    ): Promise<void>;
  };
  const file = entryPath("host/hostWorkspaceBridge");
  const module = (await import(NodeURL.pathToFileURL(file).href)) as {
    HostWorkspaceBridge: Bridge;
  };
  return module.HostWorkspaceBridge;
}
