import type { ClaudeUsageTracking } from "./claudeUsageTracking.ts";
import type {
  ActiveTurnTracker,
  CodexCumulativeSnapshot,
  RecentCompletedCodexTurn,
  BufferedCodexTurnSlot,
} from "./turnTypes.ts";
export type {
  ActiveTurnTracker,
  CodexCumulativeSnapshot,
  RecentCompletedCodexTurn,
  BufferedCodexTurnSlot,
};
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type { HostMcpStream } from "./mcpHttpStream.ts";
import * as path from "node:path";
import type { WebSocket } from "ws";
import type { SequenceReplayBuffer, TrafficMeter } from "../protocol/codec.ts";
import type {
  AgentEngineKind,
  AgentEventPayload,
  AgyProxyTerminatedMessage,
  AgyStdioOutMessage,
  ClaudeProxyTerminatedMessage,
  ClaudeStdioOutMessage,
  ClientCapabilities,
  CodexRpcNotifyMessage,
  CodexRpcServerRequestMessage,
  CodexRpcTerminatedMessage,
  HostEventMessage,
  RuntimeMode,
  ThreadOpenRequest,
  WorkspaceHookResMessage,
  WorkspaceMediaAckMessage,
  WorkspaceRootDescriptor,
  WorkspaceRpcResponse,
  WorkspaceToolName,
} from "../protocol/types.ts";
import type { AgyProxySession } from "./agyProxySession.ts";
import type { ClaudeProxySession } from "./claudeProxySession.ts";
import type { CodexProxySession } from "./codexProxySession.ts";
import type { AgentRunner } from "./runnerTypes.ts";
import type { EgressGuard } from "./egressGuard.ts";
import type { LeaseFileActivityTracker } from "./postCompactRehydrate.ts";
import type { LeaseMcpTaskStore } from "./leaseMcpTaskStore.ts";

export const MEDIA_LEDGER_TTL_MS = 10 * 60 * 1000;
export const SIDE_EFFECT_OUTCOME_TTL_MS = 5 * 60 * 1000;
export const SIDE_EFFECT_OUTCOME_MAX = 2000;
export { MAX_TURN_RESPONSE_CHARS, MAX_TURN_ITEMS } from "./turnTranscript.ts";
export const MAX_TURN_TOOLS = 100;
export const VALID_ENGINES = new Set<string>(["codex", "claude"]);

export interface ActiveMediaOpEntry {
  transferId: string;
  leaseId: string;
  opId: string;
  conn: ClientConnection;
  abortController: AbortController;
  sendAbort: (reason: string) => void;
}

export interface MediaOpInFlightEntry {
  argsHash: string;
  phase: "start_probe" | "downloading" | "committing";
  cancelPending: boolean;
  cancelReason?: string;
  promise: Promise<WorkspaceRpcResponse>;
}

export interface MediaOpCompletedEntry {
  argsHash: string;
  response: WorkspaceRpcResponse;
  ts: number;
}

export interface MediaOpCommitUnknownEntry {
  ts: number;
  cancelPending: boolean;
  cancelReason?: string;
}

export interface SideEffectRpcOutcomeEntry {
  argsHash: string;
  response: WorkspaceRpcResponse;
  ts: number;
}

export interface DispatchedSideEffectRpcEntry {
  deviceId: string;
  leaseId: string;
  opId: string;
  tool: WorkspaceToolName;
  argsHash: string;
  ts: number;
}

export interface LeakedClosingRunnerEntry {
  leaseId: string;
  keyId: string | null;
  deviceId: string;
  threadId: string;
  runner: AgentRunner;
  retrying: boolean;
  timer?: NodeJS.Timeout;
  onRealExit: () => void;
}

/**
 * Normalizes Antigravity / Gemini ACP usage payloads to match T3 native ACP adapter
 * (`packages/provider-acp/src/server/adapter.ts:427-452`):
 * - For ACP split payloads (`cachedReadTokens` present): `inputTokens` is non-cached input (already including
 *   `cachedWriteTokens`), so total input is `rawIn + cachedRead`, and `outputTokens` ALREADY includes `thoughtTokens`.
 * - Preserves explicit numeric zero values in final responses so stale streaming figures are never substituted.
 */
