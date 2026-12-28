export { RemoteWorkspaceClient } from "./client/remoteClient.ts";
export {
  deleteRemoteSyncSnapshot,
  deriveRemoteHostHttpBase,
  downloadRemoteSyncSnapshot,
  fetchRemoteAccounts,
  fetchRemoteProviderLimits,
  fetchRemoteQuotaTelemetry,
  fetchRemoteSharedCatalog,
  listRemoteSyncSnapshots,
  runRemoteClaudeHistory,
  uploadRemoteSyncSnapshot,
  type CloudSyncSnapshotMeta,
  type RemoteQuotaTelemetry,
  type RemoteSyncClientConfig,
} from "./client/syncClient.ts";
export { WorkspacePathMapper } from "./workspace/pathMapper.ts";
export {
  discoverLocalHooksForEngine,
  discoverLocalSkillsForEngine,
  type LocalHookCommandSpec,
} from "./workspace/localExtensions.ts";
export type {
  AgentEngineKind,
  FilesystemScope,
  LocalHookDescriptor,
  LocalMcpTargetSpec,
  LocalSkillPayload,
  RemoteAccountSummary,
  RemoteProviderLimitWindow,
  RemoteProviderLimitsSnapshot,
  SessionPurpose,
  SharedMcpMeta,
  SharedSkillMeta,
} from "./protocol/types.ts";
export {
  decodeRemoteAccessKey,
  encodeRemoteAccessKey,
  isStandardApiKey,
  normalizeRemoteHostWsUrl,
} from "./protocol/accessKey.ts";
