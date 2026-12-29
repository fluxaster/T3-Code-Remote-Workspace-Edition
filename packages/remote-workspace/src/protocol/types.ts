import type { ApprovalDecision, ApprovalError, ApprovalPolicy } from "./approval.ts";

export const PROTOCOL_VERSION = 2 as const;

export type PlatformKind = "win32" | "linux" | "darwin";
export type AgentEngineKind = "codex" | "claude" | "agy";
export type SessionPurpose = "chat" | "health-check" | "text-generation" | "login";
export type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";
export type FilesystemScope = "follow-runtime-mode" | "workspace-only";
export type ShellKind = "auto" | "pwsh" | "powershell" | "bash" | "cmd";
export type EolStyle = "lf" | "crlf" | "mixed" | "none";

export interface WorkspaceRootDescriptor {
  /** "." for primary root, or "@<alias>" for explicitly approved extra root */
  id: string;
  displayName: string;
  /** Display path on client machine (for UI/orientation only, never trusted for auth) */
  clientDisplayPath: string;
  readOnly?: boolean;
}

export interface ClientCapabilities {
  platform: PlatformKind;
  arch: string;
  shells: ReadonlyArray<Exclude<ShellKind, "auto">>;
  defaultShell: Exclude<ShellKind, "auto">;
  hasRipgrep: boolean;
  hasGit: boolean;
  hasPython: boolean;
  caseInsensitiveFs: boolean;
  supportsCompression: boolean;
  supportsMcpFlowControl?: boolean;
  /** Client supports chunked ws.media.transfer / ws.media.ack binary media delivery (Fixes P2-04) */
  supportsMediaTransfer?: boolean;
  /** Client supports zero-RCE reverse local hook execution (ws.hook.exec / ws.hook.res) */
  supportsHookBridge?: boolean;
  /** Client enforces silentIfApprovalRequired on read-only rehydrate RPCs (never prompts user) */
  supportsSilentRehydrate?: boolean;
  /** Client enforces silentIfApprovalRequired on read-only workspace_task_control (list/status/tail) RPCs */
  supportsSilentTaskQuery?: boolean;
  /** Supports waitMs for task status and cursor-based output/tail reads. */
  supportsTaskQueryWait?: boolean;
}

export interface HostCapabilities {
  platform: PlatformKind;
  arch: string;
  engines: ReadonlyArray<{
    kind: AgentEngineKind;
    available: boolean;
    version?: string;
    reason?: string;
    proxyEnforced?: boolean;
  }>;
  supportsSubagents: boolean;
  supportsSteer: boolean;
  supportsResume: boolean;
  /** Host supports multi-account selection and returns resolved accountId on open ACKs */
  supportsAccountSelection?: boolean;
  /** Host supports true SSE chunked streaming (t3mcp.http.head/chunk/end/abort) */
  supportsT3McpStreaming?: boolean;
  /** Clients may report waiting for a human decision before executing a workspace RPC. */
  supportsApprovalState?: boolean;
  /** Host enforces `purpose` & `allowWorkspaceTools` isolation on proxy open requests */
  supportsSessionPurpose?: boolean;
  /** Host has compiled hookBridge.js available and supports reverse local hook execution */
  supportsHookBridge?: boolean;
}

// ---------- Handshake, Multi-Lease Resume & Auth ----------

export interface LeaseResumeCursor {
  threadId: string;
  workspaceId: string;
  leaseId: string;
  leaseGeneration: number;
  lastAckSeq: number;
}

export interface LeaseResumeOutcome {
  threadId: string;
  leaseId: string;
  status: "active" | "expired" | "terminated";
  leaseGeneration: number;
  replayedCount: number;
  /** True if events after lastAckSeq were evicted from the bounded replay buffer */
  gapDetected?: boolean;
  /** Earliest sequence still available when gapDetected is true */
  droppedBeforeSeq?: number;
  /** Real exit code & reason when status === "terminated" (Fixes P1-09!) */
  exitCode?: number | null;
  reason?: string;
}