export function normalizeAgyAcpUsage(uObj: Record<string, unknown>): {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  hasExplicitInput: boolean;
  hasExplicitOutput: boolean;
  hasExplicitCachedRead: boolean;
  hasExplicitCachedWrite: boolean;
  hasExplicitTotal: boolean;
} {
  const numOrUndef = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = uObj[k];
      if (typeof v === "number" && Number.isFinite(v)) return Math.max(0, Math.floor(v));
    }
    return undefined;
  };
  const rawInOpt = numOrUndef("inputTokens", "input_tokens");
  const rawOutOpt = numOrUndef("outputTokens", "output_tokens");
  const cachedReadOpt = numOrUndef(
    "cachedReadTokens",
    "cached_read_tokens",
    "cacheReadInputTokens",
    "cachedTokens",
    "cached_tokens",
  );
  const cachedWriteOpt = numOrUndef(
    "cachedWriteTokens",
    "cached_write_tokens",
    "cacheCreationInputTokens",
  );
  const explicitTotalOpt = numOrUndef("totalTokens", "total_tokens");

  const rawIn = rawInOpt ?? 0;
  const rawOut = rawOutOpt ?? 0;
  const cachedRead = cachedReadOpt ?? 0;
  const cachedWrite = cachedWriteOpt ?? 0;

  const hasAcpSplitField =
    uObj.cachedReadTokens !== undefined || uObj.cached_read_tokens !== undefined;
  const inputTokens = hasAcpSplitField
    ? rawIn + cachedRead
    : Math.max(rawIn, cachedRead + cachedWrite);
  const outputTokens = rawOut;
  const cachedTokens = Math.min(inputTokens, cachedRead);
  const cacheWriteTokens = Math.min(Math.max(0, inputTokens - cachedTokens), cachedWrite);
  const computedTotal = inputTokens + outputTokens;
  const totalTokens =
    explicitTotalOpt !== undefined ? Math.max(explicitTotalOpt, computedTotal) : computedTotal;

  return {
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheWriteTokens,
    totalTokens,
    hasExplicitInput: rawInOpt !== undefined || cachedReadOpt !== undefined,
    hasExplicitOutput: rawOutOpt !== undefined,
    hasExplicitCachedRead: cachedReadOpt !== undefined,
    hasExplicitCachedWrite: cachedWriteOpt !== undefined,
    hasExplicitTotal: explicitTotalOpt !== undefined,
  };
}

export interface PairedDeviceRecord {
  deviceId: string;
  deviceName: string;
  tokenHash: string;
  createdAt: string;
  revoked: boolean;
}

export class DeviceRegistry {
  private readonly devices = new Map<string, PairedDeviceRecord>();
  private readonly storePath: string | undefined;

  constructor(storePath?: string) {
    this.storePath = storePath;
    this.reload();
  }

  reload(): void {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    const raw = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as {
      devices?: PairedDeviceRecord[];
    };
    this.devices.clear();
    for (const d of raw.devices ?? []) {
      this.devices.set(d.deviceId, d);
    }
  }

