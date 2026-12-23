import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
  RemoteLocalMcpEngine,
  RemoteLocalMcpServerConfig,
  RemoteWorkspaceFilesystemScope,
  ServerProvider,
} from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  CloudDownloadIcon,
  CloudUploadIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  GlobeIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerIcon,
  Trash2Icon,
  UnplugIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import {
  buildProviderInstanceForRemoteHost,
  decodeRemoteAccessKeyBrowser,
  defaultRemoteTargetInstanceId,
  formatBytesCompact,
  formatRemoteAdminConsoleUrl,
  normalizeRemoteHostWsUrlBrowser,
  readUnifiedRemoteHostSummary,
  REMOTE_HOST_SUPPORTED_DRIVERS,
  remoteAccountInstanceId,
  type RemoteHostSupportedDriver,
} from "./RemoteWorkspaceHostSection.logic";

const DRIVER_LABELS: Record<RemoteHostSupportedDriver, string> = {
  codex: "Codex",
  claudeAgent: "Claude Code",
  antigravity: "Antigravity",
};

interface RemoteWorkspaceHostSectionProps {
  readonly providerInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined;
  readonly serverProviders: readonly ServerProvider[];
  readonly filesystemScope: RemoteWorkspaceFilesystemScope;
  readonly localMcpServers: readonly RemoteLocalMcpServerConfig[];
  readonly autoBackupEnabled: boolean;
  readonly autoBackupIntervalMinutes: number;
  readonly autoBackupKeepCount: number;
  readonly readOnly: boolean;
  readonly canManageProviders: boolean;
  readonly onPersistInstance: (
    instanceId: ProviderInstanceId,
    next: ProviderInstanceConfig,
  ) => Promise<boolean>;
  readonly onUpdateFilesystemScope: (scope: RemoteWorkspaceFilesystemScope) => void;
  readonly onUpdateLocalMcpServers: (servers: readonly RemoteLocalMcpServerConfig[]) => void;
  readonly onUpdateAutoBackup: (patch: {
    readonly remoteCloudAutoBackupEnabled?: boolean;
    readonly remoteCloudAutoBackupIntervalMinutes?: number;
    readonly remoteCloudAutoBackupKeepCount?: number;
  }) => void;
  readonly onRefreshProviders: () => Promise<void> | void;
}

interface RemoteHostAccountItem {
  readonly engine: "codex" | "claude" | "agy";
  readonly accountId: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly authenticated: boolean;
  readonly email?: string;
}

interface RemoteHostAccountsResponse {
  readonly ok: boolean;
  readonly configured?: boolean;
  readonly hostName?: string;
  readonly accounts?: RemoteHostAccountItem[];
  readonly error?: string;
}

interface RemoteSharedCatalogResponse {
  readonly ok: boolean;
  readonly configured?: boolean;
  readonly allowLocalMcpBridge?: boolean;
  readonly skills?: ReadonlyArray<{
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly engines: ReadonlyArray<string>;
  }>;
  readonly mcps?: ReadonlyArray<{
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly url: string;
    readonly engines: ReadonlyArray<string>;
  }>;
}

interface DiscoverLocalMcpsResponse {
  readonly ok: boolean;
  readonly servers?: RemoteLocalMcpServerConfig[];
}

interface RemoteSyncSnapshotItem {
  readonly snapshotId: string;
  readonly keyName: string;
  readonly clientId: string;
  readonly deviceName: string;
  readonly createdAt: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly threadCount: number;
  readonly messageCount: number;
  readonly note: string;
}

interface PendingRestoreState {
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly stagedAt: string;
  readonly threadCount?: number;
  readonly messageCount?: number;
}

interface RemoteSyncListResponse {
  readonly ok: boolean;
  readonly configured?: boolean;
  readonly enabled?: boolean;
  readonly keyName?: string;
  readonly clientId?: string;
  readonly pendingRestore?: PendingRestoreState | null;
  readonly snapshots?: RemoteSyncSnapshotItem[];
  readonly error?: string;
}