export interface HelloRequest {
  type: "hello";
  protocolVersion: number;
  deviceId: string;
  deviceName: string;
  token: string;
  capabilities: ClientCapabilities;
  /** Multi-lease resume array; each active thread resumes independently */
  resume?: ReadonlyArray<LeaseResumeCursor>;
}

export interface RemoteAccountSummary {
  accountId: string;
  engine: AgentEngineKind;
  label: string;
  enabled: boolean;
  authenticated: boolean;
  email?: string;
  isDefault?: boolean;
  updatedAt?: string | null;
}

export interface RemoteProviderLimitWindow {
  id: string;
  kind: "session" | "weekly" | "monthly" | "other";
  label: string;
  usedPercent: number;
  resetsAt?: string;
  windowDurationMins?: number;
}

export interface ProviderLimitsRefresh {
  fresh?: boolean;
  /** Echo the exact checkedAt of the probeFailed snapshot for one bounded retry. */
  recoverFromFailedAt?: string;
}

export interface RemoteProviderLimitsRequest extends ProviderLimitsRefresh {
  engine?: AgentEngineKind;
  accountId?: string;
  resolveDefault?: boolean;
  /** Original sync client spelling of fresh. Both use refresh=1 on the wire. */
  refresh?: boolean;
}

export interface RemoteProviderLimitsSnapshot {
  engine: AgentEngineKind;
  accountId: string;
  email?: string;
  planLabel?: string;
  checkedAt: string;
  windows: RemoteProviderLimitWindow[];
  unavailableReason?: string;
  unavailableMessage?: string;
}

export interface HelloAck {
  type: "hello.ack";
  protocolVersion: number;
  hostId: string;
  hostName: string;
  deviceId: string;
  connectionId: string;
  capabilities: HostCapabilities;
  /** Authorized engine accounts available on this Remote Workspace Host */
  accounts?: ReadonlyArray<RemoteAccountSummary>;
  resumedLeases: ReadonlyArray<LeaseResumeOutcome>;
}

export interface HelloError {
  type: "hello.error";
  code:
    | "UNSUPPORTED_VERSION"
    | "AUTH_INVALID"
    | "DEVICE_REVOKED"
    | "LEASE_EXPIRED"
    | "INTERNAL_ERROR";
  message: string;
}

// ---------- Thread / Session Control (Client A -> Host S) ----------

export interface ThreadOpenRequest {
  type: "thread.open";
  requestId: string;
  threadId: string;
  engine: AgentEngineKind;
  accountId?: string;
  model?: string;
  reasoningEffort?: string;
  runtimeMode: RuntimeMode;
  filesystemScope?: FilesystemScope;
  workspaceId: string;
  roots: ReadonlyArray<WorkspaceRootDescriptor>;
  resumeProviderThreadId?: string;
  projectInstructions?: string;
}

export interface ThreadOpenAck {
  type: "thread.open.ack";
  requestId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  providerThreadId: string;
  engine: AgentEngineKind;
  accountId?: string;
  capabilities: {
    nativeSubagents: boolean;
    steer: boolean;
    interrupt: boolean;
  };
}

export interface TurnStartRequest {
  type: "turn.start";
  requestId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  turnId: string;
  text: string;
  model?: string;
  reasoningEffort?: string;
  attachments?: ReadonlyArray<{
    id: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    base64Data?: string;
  }>;
}

export interface TurnSteerRequest {
  type: "turn.steer";
  requestId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  turnId: string;
  text: string;
}

export interface TurnInterruptRequest {
  type: "turn.interrupt";
  requestId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  turnId?: string;
  subagentThreadId?: string;
}

export interface ThreadCloseRequest {
  type: "thread.close";
  requestId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  reason?: string;
}

export interface ApprovalDecisionMessage {
  type: "approval.decision";
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  approvalId: string;
  decision: "accept" | "acceptForSession" | "decline" | "cancel";
  note?: string;
}

export interface ControlAck {
  type: "control.ack";
  requestId: string;
  ok: boolean;
  errorCode?: string;
  errorMessage?: string;
  data?: Record<string, unknown>;
}

// ---------- Host Events (Host S -> Client A) ----------

