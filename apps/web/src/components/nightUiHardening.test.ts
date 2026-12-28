import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type RemoteLocalMcpServerConfig,
} from "@t3tools/contracts";
import { usageLimitsClock } from "@t3tools/client-runtime/clock";
import {
  deriveConversationUsage,
  tokenGenerationRate,
} from "@t3tools/client-runtime/state/conversation-usage";
import {
  resolveContextBounds,
  resolvePromptCacheHitPercent,
} from "@t3tools/client-runtime/state/context-window";
import {
  collapsedLimitSummary,
  resolveProviderLimitSummaries,
  usageRingSegments,
} from "@t3tools/client-runtime/state/provider-limit-summary";
import {
  createUsageLimitsRefreshPolicy,
  refreshThreadLimits,
  refreshLimitsVisit,
} from "@t3tools/client-runtime/state/usage-limits-refresh-policy";
import {
  collectProviderUsageLimits,
  exhaustedUsageWindow,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  createStopIntentStore,
  stopIntentKey,
} from "../../../../packages/client-runtime/src/state/stopIntentStore";
import { snapshotSendWorkspace } from "./chat/ChatView.logic";
import {
  applyLocalMcpChange,
  createLocalMcpQueue,
  readUnifiedRemoteHostSummary,
  resolveHostDrivers,
  planRemoteHostApplyTargets,
  hasBackupAccess,
} from "./settings/RemoteWorkspaceHostSection.logic";
import {
  enqueueProviderInstancePatchDetailed,
  reconcileProviderInstanceServerSnapshot,
  getOptimisticProviderInstance,
  clearProviderInstanceSaveLane,
} from "./settings/providerInstanceSaveQueue";

const environmentId = EnvironmentId.make("test");
const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const now = Date.parse("2026-10-01T12:00:00Z");
const iso = (ms: number) => new Date(now + ms).toISOString();
const windows = [
  { id: "3p-week", kind: "weekly", label: "Third party", usedPercent: 100, resetsAt: iso(120_000) },
  { id: "gemini-week", kind: "weekly", label: "Gemini", usedPercent: 20, resetsAt: iso(60_000) },
] as const;
const provider = {
  driver,
  instanceId,
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: [{ slug: "gemini-pro", aliases: ["antigravity-default"] }],
  usageLimits: { checkedAt: iso(0), windows },
} as unknown as ServerProvider;
const instance = {
  driver,
  enabled: true,
  usageAccess: "allowed" as const,
  config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: "wss://example.test/ws" },
};
const settings = { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [instanceId]: instance } };