  private persist(): void {
    if (!this.storePath) return;
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true, mode: 0o700 });
    const data = JSON.stringify({ devices: [...this.devices.values()] }, null, 2);
    const tmp = `${this.storePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.storePath);
  }

  static hashToken(token: string): string {
    return crypto.createHash("sha256").update(token, "utf8").digest("hex");
  }

  pairDevice(
    deviceId: string,
    deviceName: string,
    explicitToken?: string,
  ): { deviceId: string; token: string } {
    const token = explicitToken ?? `t3rw_${crypto.randomBytes(24).toString("base64url")}`;
    this.devices.set(deviceId, {
      deviceId,
      deviceName,
      tokenHash: DeviceRegistry.hashToken(token),
      createdAt: new Date().toISOString(),
      revoked: false,
    });
    this.persist();
    return { deviceId, token };
  }

  revokeDevice(deviceId: string): boolean {
    const rec = this.devices.get(deviceId);
    if (!rec) return false;
    rec.revoked = true;
    this.persist();
    return true;
  }

  verify(deviceId: string, token: string): "ok" | "revoked" | "invalid" {
    const rec = this.devices.get(deviceId);
    if (!rec) return "invalid";
    if (rec.revoked) return "revoked";
    const provided = Buffer.from(DeviceRegistry.hashToken(token), "hex");
    const expected = Buffer.from(rec.tokenHash, "hex");
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      return "invalid";
    }
    return "ok";
  }

  listDevices(): Array<Omit<PairedDeviceRecord, "tokenHash">> {
    return [...this.devices.values()].map(({ tokenHash: _ignored, ...rest }) => rest);
  }
}

export interface PendingReverseRpc {
  opId: string;
  leaseId: string;
  isSideEffectFileOp?: boolean;
  awaitingApproval?: boolean;
  resolve: (res: WorkspaceRpcResponse) => void;
  timer: NodeJS.Timeout;
}

export const SIDE_EFFECT_FILE_TOOLS = new Set<WorkspaceToolName>([
  "workspace_write_file",
  "workspace_edit_file",
  "workspace_move",
  "workspace_delete",
]);

export function hashSideEffectRpcArgs(
  tool: WorkspaceToolName,
  args: Record<string, unknown>,
): string {
  const canonical = JSON.stringify(args, Object.keys(args).sort());
  return crypto.createHash("sha256").update(`${tool}:${canonical}`).digest("hex");
}

export function buildUnconfirmedSideEffectMessage(baseReason: string, opId: string): string {
  return `${baseReason}. Outcome is UNCONFIRMED: the file operation (opId=${opId}) may have already committed on the client. Call workspace_op_status with this opId or re-read the target file to confirm before retrying.`;
}

export type ProxyReplayFrame =
  | (CodexRpcNotifyMessage & { seq: number })
  | CodexRpcServerRequestMessage
  | CodexRpcTerminatedMessage
  | ClaudeStdioOutMessage
  | ClaudeProxyTerminatedMessage
  | AgyStdioOutMessage
  | AgyProxyTerminatedMessage;

export const TERMINAL_CODEX_TURN_STATUSES = new Set([
  "completed",
  "failed",
  "error",
  "cancelled",
  "canceled",
  "interrupted",
  "aborted",
]);

export interface ActiveLease {
  mode: "runner" | "codex-proxy" | "claude-proxy" | "agy-proxy";
  engine: AgentEngineKind;
  accountId: string;
  leaseId: string;
  leaseGeneration: number;
  /** Canonical owner bucket: `<keyId>::<clientId>` for standard API Keys, or legacy `deviceId` */
  deviceId: string;
  keyId: string | null;
  keyName: string;
  clientId: string;
  deviceName: string;
  clientIp: string;
  isDirectLoopback: boolean;
  startedAt: string;
  /** Exact connectionId currently owning this lease; null while disconnected or un-resumed (Fixes P0-R1!) */
  boundConnectionId: string | null;
  threadId: string;
  workspaceId: string;
  stableWorkspaceKey: string;
  callbackSecret: string;
  /** Authorized client roots for this lease (used to normalize hook payloads back to client paths) */
  roots?: ReadonlyArray<WorkspaceRootDescriptor>;
  /** Effective runtime mode for this lease (used to avoid approval prompts during post-compact rehydration) */
  runtimeMode?: RuntimeMode;
  /** Actual Host-side working directory (ephemeral or persistent <dataDir>/workspaces/.../work) */
  workCwd?: string;
  /** Opaque local hookIds registered by the client for this lease (double-allowlist on Host + Client) */
  registeredHookIds?: Set<string>;
  /** True when Host-internal SessionStart(compact) 5-file rehydration is enabled for this Claude chat lease */
  postCompactRehydrateEnabled?: boolean;
  /** Pure in-memory LRU of recently touched workspace text files for post-compact rehydration */
  fileActivityTracker?: LeaseFileActivityTracker;
  /** Lease-scoped authoritative store for MCP tasks & background exec spawn receipts (survives stdio bridge restarts) */
  mcpTaskStore?: LeaseMcpTaskStore;
  runner?: AgentRunner;
  codexProxy?: CodexProxySession;
  claudeProxy?: ClaudeProxySession;
  agyProxy?: AgyProxySession;
  replayBuffer: SequenceReplayBuffer<HostEventMessage>;
  proxyReplayBuffer?: SequenceReplayBuffer<ProxyReplayFrame>;
  lastActivityMs: number;
  disconnectedAtMs?: number;
  expiryTimer?: NodeJS.Timeout;
  destroyed: boolean;
  /** Resolved persistent workspace directory retained by this lease (ref-counted until true process exit) */
  retainedWorkspaceDir?: string | null;
  /** Exclusive login owner token when this lease is a remote client-initiated Agy login session */
  agyLoginOwner?: string;
  allowedMcpBridgeRoutes?: Set<string>;
  mcpToolHeaders?: Map<string, import("../protocol/mcpHttp.ts").McpToolHeaders>;
  activeTurn?: ActiveTurnTracker;
  settledRunnerTurns?: Map<string, import("./turnTypes.ts").RunnerSettlement>;
  claudeTracking?: ClaudeUsageTracking;
  claudeResumeId?: string;
  /** P1-02: Pending overlapping Codex turn/start tracker stored on lease so early turn/started claims the exact same tracker */
  pendingCodexTurn?: ActiveTurnTracker;
  /** P1-R2-02: Serializes concurrent Codex `turn/start` RPCs until upstream confirms/rejects nativeTurnId */
  codexTurnStartChain?: Promise<void>;
  /** P1-R2-02: Bounded set of already-settled Codex nativeTurnIds to ignore duplicate turn/started & turn/completed */
  settledCodexTurnIds?: Set<string>;
  /** P1-11 + P1-03 + P1-R2-03: Bounded history of recently settled Codex turns (independent of recordUsageMetrics) */
  recentCompletedCodexTurns?: RecentCompletedCodexTurn[];
  /** P1-R2-05: Per-session active Agy turns when multiple ACP sessions overlap on one lease */
  agyActiveTurnsBySession?: Map<string, ActiveTurnTracker>;
  /** P1-13 + P1-06 + P1-R2-05: Tracks confirmed per-session ACP model selections with monotonic sequence guard */
  agyConfirmedModelBySession?: Map<string, string>;
  agyModelSeqCounter?: number;
  agyConfirmedModelSeqBySession?: Map<string, number>;
  agyPendingModelRequests?: Map<
    string | number,
    {
      method: "session/new" | "session/load" | "session/set_model" | "session/set_config_option";
      seq: number;
      sessionId?: string;
      requestedModel?: string;
    }
  >;
  codexChildOwners?: import("./codexChildTurns.ts").CodexChildTurns;
  lastCodexCumulativeByThread?: Map<string, CodexCumulativeSnapshot>;
  evictedCodexSubagents?: Set<string>;
  resumedCodexThreads?: Set<string>;
  /** P0-R9-01 + P1-R13-01: Per-thread concurrent resume & fork state (never misclassify forked threads as subagents) */
  codexResumeStateByThread?: Map<
    string,
    {
      inFlight: number;
      confirmed: boolean;
      isForkedThread?: boolean;
      forkedAwaitingNewTurn?: boolean;
    }
  >;
  /** P0-R6-01 + P0-R7-02 + P0-R8-01: Terminal pre-resume & discarded historical turn IDs (never billed as new turns) */
  historicalCodexTurnIds?: Set<string>;
  /** P0-R8-02: Terminal turn IDs seen via `thread/resume` while a `turn/start` RPC awaits confirmation (committed after RPC resolves/rejects) */
  deferredHistoricalCodexTurnIds?: Set<string> | undefined;
  /** P0-R6-01 + P0-R7-01 + P1-R7-01 + P1-R7-02: Bounded (64-slot) per-(threadId, turnId) lifecycle & merged cumulative token buffer while a Codex `turn/start` awaits RPC confirmation */
  unattributedCodexTurnBuffer?: Map<string, BufferedCodexTurnSlot> | undefined;
}

export type PendingT3McpStream = HostMcpStream;

export interface ClientConnection {
  connectionId: string;
  /** Canonical owner bucket: `<keyId>::<clientId>` for standard API Keys, or legacy `deviceId` */
  deviceId: string;
  keyId: string | null;
  keyName: string;
  clientId: string;
  deviceName: string;
  clientIp: string;
  isDirectLoopback: boolean;
  connectedAt: string;
  socket: WebSocket;
  capabilities: ClientCapabilities;
  meter: TrafficMeter;
  pendingRpcs: Map<string, PendingReverseRpc>;
  pendingMediaAcks: Map<
    string,
    {
      resolve: (ack: WorkspaceMediaAckMessage) => void;
      timer: NodeJS.Timeout;
      awaitingApproval?: boolean;
    }
  >;
  pendingHooks: Map<
    string,
    { leaseId: string; resolve: (res: WorkspaceHookResMessage) => void; timer: NodeJS.Timeout }
  >;
  pendingT3McpStreams: Map<string, PendingT3McpStream>;
  lastSeenMs: number;
}

export type CredentialAuthResult =
  | {
      ok: true;
      kind: "api-key" | "legacy";
      ownerId: string;
      keyId: string | null;
      keyName: string;
      clientId: string;
      syncBucketKey: string;
    }
  | {
      ok: false;
      httpStatus: 401 | 403;
      errorCode: "AUTH_INVALID" | "DEVICE_REVOKED";
      message: string;
    };

export interface RemoteWorkspaceHostOptions {
  host?: string;
  port?: number;
  hostName?: string;
  dataDir?: string;
  adminPassword?: string;
  registry: DeviceRegistry;
  codexAuthSourceDir: string;
  codexExecutable?: string;
  /** Optional override for deterministic unit tests of Host-side media download streaming */
  mediaDownloader?: (
    rawUrl: string,
    opts: { expectedBytes: number; maxBytes: number; totalTimeoutMs: number; signal?: AbortSignal },
    onChunk: (buf: Buffer) => Promise<void>,
  ) => Promise<{ bytes: number; sha256: string }>;
  /** Optional host-side Markdown file materialized as $CODEX_HOME/AGENTS.md for Codex chat sessions only */
  codexAgentsMdFile?: string;
  /** Optional host-side Markdown file appended to Claude system prompt for Claude chat sessions only */
  claudeMdFile?: string;
  /** Optional host-side Markdown file appended to Antigravity system prompt for Antigravity chat sessions only */
  agyMdFile?: string;
  claudeExecutable?: string;
  claudeProxyUrl?: string;
  claudeProxyVerified?: boolean;
  claudeConfigDir?: string;
  agyExecutable?: string;
  agyAuthDir?: string;
  /** Mandatory outbound proxy URL for ALL Agent runners on Host (e.g. socks5h://127.0.0.1:1080) */
  egressProxyUrl?: string;
  /** Fail-closed expected exit IP (e.g. "203.0.113.10"); Host refuses to spawn Codex/Claude/Agy if mismatched */
  requireExitIp?: string;
  /**
   * Opt-in flag allowing direct host internet egress when NO `egressProxyUrl`/`requireExitIp` is configured
   * (for standalone overseas VPS deployments). Default is `false` (fail-closed for Claude/Agy/logins/limits).
   * Ignored whenever `egressGuard` is configured (configured proxy/IP pinning always wins).
   */
  allowDirectEgress?: boolean;
  /** Optional custom IP verifier for deterministic tests */
  egressVerifier?: (httpProxyUrl: string) => Promise<string>;
  mcpBridgeScriptPath: string;
  /** Optional explicit path to compiled hookBridge.js (defaults to sibling of mcpBridgeScriptPath) */
  hookBridgeScriptPath?: string;
  disconnectGraceMs?: number;
  /** Request lifetime, including the time spent draining a slow HTTP consumer. */
  mcpStreamTimeoutMs?: number;
  rpcTimeoutMs?: number;
  /** Max simultaneous live runners per device (protects 2.4GB VPS from OOM) */
  maxActiveRunnersPerDevice?: number;
  /** Max simultaneous live runners across ALL devices combined on this Host (Fixes P1-R8!) */
  maxTotalActiveRunners?: number;
  /** Idle runner reaper threshold in ms (default 30 min) */
  idleRunnerTtlMs?: number;
  /** Optional overrides for centralized on-demand OAuth pre-refresh */
  oauthPreRefreshMarginMs?: number;
  oauthRefreshTimeoutMs?: number;
  runnerFactory?: (opts: {
    engine: "codex" | "claude";
    leaseId: string;
    deviceId: string;
    threadId: string;
    workspaceId: string;
    req: ThreadOpenRequest;
    clientCaps: ClientCapabilities;
    callbackUrl: string;
    callbackSecret: string;
    onEvent: (ev: AgentEventPayload) => void;
  }) => Promise<AgentRunner>;
}