export type AgentEventPayload =
  | {
      kind: "turn.started";
      turnId: string;
      providerTurnId?: string;
      subagentThreadId?: string;
    }
  | {
      kind: "message.delta";
      turnId: string;
      itemId: string;
      delta: string;
      phase?: "commentary" | "final_answer" | "reasoning";
      subagentThreadId?: string;
    }
  | {
      kind: "message.completed";
      turnId: string;
      itemId: string;
      text: string;
      phase?: "commentary" | "final_answer" | "reasoning";
      subagentThreadId?: string;
    }
  | {
      kind: "tool.started";
      turnId: string;
      itemId: string;
      toolName: string;
      arguments: Record<string, unknown>;
      workspacePath?: string;
      subagentThreadId?: string;
    }
  | {
      kind: "tool.completed";
      turnId: string;
      itemId: string;
      toolName: string;
      status: "completed" | "failed" | "declined";
      summary?: string;
      output?: string;
      workspacePath?: string;
      durationMs?: number;
      subagentThreadId?: string;
    }
  | {
      kind: "subagent.updated";
      turnId: string;
      subagentThreadId: string;
      agentPath?: string;
      status: "started" | "running" | "completed" | "failed" | "cancelled";
      summary?: string;
    }
  | {
      kind: "approval.requested";
      turnId: string;
      approvalId: string;
      allowedDecisions?: readonly ApprovalDecision[];
      toolName: string;
      arguments: Record<string, unknown>;
      reason?: string;
      workspacePath?: string;
      subagentThreadId?: string;
    }
  | {
      kind: "turn.completed";
      turnId: string;
      status: "completed" | "interrupted" | "failed";
      errorMessage?: string;
      diagnostics?: ClaudeFailureDiagnostics;
      endReason?: TurnEndReason;
      usage?: TurnUsageMetadata & {
        model?: string;
        inputTokens?: number;
        outputTokens?: number;
        cachedInputTokens?: number;
        cacheWriteTokens?: number;
        cacheWrite1hTokens?: number;
        modelUsageBreakdown?: ReadonlyArray<{
          model: string;
          inputTokens: number;
          outputTokens: number;
          cachedTokens: number;
          cacheWriteTokens?: number;
          cacheWrite1hTokens?: number;
          contextTokens?: number;
        }>;
      };
      subagentThreadId?: string;
    }
  | {
      kind: "session.notice";
      level: "info" | "warn" | "error";
      code: string;
      message: string;
    };

export interface HostEventMessage {
  type: "host.event";
  seq: number;
  timestampMs: number;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  event: AgentEventPayload;
}

export interface EventAckMessage {
  type: "event.ack";
  leaseId: string;
  leaseGeneration: number;
  seq: number;
}

export interface LeaseExpiredMessage {
  type: "lease.expired";
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  reason: string;
}

export interface WorkspaceApprovalState {
  type: "ws.approval.state";
  /** Connection-scoped RPC ID or media start transfer ID. */
  requestId: string;
  state: "waiting" | "approved";
}

export interface WorkspaceRpcCancelMessage {
  type: "ws.rpc.cancel";
  opId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  reason?: string;
}

export interface WorkspaceMediaTransferMessage extends ApprovalPolicy {
  type: "ws.media.transfer";
  transferId: string;
  phase: "start" | "chunk" | "commit" | "abort";
  opId?: string;
  resourceFingerprint?: string;
  threadId?: string;
  leaseId?: string;
  leaseGeneration?: number;
  workspaceId?: string;
  path?: string;
  expectedBytes?: number;
  mimeType?: string;
  overwrite?: boolean;
  seq?: number;
  dataBase64?: string;
  sha256?: string;
  reason?: string;
}

export interface WorkspaceMediaAckMessage {
  type: "ws.media.ack";
  transferId: string;
  seq?: number;
  ok: boolean;
  replayed?: boolean;
  path?: string;
  clientPath?: string;
  bytes?: number;
  sha256?: string;
  errorCode?: WorkspaceRpcResponse["errorCode"];
  errorMessage?: string;
}

export const MAX_LOCAL_SKILLS_PER_LEASE = 64;
export const MAX_LOCAL_SKILL_BYTES = 128 * 1024;
export const MAX_LOCAL_SKILLS_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_LOCAL_HOOKS_PER_LEASE = 128;