describe("model usage", () => {
  it.each(["gemini-pro", "antigravity-default", "claude-opus", "gpt-5"])(
    "selects the same allowance for %s",
    (model) => {
      const gemini = model === "gemini-pro" || model === "antigravity-default";
      const remaining = gemini ? 80 : 0;
      const entries = resolveProviderLimitSummaries({
        environmentId,
        providers: [provider],
        sources: [],
        settings,
        activeInstance: instanceId,
        model,
        now,
      });
      expect(usageRingSegments(entries)).toEqual([{ driver, remaining }]);
      const rows = windows.map((window) => ({
        reading: { window, left: 100 - window.usedPercent },
      }));
      const folded = collapsedLimitSummary(rows, provider, model);
      expect(folded.summary).toHaveLength(1);
      expect(folded.weekly?.reading.left).toBe(remaining);
      expect(folded.weekly?.reading.window).toMatchObject({
        resetsAt: iso(gemini ? 60_000 : 120_000),
      });
      expect(entries[0]?.limits?.windows).toHaveLength(2);
      expect(Boolean(exhaustedUsageWindow(provider, now, model))).toBe(!gemini);
    },
  );

  it("keeps unknown families visible and scopes both Claude window formats", () => {
    expect(windows.filter((window) => windowLimitsModel(window, "unknown", provider))).toHaveLength(
      2,
    );
    const advertised = {
      ...provider,
      models: [{ ...provider.models[0]!, aliases: [], isDefault: true }],
    };
    expect(windowLimitsModel(windows[0], "antigravity-default", advertised)).toBe(false);
    for (const id of ["seven_day_opus", "model_opus"]) {
      expect(windowLimitsModel({ id }, "claude-sonnet")).toBe(false);
      expect(windowLimitsModel({ id }, "claude-opus")).toBe(true);
    }
  });

  it("drops expired windows while the usage panel stays open", () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const read = () =>
      collectProviderUsageLimits(instanceId, [provider], [], usageLimitsClock.getSnapshot())
        ?.accounts[0]?.limits.windows;
    const unsubscribe = usageLimitsClock.subscribe(() => {});
    try {
      expect(read()).toHaveLength(2);
      vi.advanceTimersByTime(60_000);
      expect(read()?.map((window) => window.id)).toEqual(["3p-week"]);
      vi.advanceTimersByTime(60_000);
      expect(read()).toHaveLength(0);
    } finally {
      unsubscribe();
      vi.useRealTimers();
      usageLimitsClock.refresh();
    }
  });

  it("rechecks remote sign-in on a manual request and respects access denial", async () => {
    const unavailable = { reason: "unsupported", remoteSignInRequired: true } as const;
    const remote = {
      ...provider,
      auth: { status: "unauthenticated" as const },
      usageLimits: { windows: [], checkedAt: iso(0), unavailable },
    };
    const environment = { environmentId, connected: true, providers: [remote], settings };
    const policy = createUsageLimitsRefreshPolicy(() => now);
    const calls: Array<string | undefined> = [];
    const dispatch = async ({ input }: { input: { instanceId?: string } }) => {
      calls.push(input.instanceId);
      return { _tag: "Success", value: undefined } as const;
    };
    await refreshLimitsVisit(policy, dispatch, environment, true);
    expect(calls).not.toContain(instanceId);
    await refreshThreadLimits(policy, dispatch, environment);
    expect(calls.filter(Boolean)).toEqual([instanceId]);
    await refreshThreadLimits(policy, dispatch, {
      ...environment,
      settings: {
        ...settings,
        providerInstances: { [instanceId]: { ...instance, usageAccess: "denied" } },
      },
    });
    expect(calls.filter(Boolean)).toEqual([instanceId]);
  });

  it("starts a fresh foreground generation on resume even without blur", () => {
    const policy = createUsageLimitsRefreshPolicy(() => now);
    policy.setFocused(true);
    const initial = policy.foreground();
    policy.setFocused(true);
    expect(policy.foreground()).toBe(initial);
    policy.setFocused(true, true);
    expect(policy.foreground()).toBe(initial + 1);
  });

  it("uses the Host threshold while ignoring stale estimates after a settings clear", () => {
    const liveUsage = {
      usedTokens: 10,
      maxTokens: 1_000_000,
      autoCompactThreshold: 717_000,
      autoCompactThresholdEstimated: true as const,
      updatedAt: iso(0),
    };
    expect(resolveContextBounds({ claudeWindow: "", liveUsage }).autoCompactThreshold).toBe(
      967_000,
    );
    expect(
      resolveContextBounds({
        claudeWindow: "",
        liveUsage: { ...liveUsage, thresholdFromRemoteWindow: true },
      }).autoCompactThreshold,
    ).toBe(717_000);
    const selection = { instanceId, model: "claude-opus" };
    const projection = {
      thread: { id: "thread", activeProviderThreadId: "pt" },
      providerThreads: [{ id: "pt", providerInstanceId: instanceId }],
      runs: [{ id: "run", activeAttemptId: "attempt", modelSelection: selection }],
      attempts: [
        { id: "attempt", runId: "run", rootNodeId: "root", providerInstanceId: instanceId },
      ],
      providerTurns: [
        {
          id: "turn",
          ordinal: 1,
          providerThreadId: "pt",
          runAttemptId: "attempt",
          nodeId: "root",
          tokenUsage: { ...liveUsage, thresholdFromRemoteWindow: true as const },
        },
      ],
      nodes: [],
    };
    const result = deriveConversationUsage({
      projection,
      entries: [],
      environmentId,
      isWorking: false,
      activeRunId: null,
      workStartedAt: null,
      settings: {
        providerInstances: {
          [instanceId]: {
            driver: "claudeAgent",
            config: { ...instance.config, autoCompactWindow: "" },
          },
        },
      },
    } as unknown as Parameters<typeof deriveConversationUsage>[0]);
    expect(result.snapshot?.autoCompactThreshold).toBe(717_000);
  });

  it("restores a fresh ACP context, cache and throughput after a model change", () => {
    const at = (ms: number) => DateTime.makeUnsafe(now + ms);
    const sample = (updated: number) => {
      const projection = {
        thread: { id: "thread", activeProviderThreadId: "pt" },
        providerThreads: [
          {
            id: "pt",
            providerInstanceId: instanceId,
            updatedAt: at(updated),
            contextUsage: {
              usedTokens: 24_000,
              maxTokens: 128_000,
              sampledAt: new Date(now + updated).toISOString(),
              sampledTurnId: 2,
              sampledModel: "gemini-2",
            },
          },
        ],
        runs: [1, 2].map((id) => ({
          id,
          activeAttemptId: id,
          modelSelection: { instanceId, model: "gemini-" + id },
        })),
        attempts: [1, 2].map((id) => ({
          id,
          runId: id,
          rootNodeId: "root",
          providerInstanceId: instanceId,
        })),
        providerTurns: [1, 2].map((id) => ({
          id,
          ordinal: id,
          providerThreadId: "pt",
          runAttemptId: id,
          nodeId: "root",
          status: "completed",
          startedAt: at((id - 1) * 10_000),
          completedAt: at(id * 10_000),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 1000,
            cachedInputTokens: 800,
            outputTokens: 200,
            hasSubagents: true,
          },
        })),
        nodes: [],
      };
      const entries = ["assistant_message", "subagent"].map((type) => ({
        item: {
          type,
          runId: 2,
          providerTurnId: 2,
          startedAt: at(10_000),
          completedAt: at(type === "subagent" ? 19_800 : 20_000),
        },
      }));
      return deriveConversationUsage({
        projection,
        entries,
        settings,
        environmentId,
        isWorking: false,
        activeRunId: null,
        workStartedAt: null,
      } as unknown as Parameters<typeof deriveConversationUsage>[0]);
    };
    expect(sample(9_000).snapshot).toBeNull();
    const { snapshot, telemetry } = sample(20_000);
    expect(snapshot?.usedTokens).toBe(24_000);
    expect(resolvePromptCacheHitPercent(snapshot?.inputTokens, snapshot?.cachedInputTokens)).toBe(
      80,
    );
    expect(
      tokenGenerationRate(telemetry!.latestTurnOutputTokens, telemetry!.latestTurnDurationMs),
    ).toBe(20);
  });
});