async function callLocalRemoteSyncApi<TResponse>(
  path: string,
  opts: { method?: "GET" | "POST"; body?: Record<string, unknown> } = {},
): Promise<TResponse> {
  const url = resolvePrimaryEnvironmentHttpUrl(path);
  const bearer = await readDesktopPrimaryBearerToken().catch(() => null);
  const headers: Record<string, string> = {};
  if (bearer) {
    headers.Authorization = `Bearer ${bearer}`;
  }
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const resp = await fetch(url, {
    method: opts.method ?? "GET",
    headers,
    credentials: bearer ? "omit" : "include",
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const data = (await resp.json().catch(() => ({}))) as TResponse & {
    ok?: boolean;
    error?: string;
  };
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

function driverLiveStatusDot(
  provider: ServerProvider | undefined,
  isRemoteEnabled: boolean,
  gt: ReturnType<typeof useGT>,
): { readonly colorClass: string; readonly label: string } {
  if (!isRemoteEnabled) {
    return { colorClass: "bg-muted-foreground/40", label: gt`Local CLI` };
  }
  if (!provider) {
    return { colorClass: "bg-warning/80", label: gt`Checking` };
  }
  if (provider.status === "ready") {
    return {
      colorClass: "bg-success",
      label: provider.version ? gt`Connected · v${{ version: provider.version }}` : gt`Connected`,
    };
  }
  if (provider.status === "error") {
    return { colorClass: "bg-destructive", label: gt`Unavailable` };
  }
  return { colorClass: "bg-warning", label: gt`Needs sign-in` };
}

export function RemoteWorkspaceHostSection({
  providerInstances,
  serverProviders,
  filesystemScope,
  localMcpServers,
  autoBackupEnabled,
  autoBackupIntervalMinutes,
  autoBackupKeepCount,
  readOnly,
  canManageProviders,
  onPersistInstance,
  onUpdateFilesystemScope,
  onUpdateLocalMcpServers,
  onUpdateAutoBackup,
  onRefreshProviders,
}: RemoteWorkspaceHostSectionProps) {
  const gt = useGT();
  const summary = readUnifiedRemoteHostSummary(providerInstances);

  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [accessKeyInput, setAccessKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [selectedDrivers, setSelectedDrivers] = useState<
    Record<RemoteHostSupportedDriver, boolean>
  >(() =>
    summary.connectedCount > 0
      ? summary.enabledDrivers
      : { codex: true, claudeAgent: true, antigravity: true },
  );
  const [isApplying, setIsApplying] = useState(false);

  const [syncLoading, setSyncLoading] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncEnabled, setSyncEnabled] = useState<boolean | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncClientId, setSyncClientId] = useState("");
  const [syncSnapshots, setSyncSnapshots] = useState<RemoteSyncSnapshotItem[]>([]);
  const [pendingRestore, setPendingRestore] = useState<PendingRestoreState | null>(null);
  const [backupNote, setBackupNote] = useState("");
  const [confirmDialog, setConfirmDialog] = useState<{
    readonly kind: "restore" | "delete";
    readonly snapshot: RemoteSyncSnapshotItem;
  } | null>(null);
  const [remoteAccounts, setRemoteAccounts] = useState<RemoteHostAccountItem[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [syncingAccounts, setSyncingAccounts] = useState(false);

  const [sharedCatalog, setSharedCatalog] = useState<RemoteSharedCatalogResponse | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [importingLocalMcps, setImportingLocalMcps] = useState(false);
  const [showAddMcpForm, setShowAddMcpForm] = useState(false);
  const [mcpDraftSlug, setMcpDraftSlug] = useState("");
  const [mcpDraftName, setMcpDraftName] = useState("");
  const [mcpDraftTransport, setMcpDraftTransport] = useState<"http" | "stdio">("http");
  const [mcpDraftUrl, setMcpDraftUrl] = useState("");
  const [mcpDraftHeaders, setMcpDraftHeaders] = useState("");
  const [mcpDraftCommand, setMcpDraftCommand] = useState("");
  const [mcpDraftArgs, setMcpDraftArgs] = useState("");
  const [mcpDraftEnv, setMcpDraftEnv] = useState("");
  const [mcpDraftEngines, setMcpDraftEngines] = useState<Record<RemoteLocalMcpEngine, boolean>>({
    codex: true,
    claudeAgent: true,
    antigravity: true,
  });

  const targetInstanceId = summary.remoteInstanceIds[0] ?? null;
  const syncInstanceQuery = targetInstanceId
    ? `?instanceId=${encodeURIComponent(targetInstanceId)}`
    : "";

  const loadSharedCatalog = async () => {
    if (summary.connectedCount === 0 || !targetInstanceId) return;
    setCatalogLoading(true);
    try {
      const res = await callLocalRemoteSyncApi<RemoteSharedCatalogResponse>(
        `/api/remote-sync/shared-catalog${syncInstanceQuery}`,
      );
      setSharedCatalog(res);
    } catch {
      // keep previous state on transient network error
    } finally {
      setCatalogLoading(false);
    }
  };

  const handleImportLocalMcps = async () => {
    setImportingLocalMcps(true);
    try {
      const res = await callLocalRemoteSyncApi<DiscoverLocalMcpsResponse>(
        "/api/remote-sync/discover-local-mcps",
      );
      const found = res.servers ?? [];
      if (found.length === 0) {
        toastManager.add({
          type: "info",
          title: gt`No local CLI MCPs found`,
          description: gt`Scanned ~/.claude.json, ~/.codex/config.toml, and ~/.gemini/settings.json.`,
        });
        return;
      }
      const existingSlugs = new Set(localMcpServers.map((s) => s.slug.toLowerCase()));
      const additions = found.filter((s) => !existingSlugs.has(s.slug.toLowerCase()));
      if (additions.length === 0) {
        toastManager.add({
          type: "info",
          title: gt`All discovered MCPs are already configured`,
        });
        return;
      }
      onUpdateLocalMcpServers([...localMcpServers, ...additions]);
      toastManager.add({
        type: "success",
        title: gt`Imported ${{ count: additions.length }} local MCP server(s)`,
        description: gt`Credentials stay strictly on this computer. Takes effect on new sessions.`,
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Local MCP import failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setImportingLocalMcps(false);
    }
  };

  const handleAddLocalMcp = () => {
    const cleanSlug = mcpDraftSlug
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 31);
    if (!cleanSlug || !/^[a-z0-9]/.test(cleanSlug)) {
      toastManager.add({
        type: "error",
        title: gt`Invalid MCP slug`,
        description: gt`Use lowercase letters, digits, hyphens, or underscores (e.g. postgres).`,
      });
      return;
    }
    if (localMcpServers.some((s) => s.slug.toLowerCase() === cleanSlug)) {
      toastManager.add({
        type: "error",
        title: gt`MCP slug "${{ slug: cleanSlug }}" already exists`,
      });
      return;
    }
    const engines = (["codex", "claudeAgent", "antigravity"] as const).filter(
      (e) => mcpDraftEngines[e],
    );
    if (engines.length === 0) {
      toastManager.add({ type: "error", title: gt`Select at least one engine` });
      return;
    }

    const parseKvLines = (raw: string, sep: ":" | "="): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const idx = trimmed.indexOf(sep);
        if (idx > 0) {
          out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
        }
      }
      return out;
    };

    let nextItem: RemoteLocalMcpServerConfig;
    if (mcpDraftTransport === "http") {
      const url = mcpDraftUrl.trim();
      if (!/^https?:\/\//i.test(url)) {
        toastManager.add({
          type: "error",
          title: gt`Enter a valid http:// or https:// MCP endpoint URL`,
        });
        return;
      }
      const headers = parseKvLines(mcpDraftHeaders, ":");
      nextItem = {
        id: `local_${cleanSlug}_${Date.now()}`,
        slug: cleanSlug,
        name: mcpDraftName.trim() || cleanSlug,
        enabled: true,
        transport: "http",
        engines,
        url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    } else {
      const cmd = mcpDraftCommand.trim();
      if (!cmd) {
        toastManager.add({ type: "error", title: gt`Enter a command to spawn locally` });
        return;
      }
      const args = mcpDraftArgs
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const env = parseKvLines(mcpDraftEnv, "=");
      nextItem = {
        id: `local_${cleanSlug}_${Date.now()}`,
        slug: cleanSlug,
        name: mcpDraftName.trim() || cleanSlug,
        enabled: true,
        transport: "stdio",
        engines,
        command: cmd,
        ...(args.length > 0 ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    }

    onUpdateLocalMcpServers([...localMcpServers, nextItem]);
    setMcpDraftSlug("");
    setMcpDraftName("");
    setMcpDraftUrl("");
    setMcpDraftHeaders("");
    setMcpDraftCommand("");
    setMcpDraftArgs("");
    setMcpDraftEnv("");
    setShowAddMcpForm(false);
    toastManager.add({
      type: "success",
      title: gt`Added local MCP "local-${{ slug: cleanSlug }}"`,
      description: gt`Takes effect automatically on newly opened remote sessions.`,
    });
  };

  const loadRemoteAccounts = async () => {
    if (summary.connectedCount === 0 || !targetInstanceId) return;
    setAccountsLoading(true);
    try {
      const res = await callLocalRemoteSyncApi<RemoteHostAccountsResponse>(
        `/api/remote-sync/accounts${syncInstanceQuery}`,
      );
      setRemoteAccounts(res.accounts ?? []);
    } catch {
      // keep previous list if transient
    } finally {
      setAccountsLoading(false);
    }
  };

  const loadSyncSnapshots = async () => {
    if (summary.connectedCount === 0 || !targetInstanceId) return;
    setSyncLoading(true);
    setSyncError(null);
    try {
      const res = await callLocalRemoteSyncApi<RemoteSyncListResponse>(
        `/api/remote-sync/snapshots${syncInstanceQuery}`,
      );
      setSyncEnabled(res.enabled ?? false);
      setSyncClientId(res.clientId ?? "");
      setSyncSnapshots(res.snapshots ?? []);
      setPendingRestore(res.pendingRestore ?? null);
    } catch (err) {
      setSyncEnabled(null);
      setSyncError(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncLoading(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches remote backup snapshots from the primary server HTTP endpoint when remote mode connects or host URL changes.
  useEffect(() => {
    if (summary.connectedCount === 0 || !summary.url || !targetInstanceId) return;
    const qs = `?instanceId=${encodeURIComponent(targetInstanceId)}`;
    let cancelled = false;
    void callLocalRemoteSyncApi<RemoteSyncListResponse>(`/api/remote-sync/snapshots${qs}`)
      .then((res) => {
        if (cancelled) return;
        setSyncError(null);
        setSyncEnabled(res.enabled ?? false);
        setSyncClientId(res.clientId ?? "");
        setSyncSnapshots(res.snapshots ?? []);
        setPendingRestore(res.pendingRestore ?? null);
      })
      .catch((err) => {
        if (!cancelled) {
          setSyncEnabled(null);
          setSyncError(err instanceof Error ? err.message : String(err));
        }
      });
    void callLocalRemoteSyncApi<RemoteHostAccountsResponse>(`/api/remote-sync/accounts${qs}`)
      .then((res) => {
        if (!cancelled) {
          setRemoteAccounts(res.accounts ?? []);
        }
      })
      .catch(() => {});
    void callLocalRemoteSyncApi<RemoteSharedCatalogResponse>(`/api/remote-sync/shared-catalog${qs}`)
      .then((res) => {
        if (!cancelled) {
          setSharedCatalog(res);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [summary.connectedCount, summary.url, targetInstanceId]);

  const effectiveUrlInput = urlDraft ?? summary.url;
  const disabled = readOnly || !canManageProviders || isApplying;
  const hasUnsavedHostEdits =
    (urlDraft !== null && urlDraft.trim() !== summary.url.trim()) ||
    accessKeyInput.trim().length > 0;
  const normalizedWsUrl = normalizeRemoteHostWsUrlBrowser(effectiveUrlInput);
  const adminConsoleUrl = formatRemoteAdminConsoleUrl(effectiveUrlInput);
  const decodedKey = accessKeyInput.trim() ? decodeRemoteAccessKeyBrowser(accessKeyInput) : null;
  const anyDriverSelected = REMOTE_HOST_SUPPORTED_DRIVERS.some((d) => selectedDrivers[d]);

  const handleApply = async () => {
    if (!anyDriverSelected) {
      toastManager.add({
        type: "error",
        title: gt`Select at least one engine`,
        description: gt`Enable Codex, Claude Code, or Antigravity, or click Disconnect all.`,
      });
      return;
    }
    if (!normalizedWsUrl) {
      toastManager.add({
        type: "error",
        title: gt`Invalid Host URL`,
        description: gt`Enter a valid https:// or wss:// address (for example https://your-host.example.com:52018).`,
      });
      return;
    }

    const trimmedKey = accessKeyInput.trim();
    if (
      trimmedKey &&
      (trimmedKey.startsWith("t3sk_") || trimmedKey.startsWith("t3k_")) &&
      !decodedKey
    ) {
      toastManager.add({
        type: "error",
        title: gt`Invalid API Key`,
        description: gt`Paste the complete t3sk_... API key (or legacy t3k_... key) from your Host Admin Console.`,
      });
      return;
    }

    if (!trimmedKey) {
      // P1-11: Only reuse a saved key when the target normalized Host URL matches the host that key was saved for!
      const missingKeyDrivers = REMOTE_HOST_SUPPORTED_DRIVERS.filter(
        (driver) =>
          selectedDrivers[driver] &&
          (summary.savedKeyByDriver[driver] === undefined ||
            summary.savedUrlByDriver[driver] !== normalizedWsUrl),
      );
      if (missingKeyDrivers.length > 0) {
        const engineList = missingKeyDrivers.map((d) => DRIVER_LABELS[d]).join(", ");
        toastManager.add({
          type: "error",
          title: gt`API Key required`,
          description: gt`Paste your t3sk_... API key to enable ${{ engines: engineList }}.`,
        });
        return;
      }
    }

    setIsApplying(true);
    try {
      let allOk = true;
      for (const driver of REMOTE_HOST_SUPPORTED_DRIVERS) {
        const instanceId = defaultRemoteTargetInstanceId(driver);
        const existing = providerInstances?.[instanceId];
        const enableRemote = selectedDrivers[driver];
        if (!enableRemote && !summary.enabledDrivers[driver]) {
          continue;
        }
        const keyToStore = trimmedKey ? trimmedKey : summary.savedKeyByDriver[driver];
        const nextDeviceId =
          decodedKey?.kind === "api-key"
            ? ""
            : decodedKey?.kind === "device-key"
              ? decodedKey.deviceId
              : summary.deviceId;
        const nextConfig = buildProviderInstanceForRemoteHost({
          driver,
          existing,
          enableRemote,
          normalizedWsUrl,
          deviceId: nextDeviceId,
          accessKeyValue: keyToStore,
          preserveCredentials: true,
        });
        const ok = await onPersistInstance(instanceId, nextConfig);
        if (!ok) {
          allOk = false;
        }
      }
      if (allOk) {
        setUrlDraft(null);
        setAccessKeyInput("");
        toastManager.add({
          type: "success",
          title: gt`Remote Workspace Host updated`,
          description: gt`Connected via ${{ endpoint: normalizedWsUrl }}. Refreshing provider status...`,
        });
        await onRefreshProviders();
        void loadSyncSnapshots();
        void loadRemoteAccounts();
      }
    } finally {
      setIsApplying(false);
    }
  };

  const handleDisconnectAll = async () => {
    setIsApplying(true);
    try {
      const defaultIds = new Set<ProviderInstanceId>(
        REMOTE_HOST_SUPPORTED_DRIVERS.map((d) => defaultRemoteTargetInstanceId(d)),
      );
      // P0-07: Disconnect ALL active remote instances (both default AND extra synced multi-account instances)!
      const targetIds = new Set<ProviderInstanceId>(summary.remoteInstanceIds);
      for (const driver of REMOTE_HOST_SUPPORTED_DRIVERS) {
        if (summary.enabledDrivers[driver]) {
          targetIds.add(defaultRemoteTargetInstanceId(driver));
        }
      }
      for (const instanceId of targetIds) {
        const existing = providerInstances?.[instanceId];
        if (!existing) continue;
        const driver = existing.driver as RemoteHostSupportedDriver;
        if (!REMOTE_HOST_SUPPORTED_DRIVERS.includes(driver)) continue;
        const isDefault = defaultIds.has(instanceId);
        const nextConfig = buildProviderInstanceForRemoteHost({
          driver,
          existing: isDefault ? existing : { ...existing, enabled: false },
          enableRemote: false,
          normalizedWsUrl: "",
          deviceId: "",
          accessKeyValue: "",
          preserveCredentials: true,
        });
        await onPersistInstance(instanceId, nextConfig);
      }
      setAccessKeyInput("");
      setSelectedDrivers({ codex: false, claudeAgent: false, antigravity: false });
      setSyncSnapshots([]);
      setSyncError(null);
      setRemoteAccounts([]);
      toastManager.add({
        type: "success",
        title: gt`Disconnected from Remote Workspace Host`,
        description: gt`All providers switched back to local CLI mode. Your saved host URL and API key are preserved for quick reconnection.`,
      });
      await onRefreshProviders();
    } finally {
      setIsApplying(false);
    }
  };

  const handleSyncRemoteAccounts = async () => {
    if (hasUnsavedHostEdits || summary.connectedCount === 0) {
      toastManager.add({
        type: "error",
        title: gt`API Key required`,
        description: gt`Connect your Remote Workspace Host before syncing remote accounts.`,
      });
      return;
    }
    setSyncingAccounts(true);
    try {
      // P0-05 + P1-04: Perform controlled server-side sync bound strictly to the active Host targetInstanceId!
      if (!targetInstanceId) {
        throw new Error(gt`Connect your Remote Workspace Host before syncing remote accounts.`);
      }
      const res = await callLocalRemoteSyncApi<{
        ok: boolean;
        synced?: number;
        failed?: number;
        accounts?: RemoteHostAccountItem[];
        error?: string;
      }>("/api/remote-sync/sync-accounts", {
        method: "POST",
        body: { instanceId: targetInstanceId },
      });
      if (Array.isArray(res.accounts)) {
        setRemoteAccounts(res.accounts);
      }
      if (!res.ok) {
        throw new Error(res.error || gt`Failed to sync remote accounts`);
      }
      toastManager.add({
        type: "success",
        title: gt`Remote accounts synced`,
        description: gt`Linked ${{ count: res.synced ?? 0 }} remote account instance(s) into T3 Code.`,
      });
      await onRefreshProviders();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Failed to sync remote accounts`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncingAccounts(false);
    }
  };

  const handleBackupNow = async () => {
    if (!targetInstanceId) return;
    setSyncBusy(true);
    try {
      const res = await callLocalRemoteSyncApi<{ ok: boolean; snapshot: RemoteSyncSnapshotItem }>(
        "/api/remote-sync/backup",
        {
          method: "POST",
          body: { note: backupNote.trim(), instanceId: targetInstanceId },
        },
      );
      setBackupNote("");
      toastManager.add({
        type: "success",
        title: gt`Cloud backup saved`,
        description: gt`Uploaded ${{ count: res.snapshot.threadCount }} threads (${{ size: formatBytesCompact(res.snapshot.sizeBytes) }}) to the Remote Host.`,
      });
      await loadSyncSnapshots();
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Cloud backup failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncBusy(false);
    }
  };

  const handleConfirmedSyncAction = async () => {
    if (!confirmDialog || !targetInstanceId) return;
    const { kind, snapshot } = confirmDialog;
    setSyncBusy(true);
    try {
      if (kind === "restore") {
        const res = await callLocalRemoteSyncApi<{
          ok: boolean;
          pendingRestore: PendingRestoreState;
        }>("/api/remote-sync/restore", {
          method: "POST",
          body: { snapshotId: snapshot.snapshotId, instanceId: targetInstanceId },
        });
        setPendingRestore(res.pendingRestore);
        toastManager.add({
          type: "success",
          title: gt`Cloud backup verified & staged`,
          description: gt`Restart T3 Code to apply the restored database. Your previous local database will be backed up automatically.`,
        });
      } else {
        await callLocalRemoteSyncApi("/api/remote-sync/delete", {
          method: "POST",
          body: { snapshotId: snapshot.snapshotId, instanceId: targetInstanceId },
        });
        toastManager.add({
          type: "success",
          title: gt`Cloud snapshot deleted`,
          description: gt`Removed ${{ snapshotId: snapshot.snapshotId }} from the Remote Host.`,
        });
        await loadSyncSnapshots();
      }
      setConfirmDialog(null);
    } catch (err) {
      toastManager.add({
        type: "error",
        title: kind === "restore" ? gt`Restore failed` : gt`Delete failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncBusy(false);
    }
  };

  return (
    <SettingsSection
      title={gt`Remote Workspace Host`}
      description={gt`Connect multiple computers with one standard API key (t3sk_...). AI engines run on your remote host while files, Git, and commands execute locally on this machine.`}
      headerAction={
        <div className="flex items-center gap-2 text-xs">
          {adminConsoleUrl ? (
            <a
              href={adminConsoleUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/30 px-2 py-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <T>Admin Console</T>
              <ExternalLinkIcon className="size-3" />
            </a>
          ) : null}
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-medium",
              summary.connectedCount > 0
                ? "border-success/30 bg-success/10 text-success-foreground"
                : "border-border bg-muted/40 text-muted-foreground",
            )}
          >
            <GlobeIcon className="size-3" />
            {summary.connectedCount > 0 ? (
              syncClientId ? (
                <T>
                  Remote (<Var>{summary.connectedCount}</Var> engines · <Var>{syncClientId}</Var>)
                </T>
              ) : (
                <T>
                  Remote (<Var>{summary.connectedCount}</Var> engines)
                </T>
              )
            ) : (
              <T>Local mode</T>
            )}
          </span>
        </div>
      }
    >
      <SettingsGroup>
        <SettingsRow
          title={gt`Host / Relay URL`}
          description={
            normalizedWsUrl ? (
              <T>
                WebSocket endpoint:{" "}
                <code className="text-xs">
                  <Var>{normalizedWsUrl}</Var>
                </code>
              </T>
            ) : (
              gt`HTTPS or WSS address of your Remote Workspace Host or stateless TLS relay.`
            )
          }
          control={
            <Input
              className="w-72 sm:w-80"
              value={effectiveUrlInput}
              disabled={disabled}
              placeholder="https://your-host.example.com:52018"
              onChange={(event) => {
                setUrlDraft(event.target.value);
              }}
            />
          }
        />

        <SettingsRow
          title={gt`API Key`}
          description={
            decodedKey?.kind === "api-key" ? (
              <span className="inline-flex items-center gap-1 text-success-foreground">
                <CheckCircle2Icon className="size-3.5" />
                <T>Standard multi-device API key detected (auto per-device ID)</T>
              </span>
            ) : decodedKey?.kind === "device-key" ? (
              <span className="inline-flex items-center gap-1 text-success-foreground">
                <CheckCircle2Icon className="size-3.5" />
                <T>
                  Legacy device key · Device ID:{" "}
                  <code className="text-xs">
                    <Var>{decodedKey.deviceId}</Var>
                  </code>
                </T>
              </span>
            ) : summary.hasSavedKey ? (
              gt`API key saved. Paste a new t3sk_... key anytime to rotate or share across computers.`
            ) : (
              gt`Paste a standard t3sk_... API key created in your Host Admin Console (works on multiple computers simultaneously).`
            )
          }
          control={
            <div className="flex w-72 items-center gap-1.5 sm:w-80">
              <Input
                type={showKey ? "text" : "password"}
                value={accessKeyInput}
                disabled={disabled}
                placeholder={
                  summary.hasSavedKey ? gt`Saved (paste new t3sk_... to replace)` : "t3sk_..."
                }
                onChange={(event) => setAccessKeyInput(event.target.value)}
              />
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                disabled={disabled}
                aria-label={showKey ? gt`Hide API key` : gt`Show API key`}
                onClick={() => setShowKey((prev) => !prev)}
              >
                {showKey ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
              </Button>
            </div>
          }
        />

        <SettingsRow
          title={gt`Remote engines`}
          description={gt`Choose which engines run on the Remote Workspace Host. Checked engines switch to Remote mode; unchecked engines stay on Local CLI.`}
          control={
            <div className="flex flex-wrap items-center justify-end gap-3">
              {REMOTE_HOST_SUPPORTED_DRIVERS.map((driver) => {
                const instanceId = defaultRemoteTargetInstanceId(driver);
                const live = serverProviders.find((p) => p.instanceId === instanceId);
                const dot = driverLiveStatusDot(live, summary.enabledDrivers[driver], gt);
                return (
                  <label
                    key={driver}
                    className="flex cursor-pointer items-center gap-2 rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5 text-xs"
                  >
                    <span
                      className={cn("size-2 shrink-0 rounded-full", dot.colorClass)}
                      aria-label={dot.label}
                    />
                    <span className="font-medium">{DRIVER_LABELS[driver]}</span>
                    <span className="text-2xs text-muted-foreground">{dot.label}</span>
                    <Switch
                      checked={selectedDrivers[driver]}
                      disabled={disabled}
                      onCheckedChange={(checked) =>
                        setSelectedDrivers((prev) => ({ ...prev, [driver]: Boolean(checked) }))
                      }
                      aria-label={gt`Route ${{ engine: DRIVER_LABELS[driver] }} via Remote Workspace Host`}
                    />
                  </label>
                );
              })}
            </div>
          }
        />

        <SettingsRow
          title={gt`Local filesystem access`}
          description={
            filesystemScope === "workspace-only"
              ? gt`Restricts workspace file tools to the active project folder (and read-only chat attachments); shell commands always require per-call approval.`
              : gt`Matches native T3 behavior: Full Access threads can access any local drive or folder directly; other modes ask for your approval before accessing paths outside the project.`
          }
          control={
            <Select<RemoteWorkspaceFilesystemScope>
              value={filesystemScope}
              disabled={readOnly || !canManageProviders}
              onValueChange={(next) => {
                if (next === "follow-runtime-mode" || next === "workspace-only") {
                  onUpdateFilesystemScope(next);
                }
              }}
            >
              <SelectTrigger className="w-72 sm:w-80" size="sm">
                <SelectValue>
                  {filesystemScope === "workspace-only"
                    ? gt`Current project folder only (Strict sandbox)`
                    : gt`Follow thread access mode (Recommended)`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="follow-runtime-mode">
                  {gt`Follow thread access mode (Recommended)`}
                </SelectItem>
                <SelectItem value="workspace-only">
                  {gt`Current project folder only (Strict sandbox)`}
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          title={gt`Apply connection`}
          description={gt`Saves the host URL and API key to selected engines and checks live remote status.`}
          control={
            <div className="flex items-center gap-2">
              {summary.connectedCount > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => void handleDisconnectAll()}
                >
                  <UnplugIcon className="size-3.5" />
                  <T>Disconnect all</T>
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                disabled={disabled || !effectiveUrlInput.trim()}
                onClick={() => void handleApply()}
              >
                {isApplying ? <T>Applying...</T> : <T>Connect &amp; Apply</T>}
              </Button>
            </div>
          }
        />
      </SettingsGroup>

      {summary.connectedCount > 0 ? (
        <SettingsGroup>
          <SettingsRow
            title={gt`Remote Multi-Account Profiles`}
            description={gt`Discover all isolated engine accounts configured on your Remote Host and link them as native T3 provider instances (with pooled 5h/7d usage limits).`}
            control={
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={accountsLoading || syncingAccounts}
                  onClick={() => void loadRemoteAccounts()}
                >
                  <RefreshCwIcon className={cn("size-3.5", accountsLoading && "animate-spin")} />
                  <T>Refresh</T>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={
                    disabled ||
                    syncingAccounts ||
                    hasUnsavedHostEdits ||
                    remoteAccounts.length === 0
                  }
                  onClick={() => void handleSyncRemoteAccounts()}
                >
                  <UsersIcon className="size-3.5" />
                  {syncingAccounts ? <T>Syncing...</T> : <T>Sync accounts to T3</T>}
                </Button>
              </div>
            }
          />
          {remoteAccounts.length > 0 ? (
            <div className="divide-y divide-border/60 border-t border-border/60">
              {remoteAccounts.map((acct) => {
                const expectedDriver =
                  acct.engine === "codex"
                    ? "codex"
                    : acct.engine === "claude"
                      ? "claudeAgent"
                      : "antigravity";
                const cleanAcct = acct.accountId.trim().toLowerCase();
                const linked = Object.values(providerInstances ?? {}).some((inst) => {
                  if (!inst || inst.driver !== expectedDriver) return false;
                  const cfg = inst.config as Record<string, unknown> | undefined;
                  const cfgUrl =
                    typeof cfg?.remoteWorkspaceUrl === "string"
                      ? normalizeRemoteHostWsUrlBrowser(cfg.remoteWorkspaceUrl)
                      : null;
                  const cfgAcct =
                    typeof cfg?.remoteAccountId === "string" && cfg.remoteAccountId.trim()
                      ? cfg.remoteAccountId.trim().toLowerCase()
                      : "default";
                  return Boolean(normalizedWsUrl && cfgUrl === normalizedWsUrl && cfgAcct === cleanAcct);
                });
                return (
                  <div
                    key={`${acct.engine}:${acct.accountId}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-2xs uppercase text-foreground">
                        {acct.engine}
                      </span>
                      <span className="font-medium text-foreground">{acct.label}</span>
                      <span className="font-mono text-2xs text-muted-foreground">
                        ({acct.accountId})
                      </span>
                      {acct.email ? (
                        <span className="truncate text-muted-foreground">· {acct.email}</span>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-2xs",
                          acct.authenticated
                            ? "border-success/30 bg-success/10 text-success-foreground"
                            : "border-warning/30 bg-warning/10 text-warning-foreground",
                        )}
                      >
                        {acct.authenticated ? <T>Signed in</T> : <T>Not signed in</T>}
                      </span>
                      {linked ? (
                        <span className="text-2xs text-muted-foreground">
                          <T>Linked</T>
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="border-t border-border/60 px-4 py-3 text-xs text-muted-foreground">
              {accountsLoading ? (
                <T>Loading remote accounts...</T>
              ) : (
                <T>
                  Add extra Codex, Claude, or Antigravity accounts in your Host Admin Console
                  (Engines &amp; Accounts), then click Sync accounts to T3.
                </T>
              )}
            </div>
          )}
        </SettingsGroup>
      ) : null}

      {summary.connectedCount > 0 ? (
        <SettingsGroup>
          <SettingsRow
            title={gt`Cloud Backup & Cross-Device Restore`}
            description={
              syncEnabled === false
                ? gt`Cloud backup is disabled in your Host Admin Console (System -> Switches).`
                : gt`Back up your full local conversation database (statev2.sqlite) to the Remote Host to migrate across devices or recover from local data loss.`
            }
            control={
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Input
                  size="sm"
                  className="w-44"
                  value={backupNote}
                  disabled={disabled || syncBusy || syncEnabled === false}
                  placeholder={gt`Optional note...`}
                  onChange={(event) => setBackupNote(event.target.value)}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={syncLoading || syncBusy}
                  onClick={() => void loadSyncSnapshots()}
                >
                  <RefreshCwIcon className={cn("size-3.5", syncLoading && "animate-spin")} />
                  <T>Refresh</T>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={disabled || syncBusy || syncEnabled === false}
                  onClick={() => void handleBackupNow()}
                >
                  <CloudUploadIcon className="size-3.5" />
                  {syncBusy ? <T>Working...</T> : <T>Backup now</T>}
                </Button>
              </div>
            }
          />

          <SettingsRow
            title={gt`Automatic cloud backup`}
            description={gt`Automatically upload a snapshot when local threads change, pruning only older automatic backups while keeping manual backups intact.`}
            control={
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Select<string>
                  value={String(autoBackupIntervalMinutes)}
                  disabled={readOnly || !canManageProviders || !autoBackupEnabled}
                  onValueChange={(v) => {
                    const mins = Number(v);
                    if (Number.isFinite(mins) && mins >= 5) {
                      onUpdateAutoBackup({ remoteCloudAutoBackupIntervalMinutes: mins });
                    }
                  }}
                >
                  <SelectTrigger className="w-28" size="sm">
                    <SelectValue>
                      {autoBackupIntervalMinutes >= 60
                        ? gt`Every ${{ hours: Math.round(autoBackupIntervalMinutes / 60) }}h`
                        : gt`Every ${{ minutes: autoBackupIntervalMinutes }}m`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="15">{gt`Every 15m`}</SelectItem>
                    <SelectItem value="30">{gt`Every 30m`}</SelectItem>
                    <SelectItem value="60">{gt`Every 1h`}</SelectItem>
                    <SelectItem value="180">{gt`Every 3h`}</SelectItem>
                    <SelectItem value="360">{gt`Every 6h`}</SelectItem>
                    <SelectItem value="1440">{gt`Every 24h`}</SelectItem>
                  </SelectPopup>
                </Select>
                <Select<string>
                  value={String(autoBackupKeepCount)}
                  disabled={readOnly || !canManageProviders || !autoBackupEnabled}
                  onValueChange={(v) => {
                    const cnt = Number(v);
                    if (Number.isFinite(cnt) && cnt >= 1) {
                      onUpdateAutoBackup({ remoteCloudAutoBackupKeepCount: cnt });
                    }
                  }}
                >
                  <SelectTrigger className="w-28" size="sm">
                    <SelectValue>{gt`Keep ${{ count: autoBackupKeepCount }}`}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="5">{gt`Keep 5`}</SelectItem>
                    <SelectItem value="10">{gt`Keep 10`}</SelectItem>
                    <SelectItem value="20">{gt`Keep 20`}</SelectItem>
                    <SelectItem value="30">{gt`Keep 30`}</SelectItem>
                  </SelectPopup>
                </Select>
                <Switch
                  checked={autoBackupEnabled}
                  disabled={readOnly || !canManageProviders || syncEnabled === false}
                  onCheckedChange={(checked) =>
                    onUpdateAutoBackup({ remoteCloudAutoBackupEnabled: Boolean(checked) })
                  }
                  aria-label={gt`Enable automatic cloud backup`}
                />
              </div>
            }
          />

          {pendingRestore ? (
            <div className="border-t border-border/60 bg-success/10 px-4 py-3 text-xs text-success-foreground">
              <div className="font-medium">
                <T>
                  Restore staged (<Var>{pendingRestore.snapshotId}</Var>): restart T3 Code to apply
                </T>
              </div>
              <div className="mt-0.5 text-muted-foreground">
                <T>
                  Verified SQLite snapshot ready (<Var>{pendingRestore.threadCount ?? 0}</Var>{" "}
                  threads). Your current local database will be backed up automatically before
                  replacement on next launch.
                </T>
              </div>
            </div>
          ) : null}

          {syncError ? (
            <div className="flex items-start gap-2 border-t border-border/60 bg-destructive/10 px-4 py-3 text-xs text-destructive">
              <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
              <div className="min-w-0">
                <div className="font-medium">
                  <T>Could not reach Remote Host backup service</T>
                </div>
                <div className="mt-0.5 break-all opacity-90">{syncError}</div>
              </div>
            </div>
          ) : syncSnapshots.length > 0 ? (
            <div className="divide-y divide-border/60 border-t border-border/60">
              {syncSnapshots.slice(0, 6).map((snap) => (
                <div
                  key={snap.snapshotId}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 font-medium text-foreground">
                      <span>{snap.deviceName}</span>
                      <span className="text-muted-foreground">·</span>
                      <span className="font-normal text-muted-foreground">
                        {new Date(snap.createdAt).toLocaleString()}
                      </span>
                    </div>
                    <div className="mt-0.5 text-muted-foreground">
                      <T>
                        <Var>{snap.threadCount}</Var> threads · <Var>{snap.messageCount}</Var>{" "}
                        messages · <Var>{formatBytesCompact(snap.sizeBytes)}</Var>
                      </T>
                      {snap.note ? ` · ${snap.note}` : ""}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={disabled || syncBusy}
                      onClick={() => setConfirmDialog({ kind: "restore", snapshot: snap })}
                    >
                      <CloudDownloadIcon className="size-3" />
                      <T>Restore</T>
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={disabled || syncBusy}
                      aria-label={gt`Delete snapshot ${{ snapshotId: snap.snapshotId }}`}
                      onClick={() => setConfirmDialog({ kind: "delete", snapshot: snap })}
                    >
                      <Trash2Icon className="size-3" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="border-t border-border/60 px-4 py-3 text-xs text-muted-foreground">
              {syncLoading ? (
                <T>Checking remote snapshots...</T>
              ) : (
                <T>
                  No cloud snapshots stored for this API key yet. Click Backup now to create your
                  first recovery point.
                </T>
              )}
            </div>
          )}
        </SettingsGroup>
      ) : null}

      {summary.connectedCount > 0 ? (
        <SettingsGroup>
          <SettingsRow
            title={gt`Skills & MCP (Local Private + Server Shared)`}
            description={gt`Local user & project skills are discovered automatically across all three engines. Private local MCPs run strictly on this computer over the encrypted tunnel; team-shared skills & MCPs are managed centrally in the Host Admin Console.`}
            control={
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={disabled || catalogLoading}
                  onClick={() => void loadSharedCatalog()}
                >
                  <RefreshCwIcon className={cn("size-3", catalogLoading && "animate-spin")} />
                  <T>Refresh</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={disabled || importingLocalMcps}
                  onClick={() => void handleImportLocalMcps()}
                >
                  <DownloadIcon className="size-3" />
                  <T>Import local CLI MCPs</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={disabled}
                  onClick={() => setShowAddMcpForm((prev) => !prev)}
                >
                  <PlusIcon className="size-3" />
                  <T>Add local MCP</T>
                </Button>
              </div>
            }
          />

          <div className="border-t border-border/60 px-4 py-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-medium text-foreground">
                <T>Server-shared team catalog</T>
              </div>
              {adminConsoleUrl ? (
                <a
                  href={adminConsoleUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-2xs text-primary hover:underline"
                >
                  <T>Manage in /admin</T>
                  <ExternalLinkIcon className="size-3" />
                </a>
              ) : null}
            </div>
            <div className="mt-2 flex flex-wrap gap-2 text-2xs text-muted-foreground">
              <span className="rounded-md border border-border/70 bg-muted/40 px-2 py-0.5">
                <T>
                  Shared Skills: <Var>{sharedCatalog?.skills?.length ?? 0}</Var>
                </T>
              </span>
              <span className="rounded-md border border-border/70 bg-muted/40 px-2 py-0.5">
                <T>
                  Shared MCPs: <Var>{sharedCatalog?.mcps?.length ?? 0}</Var>
                </T>
              </span>
              <span
                className={cn(
                  "rounded-md border px-2 py-0.5",
                  sharedCatalog?.allowLocalMcpBridge === false
                    ? "border-destructive/40 bg-destructive/10 text-destructive"
                    : "border-border/70 bg-muted/40",
                )}
              >
                {sharedCatalog?.allowLocalMcpBridge === false ? (
                  <T>Local MCP tunnel disabled by host policy</T>
                ) : (
                  <T>Local MCP tunnel allowed</T>
                )}
              </span>
            </div>
            {(sharedCatalog?.skills?.length ?? 0) > 0 || (sharedCatalog?.mcps?.length ?? 0) > 0 ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {(sharedCatalog?.skills ?? []).map((s) => (
                  <span
                    key={s.id}
                    className="rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 font-mono text-2xs text-foreground"
                  >
                    skill:{s.slug}
                  </span>
                ))}
                {(sharedCatalog?.mcps ?? []).map((m) => (
                  <span
                    key={m.id}
                    className="rounded border border-success/30 bg-success/10 px-1.5 py-0.5 font-mono text-2xs text-foreground"
                  >
                    mcp:shared_{m.slug}
                  </span>
                ))}
              </div>
            ) : null}
          </div>

          {showAddMcpForm ? (
            <div className="space-y-3 border-t border-border/60 bg-muted/20 px-4 py-3 text-xs">
              <div className="grid gap-2 sm:grid-cols-3">
                <Input
                  size="sm"
                  value={mcpDraftSlug}
                  onChange={(e) => setMcpDraftSlug(e.target.value)}
                  placeholder={gt`Slug (e.g. postgres)`}
                />
                <Input
                  size="sm"
                  value={mcpDraftName}
                  onChange={(e) => setMcpDraftName(e.target.value)}
                  placeholder={gt`Display name`}
                />
                <Select
                  value={mcpDraftTransport}
                  onValueChange={(val) => setMcpDraftTransport(val === "stdio" ? "stdio" : "http")}
                >
                  <SelectTrigger size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="http">{gt`HTTP / SSE MCP`}</SelectItem>
                    <SelectItem value="stdio">{gt`Local Stdio MCP`}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>
              {mcpDraftTransport === "http" ? (
                <div className="space-y-2">
                  <Input
                    size="sm"
                    value={mcpDraftUrl}
                    onChange={(e) => setMcpDraftUrl(e.target.value)}
                    placeholder="http://127.0.0.1:8080/mcp"
                  />
                  <textarea
                    rows={2}
                    value={mcpDraftHeaders}
                    onChange={(e) => setMcpDraftHeaders(e.target.value)}
                    placeholder={gt`Optional headers (one Key: Value per line; stays local)`}
                    className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
              ) : (
                <div className="space-y-2">
                  <Input
                    size="sm"
                    value={mcpDraftCommand}
                    onChange={(e) => setMcpDraftCommand(e.target.value)}
                    placeholder={gt`Command (e.g. npx, python, uvx)`}
                  />
                  <textarea
                    rows={2}
                    value={mcpDraftArgs}
                    onChange={(e) => setMcpDraftArgs(e.target.value)}
                    placeholder={gt`Arguments (one argument per line)`}
                    className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs"
                  />
                  <textarea
                    rows={2}
                    value={mcpDraftEnv}
                    onChange={(e) => setMcpDraftEnv(e.target.value)}
                    placeholder={gt`Optional env vars (one KEY=VALUE per line; stays local)`}
                    className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  {(["codex", "claudeAgent", "antigravity"] as const).map((eng) => (
                    <label key={eng} className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={mcpDraftEngines[eng]}
                        onChange={(e) =>
                          setMcpDraftEngines((prev) => ({ ...prev, [eng]: e.target.checked }))
                        }
                      />
                      <span>{DRIVER_LABELS[eng]}</span>
                    </label>
                  ))}
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => setShowAddMcpForm(false)}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button type="button" size="xs" onClick={handleAddLocalMcp}>
                    <T>Save Local MCP</T>
                  </Button>
                </div>
              </div>
            </div>
          ) : null}

          {localMcpServers.length > 0 ? (
            <div className="divide-y divide-border/60 border-t border-border/60">
              {localMcpServers.map((srv) => (
                <div
                  key={srv.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 font-medium text-foreground">
                      <ServerIcon className="size-3.5 text-muted-foreground" />
                      <span className="font-mono">local-{srv.slug}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs uppercase text-muted-foreground">
                        {srv.transport}
                      </span>
                      <span className="font-normal text-muted-foreground">{srv.name}</span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">
                      {srv.transport === "http"
                        ? srv.url
                        : `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}`.trim()}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={srv.enabled}
                      disabled={disabled}
                      onCheckedChange={(checked) =>
                        onUpdateLocalMcpServers(
                          localMcpServers.map((item) =>
                            item.id === srv.id ? { ...item, enabled: Boolean(checked) } : item,
                          ),
                        )
                      }
                      aria-label={gt`Toggle local MCP ${{ slug: srv.slug }}`}
                    />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={disabled}
                      onClick={() =>
                        onUpdateLocalMcpServers(
                          localMcpServers.filter((item) => item.id !== srv.id),
                        )
                      }
                      aria-label={gt`Remove local MCP ${{ slug: srv.slug }}`}
                    >
                      <Trash2Icon className="size-3" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="border-t border-border/60 px-4 py-3 text-xs text-muted-foreground">
              <T>
                No local private MCP servers configured yet. Click Import local CLI MCPs or Add
                local MCP to bridge your local tools without sending credentials to the remote host.
              </T>
            </div>
          )}
        </SettingsGroup>
      ) : null}

      {confirmDialog ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-border bg-popover p-5 shadow-2xl">
            <h3 className="text-sm font-semibold text-foreground">
              {confirmDialog.kind === "restore" ? (
                <T>Restore conversation history from cloud?</T>
              ) : (
                <T>Delete cloud backup snapshot?</T>
              )}
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
              {confirmDialog.kind === "restore" ? (
                <T>
                  This will download and verify snapshot &quot;
                  <Var>{confirmDialog.snapshot.deviceName}</Var>&quot; (
                  <Var>{confirmDialog.snapshot.threadCount}</Var> threads,{" "}
                  <Var>{formatBytesCompact(confirmDialog.snapshot.sizeBytes)}</Var>) and stage it
                  for the next restart. Your existing local statev2.sqlite will be backed up
                  automatically before replacement.
                </T>
              ) : (
                <T>
                  Permanently delete snapshot <Var>{confirmDialog.snapshot.snapshotId}</Var> from
                  your Remote Workspace Host? This cannot be undone.
                </T>
              )}
            </p>
            <div className="mt-4 flex items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={syncBusy}
                onClick={() => setConfirmDialog(null)}
              >
                <T>Cancel</T>
              </Button>
              <Button
                type="button"
                size="sm"
                variant={confirmDialog.kind === "delete" ? "destructive" : "default"}
                disabled={syncBusy}
                onClick={() => void handleConfirmedSyncAction()}
              >
                {syncBusy ? (
                  <T>Working...</T>
                ) : confirmDialog.kind === "restore" ? (
                  <T>Stage Restore</T>
                ) : (
                  <T>Delete Snapshot</T>
                )}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </SettingsSection>
  );
}
