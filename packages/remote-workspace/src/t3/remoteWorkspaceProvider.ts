import { optionalFields } from "../optionalFields.ts";
import * as path from "node:path";
import {
  RemoteWorkspaceClient,
  type RemoteThreadSession,
  type RemoteClientOptions,
} from "../client/remoteClient.ts";
import type {
  AgentEngineKind,
  HostEventMessage,
  RuntimeMode,
  TrafficStatsSnapshot,
} from "../protocol/types.ts";
import type { ClientApprovalCallback } from "../workspace/bridge.ts";

export interface T3RemoteWorkspaceSettings extends Pick<
  RemoteClientOptions,
  "pendingLeaseControls"
> {
  readonly instanceId: string;
  readonly serverUrl: string;
  readonly deviceId: string;
  readonly deviceName?: string;
  /** Stored in T3's ServerSecretStore; resolved at runtime only */
  readonly pairingToken: string;
  readonly engine: AgentEngineKind;
  readonly defaultModel?: string;
  readonly defaultReasoningEffort?: string;
  readonly allowExtraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>;
  readonly onApprovalRequired?: ClientApprovalCallback;
}

export type T3MappedProviderEvent =
  | {
      type: "provider_turn.updated";
      instanceId: string;
      threadId: string;
      turnId: string;
      status: "running" | "completed" | "interrupted" | "failed";
      errorMessage?: string;
    }
  | {
      /** Required by T3 RunExecutionService.finalizeRootRun() to settle turns & capture checkpoints! */
      type: "turn.terminal";
      instanceId: string;
      threadId: string;
      providerThreadId: string;
      turnId: string;
      status: "completed" | "interrupted" | "failed";
      errorMessage?: string;
      threadDisposition: "keep" | "close";
    }
  | {
      type: "message.updated";
      instanceId: string;
      threadId: string;
      turnId: string;
      itemId: string;
      role: "assistant";
      text: string;
      phase?: "commentary" | "final_answer" | "reasoning";
      final: boolean;
      subagentThreadId?: string;
    }
  | {
      type: "turn_item.updated";
      instanceId: string;
      threadId: string;
      turnId: string;
      itemId: string;
      toolName: string;
      status: "running" | "completed" | "failed" | "declined";
      arguments?: Record<string, unknown>;
      output?: string;
      clientPath?: string;
      subagentThreadId?: string;
    }
  | {
      type: "subagent.updated";
      instanceId: string;
      threadId: string;
      turnId: string;
      subagentThreadId: string;
      agentPath?: string;
      status: "started" | "running" | "completed" | "failed" | "cancelled";
    }
  | {
      type: "runtime_request.updated";
      instanceId: string;
      threadId: string;
      turnId: string;
      requestId: string;
      toolName: string;
      arguments: Record<string, unknown>;
      clientPath?: string;
      reason?: string;
      subagentThreadId?: string;
    };

/**
 * Translates RemoteWorkspace HostEventMessage into T3 OrchestrationV2-aligned events,
 * emitting BOTH `provider_turn.updated` AND `turn.terminal` for root turns (fixes P1-19!),
 * while ensuring child subagent completions NEVER close the parent run.
 */
export function mapHostEventToT3(
  instanceId: string,
  providerThreadId: string,
  msg: HostEventMessage & { clientDisplayPath?: string },
): T3MappedProviderEvent[] {
  const ev = msg.event;
  switch (ev.kind) {
    case "turn.started":
      if (ev.subagentThreadId) return [];
      return [
        {
          type: "provider_turn.updated",
          instanceId,
          threadId: msg.threadId,
          turnId: ev.turnId,
          status: "running",
        },
      ];
    case "message.delta":
      return [
        {
          type: "message.updated",
          instanceId,
          threadId: msg.threadId,
          turnId: ev.turnId,
          itemId: ev.itemId,
          role: "assistant",
          text: ev.delta,
          final: false,
          ...optionalFields({ phase: ev.phase, subagentThreadId: ev.subagentThreadId }),
        },
      ];
    case "message.completed":
      return [
        {
          type: "message.updated",
          instanceId,
          threadId: msg.threadId,
          turnId: ev.turnId,
          itemId: ev.itemId,
          role: "assistant",
          text: ev.text,
          final: true,
          ...optionalFields({ phase: ev.phase, subagentThreadId: ev.subagentThreadId }),
        },
      ];
    case "tool.started":
      return [
        {
          type: "turn_item.updated",
          instanceId,
          threadId: msg.threadId,
          turnId: ev.turnId,
          itemId: ev.itemId,
          toolName: ev.toolName,
          status: "running",
          arguments: ev.arguments,
          ...optionalFields({
            clientPath: msg.clientDisplayPath ?? ev.workspacePath,
            subagentThreadId: ev.subagentThreadId,
          }),
        },
      ];
    case "tool.completed":
      return [
        {
          type: "turn_item.updated",
          instanceId,
          threadId: msg.threadId,
          turnId: ev.turnId,
          itemId: ev.itemId,
          toolName: ev.toolName,
          status: ev.status,
          ...optionalFields({
            output: ev.output,
            clientPath: msg.clientDisplayPath ?? ev.workspacePath,
            subagentThreadId: ev.subagentThreadId,
          }),
        },
      ];
    case "subagent.updated":
      return [
        {
          type: "subagent.updated",
          instanceId,
          threadId: msg.threadId,
          turnId: ev.turnId,
          subagentThreadId: ev.subagentThreadId,
          ...optionalFields({ agentPath: ev.agentPath }),
          status: ev.status,
        },
      ];
    case "approval.requested":
      return [
        {
          type: "runtime_request.updated",
          instanceId,
          threadId: msg.threadId,
          turnId: ev.turnId,
          requestId: ev.approvalId,
          toolName: ev.toolName,
          arguments: ev.arguments,
          ...optionalFields({
            clientPath: msg.clientDisplayPath ?? ev.workspacePath,
            reason: ev.reason,
            subagentThreadId: ev.subagentThreadId,
          }),
        },
      ];
    case "turn.completed":
      if (ev.subagentThreadId) return [];
      return [
        {
          type: "provider_turn.updated",
          instanceId,
          threadId: msg.threadId,
          turnId: ev.turnId,
          status: ev.status,
          ...optionalFields({ errorMessage: ev.errorMessage }),
        },
        {
          type: "turn.terminal",
          instanceId,
          threadId: msg.threadId,
          providerThreadId,
          turnId: ev.turnId,
          status: ev.status,
          ...optionalFields({ errorMessage: ev.errorMessage }),
          threadDisposition: "keep",
        },
      ];
    default:
      return [];
  }
}