describe("draft and settings ownership", () => {
  it("captures the project and explicit null worktree before uploading", () => {
    const thread = { projectId: ProjectId.make("one"), worktreePath: null as string | null };
    const expected = snapshotSendWorkspace(thread);
    Object.assign(thread, { projectId: "two", worktreePath: "/two" });
    expect(expected).toEqual({ expectedProjectId: "one", expectedWorktreePath: null });
  });

  it("retains a pending stop across switches without blocking other runs or environments", () => {
    vi.useFakeTimers();
    try {
      const store = createStopIntentStore();
      const key = stopIntentKey("a", "thread", "run");
      expect(store.request(key, true)).toBe(true);
      expect(store.read(stopIntentKey("b", "thread", "run"))).toBeNull();
      expect(store.read(stopIntentKey("a", "thread", "other"))).toBeNull();
      expect(store.read(key)?.clicked).toBe(true);
      expect(store.request(key, false)).toBe(false);
      vi.advanceTimersByTime(10_000);
      expect(store.request(key, false)).toBe(true);
      store.settle(key);
      expect(store.read(key)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps another window's Agy selection and never disconnects untouched engines", () => {
    const instances = { [instanceId]: instance };
    const summary = readUnifiedRemoteHostSummary(instances);
    const selectedDrivers = resolveHostDrivers(summary, { codex: false });
    expect(selectedDrivers.antigravity).toBe(true);
    expect(
      planRemoteHostApplyTargets({
        serverInstances: instances,
        effectiveInstances: instances,
        serverSummary: summary,
        effectiveSummary: summary,
        selectedDrivers: { ...selectedDrivers, antigravity: false },
        explicitlyUncheckedDrivers: new Set(["codex"]),
        normalizedWsUrl: instance.config.remoteWorkspaceUrl,
        trimmedKey: "",
        decodedKey: null,
      }).targets,
    ).toEqual([]);
    expect(hasBackupAccess(instance)).toBe(false);
    expect(
      readUnifiedRemoteHostSummary({ [instanceId]: { driver, config: instance.config } })
        .enabledDrivers.antigravity,
    ).toBe(false);
  });

  it("does not resurrect a deleted MCP when importing or toggling", () => {
    const mcp = (id: string) => ({ id, slug: id, enabled: true }) as RemoteLocalMcpServerConfig;
    const latest = applyLocalMcpChange([mcp("a"), mcp("b")], { type: "remove", id: "a" });
    const toggled = applyLocalMcpChange(latest, { type: "toggle", id: "a", enabled: true });
    expect(applyLocalMcpChange(toggled, { type: "add", servers: [mcp("c"), mcp("B")] })).toEqual([
      mcp("b"),
      mcp("c"),
    ]);
  });

  it("waits for persistence and rebases queued MCP changes on the current list", async () => {
    const mcp = (id: string) => ({ id, slug: id, enabled: true }) as RemoteLocalMcpServerConfig;
    let current = [mcp("a"), mcp("b")];
    const save = createLocalMcpQueue();
    const gate = Promise.withResolvers<boolean>();
    const writes: string[][] = [];
    const commit = (servers: readonly RemoteLocalMcpServerConfig[]) => {
      writes.push(servers.map(({ id }) => id));
      return gate.promise;
    };
    const first = save(environmentId, { type: "remove", id: "a" }, () => current, commit);
    const next = save(environmentId, { type: "add", servers: [mcp("c")] }, () => current, commit);
    await Promise.resolve();
    expect(writes).toEqual([["b"]]);
    current = [mcp("d")];
    gate.resolve(true);
    expect(await first).toBe(-1);
    expect(await next).toBe(1);
    expect(writes).toEqual([["b"], ["d", "c"]]);
    expect(
      await save(
        environmentId,
        { type: "remove", id: "d" },
        () => current,
        async () => false,
      ),
    ).toBeNull();
  });

  it("keeps a newer server snapshot when an old ACK arrives", async () => {
    const laneKey = "night-ack";
    const pending = Promise.withResolvers<{ ok: boolean }>();
    const saved = enqueueProviderInstancePatchDetailed({
      laneKey,
      serverInstance: instance,
      patch: { topLevel: [{ key: "displayName", hasKey: true, value: "old" }], config: [] },
      execute: () => pending.promise,
    });
    const newer = { ...instance, displayName: "new" };
    reconcileProviderInstanceServerSnapshot(laneKey, newer);
    pending.resolve({ ok: true });
    expect(await saved).toBe("saved");
    expect(getOptimisticProviderInstance(laneKey, newer).displayName).toBe("new");
    clearProviderInstanceSaveLane(laneKey);
  });
});