export interface LocalSkillPayload {
  /** Safe directory slug matching /^[a-z0-9][a-z0-9._-]{0,63}$/i */
  slug: string;
  name: string;
  description?: string;
  /** Full SKILL.md markdown text */
  content: string;
  /** Original client-side skill directory path (for agent reference via workspace tools) */
  clientDir?: string;
  /** Discovery scope on the client machine (project vs user) */
  scope?: "project" | "user";
}

export type RemoteHookEventName =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "SubagentStart"
  | "Stop";

export interface LocalHookDescriptor {
  /** Opaque client-scoped identifier mapped strictly in client memory (NEVER contains shell command!) */
  hookId: string;
  event: RemoteHookEventName;
  matcher?: string;
  /** Timeout in seconds (1..600) */
  timeoutSec?: number;
  /** Optional Codex hook additionalContextLimit */
  additionalContextLimit?: number;
}

export interface WorkspaceHookExecMessage {
  type: "ws.hook.exec";
  reqId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  hookId: string;
  event: RemoteHookEventName;
  engine: AgentEngineKind;
  payloadJson: string;
  timeoutMs: number;
}

export interface WorkspaceHookResMessage {
  type: "ws.hook.res";
  reqId: string;
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  errorMessage?: string;
}

export interface WorkspaceHookCancelMessage {
  type: "ws.hook.cancel";
  reqId: string;
  leaseId: string;
  leaseGeneration: number;
  reason?: string;
}

// ---------- Constrained Codex JSON-RPC Tunnel (Native T3 RemoteCodexAppServerClientFactory) ----------

export const CODEX_AUTO_COMPACT_WINDOW_MIN = 100_000;
export const CODEX_AUTO_COMPACT_WINDOW_MAX = 1_000_000;

export function normalizeCodexAutoCompactWindow(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    return undefined;
  }
  if (raw < CODEX_AUTO_COMPACT_WINDOW_MIN || raw > CODEX_AUTO_COMPACT_WINDOW_MAX) {
    return undefined;
  }
  return raw;
}

export interface CodexProxyOpenRequest {
  type: "codex.proxy.open";
  requestId: string;
  threadId: string;
  workspaceId: string;
  accountId?: string;
  runtimeMode: RuntimeMode;
  filesystemScope?: FilesystemScope;
  roots: ReadonlyArray<WorkspaceRootDescriptor>;
  projectInstructions?: string;
  /** Session purpose controls tool registration and native history persistence (defaults to "chat") */
  purpose?: SessionPurpose;
  /** When purpose is "text-generation", allow read-only workspace tools (e.g. investigate checkout) */
  allowWorkspaceTools?: boolean;
  /** Strictly validated Codex auto-compact token limit (100,000..1,000,000 integer) injected as `-c model_auto_compact_token_limit=<n>` */
  autoCompactWindow?: number;
  /** Client-registered MCP reverse-tunnel route IDs (e.g. ["t3-code", "local-postgres"]) */
  t3McpBridgeRoutes?: ReadonlyArray<string>;
  t3McpTimeouts?: Readonly<Record<string, number>>;
  /** Engine-scoped personal skills synced from this client machine */
  localSkills?: ReadonlyArray<LocalSkillPayload>;
  /** Engine-scoped local hook descriptors (opaque IDs only — commands stay strictly on the client!) */
  localHooks?: ReadonlyArray<LocalHookDescriptor>;
}

export interface CodexProxyOpenAck {
  type: "codex.proxy.open.ack";
  requestId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  hostPlatform: PlatformKind;
  accountId?: string;
  codexVersion?: string;
}

export interface CodexProxyCloseRequest {
  type: "codex.proxy.close";
  requestId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  reason?: string;
}

export interface CodexRpcRequestMessage {
  type: "codex.rpc.request";
  rpcId: string;
  leaseId: string;
  leaseGeneration: number;
  method: string;
  params?: unknown;
}