/**
 * T3 Code ProviderAdapter bridge.
 * Enforces strict reuse key checking (cwd + runtimeMode + extraRoots) so lowering permissions
 * or switching workspace directories NEVER silently reuses an older full-access lease (fixes P1-20!).
 */
export class T3RemoteWorkspaceAdapter {
  private readonly settings: T3RemoteWorkspaceSettings;
  private readonly client: RemoteWorkspaceClient;
  private readonly threads = new Map<string, RemoteThreadSession>();
  private readonly listeners = new Set<(ev: T3MappedProviderEvent) => void>();

  constructor(settings: T3RemoteWorkspaceSettings) {
    this.settings = settings;
    this.client = new RemoteWorkspaceClient({
      serverUrl: settings.serverUrl,
      deviceId: settings.deviceId,
      ...optionalFields({
        deviceName: settings.deviceName,
        pendingLeaseControls: settings.pendingLeaseControls,
      }),
      token: settings.pairingToken,
      ...optionalFields({ onApprovalRequired: settings.onApprovalRequired }),
      autoReconnect: true,
    });
    this.client.on("event", (msg: HostEventMessage & { clientDisplayPath?: string }) => {
      const session = this.threads.get(msg.threadId);
      const mapped = mapHostEventToT3(
        this.settings.instanceId,
        session?.providerThreadId ?? "",
        msg,
      );
      for (const ev of mapped) {
        for (const listener of this.listeners) listener(ev);
      }
    });
    this.client.on("lease.expired", ({ threadId }: { threadId: string }) => {
      this.threads.delete(threadId);
    });
  }

  getCapabilities() {
    return {
      driver: `remote-${this.settings.engine}`,
      instanceId: this.settings.instanceId,
      supportsSteer: this.settings.engine === "codex",
      supportsNativeSubagents: true,
      supportsRollback: false,
      supportsFork: false,
      executionLocation: "client-workspace" as const,
    };
  }

  onEvent(listener: (ev: T3MappedProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async ensureConnected(): Promise<void> {
    await this.client.connect();
  }

  async ensureThread(input: {
    threadId: string;
    cwd: string;
    runtimeMode: RuntimeMode;
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>;
    model?: string;
    reasoningEffort?: string;
    projectInstructions?: string;
  }): Promise<RemoteThreadSession> {
    await this.ensureConnected();
    const resolvedCwd = path.resolve(input.cwd);
    const mergedRoots = input.extraRoots ?? this.settings.allowExtraRoots;
    const rootsKey = JSON.stringify(
      (mergedRoots ?? []).map((r) => [r.id, path.resolve(r.dir), Boolean(r.readOnly)]).sort(),
    );

    const existing = this.threads.get(input.threadId);
    if (
      existing &&
      existing.status === "active" &&
      existing.primaryDir === resolvedCwd &&
      existing.runtimeMode === input.runtimeMode &&
      existing.extraRootsKey === rootsKey
    ) {
      return existing;
    }

    // Re-bind immediately when cwd, runtimeMode, or extraRoots changed or lease expired!
    if (existing) {
      await this.closeThread(input.threadId);
    }

    const session = await this.client.openThread({
      threadId: input.threadId,
      primaryDir: resolvedCwd,
      ...optionalFields({ extraRoots: mergedRoots }),
      engine: this.settings.engine,
      runtimeMode: input.runtimeMode,
      ...optionalFields({
        model: input.model ?? this.settings.defaultModel,
        reasoningEffort: input.reasoningEffort ?? this.settings.defaultReasoningEffort,
        projectInstructions: input.projectInstructions,
      }),
    });
    this.threads.set(input.threadId, session);
    return session;
  }

  async startTurn(input: {
    threadId: string;
    turnId?: string;
    text: string;
    model?: string;
    reasoningEffort?: string;
  }): Promise<string> {
    return this.client.sendTurn(input.threadId, input.text, {
      ...optionalFields({
        turnId: input.turnId,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
      }),
    });
  }

  async steerTurn(input: { threadId: string; turnId: string; text: string }): Promise<void> {
    return this.client.steerTurn(input.threadId, input.turnId, input.text);
  }

  async interruptTurn(input: {
    threadId: string;
    turnId?: string;
    subagentThreadId?: string;
  }): Promise<{ localCancelled: number }> {
    return this.client.interruptTurn(input.threadId, {
      ...optionalFields({
        turnId: input.turnId,
        subagentThreadId: input.subagentThreadId,
      }),
    });
  }

  async closeThread(threadId: string): Promise<void> {
    this.threads.delete(threadId);
    await this.client.closeThread(threadId);
  }

  trafficStats(): TrafficStatsSnapshot {
    return this.client.trafficSnapshot();
  }

  async dispose(): Promise<void> {
    this.threads.clear();
    await this.client.disconnect();
  }
}