export interface CodexRpcResponseMessage {
  type: "codex.rpc.response";
  rpcId: string;
  leaseId: string;
  leaseGeneration: number;
  ok: boolean;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface CodexRpcNotifyMessage {
  type: "codex.rpc.notify";
  /** Monotonic per-lease sequence number for Host->Client notifications (omitted on Client->Host) */
  seq?: number;
  leaseId: string;
  leaseGeneration: number;
  method: string;
  params?: unknown;
}

export interface CodexRpcServerRequestMessage {
  type: "codex.rpc.server_request";
  seq: number;
  serverRequestId: string;
  leaseId: string;
  leaseGeneration: number;
  method: string;
  params?: unknown;
}

export interface CodexRpcServerResponseMessage {
  type: "codex.rpc.server_response";
  serverRequestId: string;
  leaseId: string;
  leaseGeneration: number;
  ok: boolean;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface CodexRpcServerResponseAckMessage {
  type: "codex.rpc.server_response_ack";
  serverRequestId: string;
  leaseId: string;
  leaseGeneration: number;
}

export interface CodexRpcTerminatedMessage {
  type: "codex.rpc.terminated";
  seq: number;
  leaseId: string;
  leaseGeneration: number;
  code: number | null;
  reason: string;
}

// ---------- Constrained Claude Code NDJSON Stdio Tunnel (Native T3 RemoteClaude) ----------

export interface ClaudeProxyOpenRequest {
  type: "claude.proxy.open";
  requestId: string;
  threadId: string;
  workspaceId: string;
  accountId?: string;
  runtimeMode: RuntimeMode;
  filesystemScope?: FilesystemScope;
  roots: ReadonlyArray<WorkspaceRootDescriptor>;
  projectInstructions?: string;
  purpose?: SessionPurpose;
  allowWorkspaceTools?: boolean;
  requestedArgs?: ReadonlyArray<string>;
  /** Strictly validated Claude Code auto-compact window (100,000..1,000,000 tokens, accepts e.g. "200k"/"1M") forwarded as CLAUDE_CODE_AUTO_COMPACT_WINDOW */
  autoCompactWindow?: string;
  /** Optional allowlisted prompt cache TTL ("5m" | "1h") forwarded as CLAUDE_CODE_PROMPT_CACHE_TTL (P2-18) */
  promptCacheTtl?: "5m" | "1h";
  /** Optional allowlisted MCP startup wait mode ("0" | "1") forwarded as MCP_CONNECTION_NONBLOCKING (P2-18) */
  mcpConnectionNonblocking?: "0" | "1";
  /** Local loopback T3 MCP route IDs (e.g. ["t3-code"]) registered on the client to bridge over WS */
  t3McpBridgeRoutes?: ReadonlyArray<string>;
  t3McpTimeouts?: Readonly<Record<string, number>>;
  /** Engine-scoped personal skills synced from this client machine */
  localSkills?: ReadonlyArray<LocalSkillPayload>;
  /** Engine-scoped local hook descriptors (opaque IDs only — commands stay strictly on the client!) */
  localHooks?: ReadonlyArray<LocalHookDescriptor>;
}

export interface ClaudeProxyOpenAck {
  type: "claude.proxy.open.ack";
  requestId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  hostPlatform: PlatformKind;
  accountId?: string;
  accountEmail?: string;
  claudeVersion?: string;
  /** Effective auto-compact window actually applied to the remote Claude CLI env, if any (P1-07) */
  effectiveAutoCompactWindow?: string;
}

export interface ClaudeProxyCloseRequest {
  type: "claude.proxy.close";
  requestId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  reason?: string;
}

export interface ClaudeStdioInMessage {
  type: "claude.stdio.in";
  leaseId: string;
  leaseGeneration: number;
  line?: string;
  eof?: boolean;
}

export interface ClaudeStdioOutMessage {
  type: "claude.stdio.out";
  seq: number;
  leaseId: string;
  leaseGeneration: number;
  stream: "stdout" | "stderr";
  line: string;
}

export type TurnEndReason =
  | "completed"
  | "user_interrupt"
  | "superseded"
  | "provider_error"
  | "process_exit"
  | "disconnect_timeout"
  | "host_shutdown"
  | "unreconciled"
  | "unknown";
export type TimingQuality = "observed" | "partial" | "unavailable" | "legacy";
export type AgentScope = "main" | "subagent";

export interface ModelStep {
  agent: AgentScope;
  model: string;
  outputTokens: number;
  durationMs: number;
}

export interface TurnUsageMetadata {
  endReason?: TurnEndReason;
  timingQuality?: TimingQuality;
  unfinishedRpcCount?: number;
  stepSamples?: ModelStep[];
  usageScope?: "tree_delta" | "observed" | "history_unconfirmed" | "local";
  mainUsage?: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    cacheWrite1hTokens: number;
    totalTokens: number;
  };
}

export interface ClaudeFailureDiagnostics {
  stage: "process_creation" | "spawn_confirmation" | "protocol_init" | "first_response" | "runtime";
  startup_failure_reason?: string;
  terminal_reason?: string;
  errors?: string[];
  api_error_status?: number;
  stderrTail?: string;
}

export interface ClaudeProxyTerminatedMessage {
  diagnostics?: ClaudeFailureDiagnostics;
  type: "claude.proxy.terminated";
  seq: number;
  leaseId: string;
  leaseGeneration: number;
  code: number | null;
  reason: string;
}

// ---------- Constrained Antigravity (agy acp) NDJSON Stdio Tunnel (Native T3 RemoteAntigravity) ----------

export interface AgyProxyOpenRequest {
  type: "agy.proxy.open";
  requestId: string;
  threadId: string;
  workspaceId: string;
  accountId?: string;
  runtimeMode: RuntimeMode;
  filesystemScope?: FilesystemScope;
  roots: ReadonlyArray<WorkspaceRootDescriptor>;
  projectInstructions?: string;
  /** Session purpose controls tool registration and native history persistence (defaults to "chat") */
  purpose?: SessionPurpose;
  allowWorkspaceTools?: boolean;
  /** Optional explicit safe mode: "acp" (default sandboxed session) or "login" (headless `agy acp --login` saving OAuth token to Host's isolated agyAuthDir) */
  mode?: "acp" | "login";
  /** Client-registered MCP reverse-tunnel route IDs (e.g. ["t3-code", "local-postgres"]) */
  t3McpBridgeRoutes?: ReadonlyArray<string>;
  t3McpTimeouts?: Readonly<Record<string, number>>;
  /** Engine-scoped personal skills synced from this client machine */
  localSkills?: ReadonlyArray<LocalSkillPayload>;
  /** Engine-scoped local hook descriptors (opaque IDs only — commands stay strictly on the client!) */
  localHooks?: ReadonlyArray<LocalHookDescriptor>;
}

export interface AgyProxyOpenAck {
  type: "agy.proxy.open.ack";
  requestId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  hostPlatform: PlatformKind;
  accountId?: string;
  agyVersion?: string;
}

export interface AgyProxyCloseRequest {
  type: "agy.proxy.close";
  requestId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  reason?: string;
}

export interface AgyStdioInMessage {
  type: "agy.stdio.in";
  leaseId: string;
  leaseGeneration: number;
  line?: string;
  eof?: boolean;
}

export interface AgyStdioOutMessage {
  type: "agy.stdio.out";
  seq: number;
  leaseId: string;
  leaseGeneration: number;
  stream: "stdout" | "stderr";
  line: string;
}

export interface AgyProxyTerminatedMessage {
  type: "agy.proxy.terminated";
  seq: number;
  leaseId: string;
  leaseGeneration: number;
  code: number | null;
  reason: string;
}

// ---------- Reverse Workspace RPC (Host S -> Client A -> Host S) ----------

export type WorkspaceToolName =
  | "workspace_info"
  | "workspace_list_dir"
  | "workspace_stat"
  | "workspace_mkdir"
  | "workspace_move"
  | "workspace_delete"
  | "workspace_read_file"
  | "workspace_write_file"
  | "workspace_edit_file"
  | "workspace_view_image"
  | "workspace_save_media"
  | "workspace_glob"
  | "workspace_grep"
  | "workspace_exec"
  | "workspace_task_control";

export interface WorkspaceRpcRequest extends ApprovalPolicy {
  type: "ws.rpc.req";
  rpcId: string;
  /** Deterministic idempotency key for side-effecting ops */
  opId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  workspaceId: string;
  subagentThreadId?: string;
  tool: WorkspaceToolName;
  args: Record<string, unknown>;
  /** When true (read-only background rehydration), client MUST reject silently instead of prompting for approval */
  silentIfApprovalRequired?: boolean;
}

export interface WorkspaceRpcResponse {
  type: "ws.rpc.res";
  rpcId: string;
  opId: string;
  ok: boolean;
  result?: unknown;
  /** Optional native image payload for workspace_view_image */
  imageContent?: {
    mimeType: string;
    base64Data: string;
  };
  errorCode?:
    | ApprovalError
    | "MEDIA_CHECKSUM_MISMATCH"
    | "MEDIA_SOURCE_INVALID"
    | "PATH_DENIED"
    | "PATH_INVALID"
    | "NOT_FOUND"
    | "VERSION_CONFLICT"
    | "MATCH_NOT_FOUND"
    | "AMBIGUOUS_MATCH"
    | "BINARY_FILE"
    | "ENCODING_ERROR"
    | "FILE_TOO_LARGE"
    | "SHELL_UNAVAILABLE"
    | "PERMISSION_DENIED"
    | "IDEMPOTENCY_MISMATCH"
    | "LEASE_STALE"
    | "EXEC_TIMEOUT"
    | "EXEC_CANCELLED"
    | "CAPACITY_EXCEEDED"
    | "CLIENT_DISCONNECTED"
    | "INTERNAL_ERROR";
  errorMessage?: string;
  conflict?: {
    currentVersion: string;
    currentEol: EolStyle;
    diffPreview?: string;
  };
  durationMs?: number;
  replayed?: boolean;
  /** P1-04: True when a side-effecting file RPC timed out, was cancelled, or disconnected after dispatch to client without a confirmed commit ACK */
  outcomeUnconfirmed?: boolean;
}

// ---------- Reverse T3-Code Loopback MCP HTTP Tunnel (Host S -> Client A -> Host S) ----------

export interface T3McpHttpRequestMessage {
  type: "t3mcp.http.req";
  reqId: string;
  leaseId: string;
  leaseGeneration: number;
  /** Logical route registered by Client (strictly allowlisted e.g. "t3-code", "t3-code-direct") */
  routeId: string;
  method: "GET" | "POST" | "DELETE";
  pathSuffix?: string;
  headers: Record<string, string>;
  bodyBase64?: string;
  /** Outstanding decoded response bytes allowed until the HTTP consumer drains. */
  responseWindowBytes?: number;
  /** Execution budget at dispatch. The host owns expiry across network delay. */
  timeoutMs?: number;
}

export interface T3McpHttpInteractionMessage {
  type: "t3mcp.http.interaction";
  reqId: string;
  leaseId: string;
  leaseGeneration: number;
  waiting: boolean;
}

export interface T3McpHttpCreditMessage {
  type: "t3mcp.http.credit";
  reqId: string;
  leaseId: string;
  leaseGeneration: number;
  /** Cumulative boundary, so duplicate or reordered credits never expand the window. */
  consumedBytes: number;
}

export interface T3McpHttpResponseMessage {
  type: "t3mcp.http.res";
  reqId: string;
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  bodyBase64?: string;
  error?: string;
}

/** Streaming HTTP response head (enables true real-time SSE over WS without buffering!) */
export interface T3McpHttpHeadMessage {
  type: "t3mcp.http.head";
  reqId: string;
  ok: boolean;
  status: number;
  headers: Record<string, string>;
}

/** Streaming HTTP response body chunk */
export interface T3McpHttpChunkMessage {
  type: "t3mcp.http.chunk";
  reqId: string;
  chunkBase64: string;
}

/** Streaming HTTP response termination */
export interface T3McpHttpEndMessage {
  type: "t3mcp.http.end";
  reqId: string;
  ok?: boolean;
  error?: string;
}

export const LOCAL_MCP_ROUTE_RE = /^local-[a-z0-9][a-z0-9_-]{0,31}$/;
export const MAX_LOCAL_MCP_ROUTES_PER_LEASE = 12;

export function isAllowedMcpBridgeRouteId(routeId: string): boolean {
  return routeId === "t3-code" || routeId === "t3-code-direct" || LOCAL_MCP_ROUTE_RE.test(routeId);
}

export function isLocalCustomMcpRouteId(routeId: string): boolean {
  return LOCAL_MCP_ROUTE_RE.test(routeId);
}

export interface SharedSkillMeta {
  id: string;
  slug: string;
  name: string;
  description: string;
  engines: AgentEngineKind[];
  updatedAt: string;
}

export interface SharedMcpMeta {
  id: string;
  slug: string;
  name: string;
  url: string;
  engines: AgentEngineKind[];
  updatedAt: string;
}

export interface LocalHttpMcpTargetSpec {
  timeout?: number;
  transport?: "http";
  url: string;
  headers?: Record<string, string>;
}

export interface LocalStdioMcpTargetSpec {
  timeout?: number;
  transport: "stdio";
  command: string;
  args?: ReadonlyArray<string>;
  env?: Record<string, string>;
  cwd?: string;
}

export type LocalMcpTargetSpec = LocalHttpMcpTargetSpec | LocalStdioMcpTargetSpec;

/** Host -> Client cancellation signal when upstream MCP HTTP client disconnects or times out */
export interface T3McpHttpAbortMessage {
  type: "t3mcp.http.abort";
  reqId: string;
  leaseId?: string;
  leaseGeneration?: number;
  reason?: string;
}

// ---------- Heartbeat & Telemetry ----------

export interface PingMessage {
  type: "ping";
  ts: number;
}

export interface PongMessage {
  type: "pong";
  ts: number;
}

export interface TrafficStatsSnapshot {
  txRawBytes: number;
  txWireBytes: number;
  rxRawBytes: number;
  rxWireBytes: number;
  txFrames: number;
  rxFrames: number;
  compressedFrames: number;
  rpcCalls: number;
  rpcBytesOut: number;
  rpcBytesIn: number;
}

export type WireMessage =
  | HelloRequest
  | HelloAck
  | HelloError
  | ThreadOpenRequest
  | ThreadOpenAck
  | TurnStartRequest
  | TurnSteerRequest
  | TurnInterruptRequest
  | ThreadCloseRequest
  | ApprovalDecisionMessage
  | ControlAck
  | HostEventMessage
  | EventAckMessage
  | LeaseExpiredMessage
  | WorkspaceRpcRequest
  | WorkspaceRpcResponse
  | WorkspaceRpcCancelMessage
  | WorkspaceApprovalState
  | WorkspaceMediaTransferMessage
  | WorkspaceMediaAckMessage
  | WorkspaceHookExecMessage
  | WorkspaceHookResMessage
  | WorkspaceHookCancelMessage
  | T3McpHttpRequestMessage
  | T3McpHttpInteractionMessage
  | T3McpHttpCreditMessage
  | T3McpHttpResponseMessage
  | T3McpHttpHeadMessage
  | T3McpHttpChunkMessage
  | T3McpHttpEndMessage
  | T3McpHttpAbortMessage
  | CodexProxyOpenRequest
  | CodexProxyOpenAck
  | CodexProxyCloseRequest
  | CodexRpcRequestMessage
  | CodexRpcResponseMessage
  | CodexRpcNotifyMessage
  | CodexRpcServerRequestMessage
  | CodexRpcServerResponseMessage
  | CodexRpcServerResponseAckMessage
  | CodexRpcTerminatedMessage
  | ClaudeProxyOpenRequest
  | ClaudeProxyOpenAck
  | ClaudeProxyCloseRequest
  | ClaudeStdioInMessage
  | ClaudeStdioOutMessage
  | ClaudeProxyTerminatedMessage
  | AgyProxyOpenRequest
  | AgyProxyOpenAck
  | AgyProxyCloseRequest
  | AgyStdioInMessage
  | AgyStdioOutMessage
  | AgyProxyTerminatedMessage
  | PingMessage
  | PongMessage;
