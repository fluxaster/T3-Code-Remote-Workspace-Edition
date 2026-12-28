import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@t3tools/shared/claudeCompaction";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  compactBeforeSendTokens,
  deriveLatestContextWindowSnapshot,
  matchingPromptCacheExpiresAt,
  resumeCompactionAvailableAtMs,
  shouldOfferResumeCompaction,
} from "./contextWindow.ts";
import { deriveConversationUsage, tokenGenerationRate } from "./conversationUsage.ts";
import { compactionAvailability } from "./compactionAvailability.ts";
import type { ThreadStructure } from "./models.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const claudeWork = ProviderInstanceId.make("claude_work");
const claudeOtherHome = ProviderInstanceId.make("claude_other_home");
const codex = ProviderInstanceId.make("codex");
const lastTurnAt = "2026-10-30T14:23:02.000Z";
const returnedAt = "2026-10-30T23:03:21.000Z";

function sendInput(
  overrides: {
    readonly usedTokens?: number;
    readonly updatedAt?: string;
    readonly promptCacheExpiresAt?: string;
    readonly promptCacheTtlMs?: number;
    readonly now?: string;
    readonly settings?: Partial<ServerSettings>;
    readonly source?: ProviderInstanceId;
    readonly selected?: ProviderInstanceId;
    readonly onlyEarlierConversationUsage?: boolean;
    readonly unstartedFork?: boolean;
    readonly slashCommands?: ReadonlyArray<string>;
    readonly dismissed?: boolean;
    readonly heldQueue?: boolean;
    readonly pendingRequest?: boolean;
    readonly onlyCompactMessages?: boolean;
    readonly promptOutsideWindow?: boolean;
    readonly text?: string;
    readonly threadIdle?: boolean;
    readonly rewound?: boolean;
  } = {},
) {
  const source = overrides.source ?? claude;
  const sourceSelection = {
    instanceId: source,
    model: source === codex ? "gpt-5.4" : "claude-opus-4-6",
  };
  const providers = [
    { instanceId: claude, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeWork, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeOtherHome, driver: "claudeAgent", groupKey: "claude:~/.claude-other" },
    { instanceId: codex, driver: "codex", groupKey: "codex:~/.codex" },
  ].map(({ instanceId, driver, groupKey }) => ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    continuation: { groupKey },
    slashCommands: (overrides.slashCommands ?? ["compact"]).map((name) => ({ name })),
  })) as unknown as ReadonlyArray<ServerProvider>;
  const providerThread = (id: string) => ({
    id: ProviderThreadId.make(id),
    driver: providers.find((provider) => provider.instanceId === source)!.driver,
    providerInstanceId: source,
    contextUsage: null,
    updatedAt: DateTime.makeUnsafe(lastTurnAt),
  });
  const visibleTurnItems =
    overrides.promptOutsideWindow === true
      ? [{ item: { type: "assistant_message", text: "Build fixed" } }]
      : [
          {
            item: {
              type: "user_message",
              runId: RunId.make("run-1"),
              text: overrides.onlyCompactMessages === true ? "/compact" : "Fix the build",
              attachments: [],
            },
          },
        ];
  const projection = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      providerInstanceId: source,
      modelSelection: sourceSelection,
      activeProviderThreadId: ProviderThreadId.make("provider-thread-current"),
    },
    providerThreads: [
      providerThread("provider-thread-earlier"),
      providerThread("provider-thread-current"),
    ],
    providerTurns: [
      {
        providerThreadId: ProviderThreadId.make(
          overrides.onlyEarlierConversationUsage === true
            ? "provider-thread-earlier"
            : "provider-thread-current",
        ),
        runAttemptId: "attempt-1",
        tokenUsage: {
          usedTokens: overrides.usedTokens ?? 650_000,
          updatedAt: overrides.updatedAt ?? lastTurnAt,
          ...(overrides.promptCacheExpiresAt === undefined
            ? {}
            : { promptCacheExpiresAt: overrides.promptCacheExpiresAt }),
          ...(overrides.promptCacheTtlMs === undefined
            ? {}
            : { promptCacheTtlMs: overrides.promptCacheTtlMs }),
        },
      },
    ],
    runs: [
      {
        id: RunId.make("run-1"),
        ordinal: 1,
        providerInstanceId: source,
        modelSelection: sourceSelection,
        status: overrides.rewound === true ? "rolled_back" : "completed",
        startedAt: "2026-10-30T14:20:00.000Z",
        contextHandoffId: null,
      },
      ...(overrides.heldQueue === true
        ? [{ id: RunId.make("queued-run"), status: "queued", queueHeld: true, startedAt: null }]
        : []),
    ],
    attempts: [{ id: "attempt-1", runId: RunId.make("run-1") }],
    runtimeRequests: [
      ...(overrides.dismissed === true
        ? [
            {
              kind: "user_input",
              status: "resolved",
              answers: {
                [formatClaudeResumeCompactionQuestion({
                  ageMinutes: 90,
                  estimatedTokens: 250_000,
                })]: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
              },
            },
          ]
        : []),
      ...(overrides.pendingRequest === true ? [{ kind: "approval", status: "pending" }] : []),
    ],
    visibleTurnItems,
  } as unknown as ThreadStructure;
  if (overrides.unstartedFork === true) {
    Object.assign(projection, {
      thread: {
        ...projection.thread,
        activeProviderThreadId: null,
        forkedFrom: { type: "run", threadId: "source-thread", runId: "source-run" },
      },
      runs: [],
      providerThreads: [],
      providerTurns: [],
      contextTransfers: [
        {
          type: "fork",
          targetThreadId: projection.thread.id,
          sourceThreadId: "source-thread",
          sourcePoint: { runId: "source-run" },
          sourceProviderInstanceId: source,
          status: "pending",
          sourceTokenUsage: { usedTokens: 650_000, updatedAt: lastTurnAt },
        },
      ],
    });
  }
  const selected = overrides.selected ?? claude;
  return {
    projection,
    visibleTurnItems: visibleTurnItems as never,
    selection: {
      instanceId: selected,
      model: selected === codex ? "gpt-5.4" : "claude-opus-4-6",
    },
    providers,
    settings: { ...DEFAULT_SERVER_SETTINGS, ...overrides.settings },
    text: overrides.text ?? "back again",
    threadIdle: overrides.threadIdle ?? true,
    now: overrides.now ?? returnedAt,
  };
}

describe("compactBeforeSendTokens", () => {
  it.each([
    { name: "a stale Claude thread over 600K", expected: true },
    { name: "within the fallback TTL", now: "2026-10-30T15:23:02.000Z", expected: false },
    { name: "under 600K", usedTokens: 293_611, expected: false },
    { name: "with idle compaction off", settings: { idleCompaction: "off" }, expected: false },
    { name: "on a Codex thread", source: codex, selected: codex, expected: false },
    {
      name: "after Claude's resume dialog was answered Don't ask again",
      dismissed: true,
      expected: false,
    },
    { name: "while the thread is working", threadIdle: false, expected: false },
    { name: "after the turn that filled it was rewound", rewound: true, expected: false },
  ] as const)("$name", ({ name: _name, expected, ...overrides }) => {
    expect(compactBeforeSendTokens(sendInput(overrides as Parameters<typeof sendInput>[0]))).toBe(
      expected ? 650_000 : null,
    );
  });

  it("honors global idleCompactionMinTokens and lets a per-provider override win", () => {
    expect(
      compactBeforeSendTokens(
        sendInput({
          usedTokens: 293_611,
          settings: {
            idleCompactionMinTokens: "250000",
          },
        }),
      ),
    ).toBe(293_611);

    expect(
      compactBeforeSendTokens(
        sendInput({
          usedTokens: 293_611,
          settings: {
            idleCompactionMinTokens: "250000",
            providerInstances: {
              [claude]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: {
                  idleCompactionMinTokens: "400000",
                },
              } as never,
            },
          },
        }),
      ),
    ).toBeNull();

    expect(
      compactBeforeSendTokens(
        sendInput({
          usedTokens: 293_611,
          settings: {
            providerInstances: {
              [claude]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: {
                  idleCompactionMinTokens: "250000",
                },
              } as never,
            },
          },
        }),
      ),
    ).toBe(293_611);
  });

  it("preserves valid bounds across partial updates and completed compaction", () => {
    const provider = {
      id: ProviderThreadId.make("active"),
      contextUsage: { usedTokens: 820_000, maxTokens: 1_000_000, autoCompactThreshold: 750_000 },
      updatedAt: DateTime.makeUnsafe(lastTurnAt),
    };
    const live = { usedTokens: 818_000, inputTokens: 40, outputTokens: 10, updatedAt: lastTurnAt };
    expect(deriveLatestContextWindowSnapshot([], live, provider)).toMatchObject({
      usedTokens: 818_000,
      maxTokens: 1_000_000,
      autoCompactThreshold: 750_000,
    });
    const item = {
      type: "compaction",
      status: "completed",
      afterTokenCount: 33_000,
      providerThreadId: provider.id,
      completedAt: DateTime.makeUnsafe(returnedAt),
    } as const;
    expect(
      deriveLatestContextWindowSnapshot(
        [{ item: item as ThreadStructure["turnItems"][number] }],
        live,
        provider,
      ),
    ).toMatchObject({
      usedTokens: 33_000,
      maxTokens: 1_000_000,
      autoCompactThreshold: 750_000,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
    });
  });

  it("applies fallbackAutoCompactThreshold on deriveLatestContextWindowSnapshot when live usage omits one", () => {
    const withFallback = deriveLatestContextWindowSnapshot(
      [],
      {
        usedTokens: 120_000,
        maxTokens: 1_000_000,
        updatedAt: "2026-10-30T12:00:00.000Z",
      },
      null,
      { fallbackAutoCompactThreshold: 300_000 },
    );
    expect(withFallback?.autoCompactThreshold).toBe(300_000);

    const explicitWins = deriveLatestContextWindowSnapshot(
      [],
      {
        usedTokens: 120_000,
        maxTokens: 1_000_000,
        autoCompactThreshold: 240_000,
        updatedAt: "2026-10-30T12:00:00.000Z",
      },
      null,
      { fallbackAutoCompactThreshold: 300_000 },
    );
    expect(explicitWins?.autoCompactThreshold).toBe(240_000);

    const ignoredAboveMax = deriveLatestContextWindowSnapshot(
      [],
      {
        usedTokens: 120_000,
        maxTokens: 258_000,
        updatedAt: "2026-10-30T12:00:00.000Z",
      },
      null,
      { fallbackAutoCompactThreshold: 300_000 },
    );
    expect(ignoredAboveMax?.autoCompactThreshold).toBeNull();
  });

  it("prefers promptCacheExpiresAt from the same turn over updatedAt + TTL (P2-04)", () => {
    // Request started at 12:00 with 5m TTL (expires 12:05), final usage reported at 12:04.
    const base = {
      updatedAt: "2026-10-30T12:04:00.000Z",
      promptCacheExpiresAt: "2026-10-30T12:05:00.000Z",
      promptCacheTtlMs: 5 * 60_000,
    };
    expect(
      resumeCompactionAvailableAtMs({
        provider: "claudeAgent",
        usedTokens: 650_000,
        ...base,
      }),
    ).toBe(Date.parse("2026-10-30T12:05:00.000Z"));

    // At 12:04: not yet expired.
    expect(compactBeforeSendTokens(sendInput({ ...base, now: "2026-10-30T12:04:00.000Z" }))).toBe(
      null,
    );
    // At 12:05: expired exactly at promptCacheExpiresAt.
    expect(compactBeforeSendTokens(sendInput({ ...base, now: "2026-10-30T12:05:00.000Z" }))).toBe(
      650_000,
    );
    // At 12:06: expired (even though updatedAt + 5m would have delayed until 12:09).
    expect(compactBeforeSendTokens(sendInput({ ...base, now: "2026-10-30T12:06:00.000Z" }))).toBe(
      650_000,
    );

    // Without promptCacheExpiresAt, falls back to updatedAt + promptCacheTtlMs (12:09).
    expect(
      shouldOfferResumeCompaction({
        provider: "claudeAgent",
        usedTokens: 650_000,
        updatedAt: base.updatedAt,
        promptCacheTtlMs: base.promptCacheTtlMs,
        now: "2026-10-30T12:06:00.000Z",
      }),
    ).toBe(false);
    expect(
      shouldOfferResumeCompaction({
        provider: "claudeAgent",
        usedTokens: 650_000,
        updatedAt: base.updatedAt,
        promptCacheTtlMs: base.promptCacheTtlMs,
        now: "2026-10-30T12:09:00.000Z",
      }),
    ).toBe(true);

    // Ignores promptCacheExpiresAt when the snapshot updatedAt belongs to a different turn/compaction.
    expect(
      matchingPromptCacheExpiresAt(
        { updatedAt: "2026-10-30T12:10:00.000Z" },
        { updatedAt: base.updatedAt, promptCacheExpiresAt: base.promptCacheExpiresAt },
      ),
    ).toBeUndefined();
    expect(
      matchingPromptCacheExpiresAt(
        { updatedAt: base.updatedAt },
        { updatedAt: base.updatedAt, promptCacheExpiresAt: base.promptCacheExpiresAt },
      ),
    ).toBe(base.promptCacheExpiresAt);
  });
});

describe("conversation usage", () => {
  function sample(input: {
    rolledBack?: boolean;
    model?: string;
    nativeId?: string;
    working?: boolean;
    activeRunId?: string;
    window?: string;
    explicitThreshold?: number;
    estimated?: boolean;
    catalog?: number;
    stale?: boolean;
    otherRoot?: boolean;
    option?: string;
    elapsedMs?: number;
    outputTokens?: number;
    turnTokenUsage?: ThreadStructure["providerTurns"][number]["turnTokenUsage"];
    nodes?: ThreadStructure["nodes"];
    scheduled?: boolean;
    restarted?: boolean;
    subagent?: boolean;
    compactsAutomatically?: boolean;
    entries?: ReadonlyArray<{ readonly item: ThreadStructure["turnItems"][number] }>;
  }) {
    const providerThreadId = ProviderThreadId.make("main");
    const selection = { instanceId: claude, model: "alpha" };
    const projection = {
      ...v2Projection,
      nodes: input.nodes ?? [],
      messages: [
        {
          id: "message",
          createdBy: "user",
          creationSource: "web",
          ...(input.scheduled ? { scheduledTaskId: "schedule" } : {}),
        },
      ],
      thread: {
        ...v2Projection.thread,
        providerInstanceId: claude,
        modelSelection: selection,
        lineage: {
          ...v2Projection.thread.lineage,
          relationshipToParent: input.subagent ? "subagent" : null,
        },
        activeProviderThreadId: providerThreadId,
      },
      providerThreads: [
        {
          id: providerThreadId,
          providerInstanceId: claude,
          nativeThreadRef: { nativeId: input.nativeId ?? "a" },
          contextUsage: {
            usedTokens: 1,
            maxTokens: 1_000_000,
            compactsAutomatically: input.compactsAutomatically,
          },
          updatedAt: DateTime.makeUnsafe(lastTurnAt),
        },
      ],
      runs: [1, 2].map((ordinal) => ({
        id: "run-" + ordinal,
        providerThreadId,
        userMessageId: "message",
        ...(input.restarted ? { restartContinuationOfRunId: "run-0" } : {}),
        modelSelection:
          ordinal === 2 && input.option
            ? { ...selection, options: [{ id: "contextWindow", value: input.option }] }
            : selection,
        activeAttemptId: "attempt-" + ordinal,
        status: input.rolledBack && ordinal === 2 ? "rolled_back" : "completed",
      })),
      attempts: [1, 2].map((ordinal) => ({
        id: "attempt-" + ordinal,
        rootNodeId: "root",
        runId: "run-" + ordinal,
        providerInstanceId: claude,
        nativeThreadId: "a",
      })),
      providerTurns: [1, 2].map((ordinal) => ({
        id: "turn-" + ordinal,
        nodeId: ordinal === 2 && input.otherRoot ? "child" : "root",
        ordinal,
        runAttemptId: "attempt-" + ordinal,
        providerThreadId,
        model: ordinal === 1 ? "alpha" : (input.model ?? "alpha"),
        status: input.working && ordinal === 2 ? "running" : "completed",
        startedAt: DateTime.makeUnsafe(Date.parse(lastTurnAt) - (input.elapsedMs ?? 1_000)),
        completedAt: input.working && ordinal === 2 ? null : DateTime.makeUnsafe(lastTurnAt),
        turnTokenUsage: input.turnTokenUsage,
        tokenUsage: {
          usedTokens: ordinal * 1000,
          outputTokens: ordinal === 1 ? 80 : (input.outputTokens ?? 900),
          maxTokens: ordinal === 1 ? 1_000_000 : undefined,
          autoCompactThreshold: input.explicitThreshold,
          autoCompactThresholdEstimated: input.estimated,
          updatedAt: ordinal === 2 && input.stale ? "2026-10-30T14:22:00.000Z" : lastTurnAt,
        },
      })),
    } as unknown as ThreadStructure;
    return deriveConversationUsage({
      environmentId: EnvironmentId.make("e"),
      projection,
      entries: input.entries ?? [],
      isWorking: !!input.working,
      ...(input.catalog
        ? {
            providers: [
              {
                instanceId: claude,
                models: [
                  {
                    slug: "beta",
                    name: "Beta",
                    isCustom: false,
                    capabilities: null,
                    contextWindowTokens: input.catalog,
                  },
                ],
              },
            ],
          }
        : {}),
      workStartedAt: null,
      activeRunId: RunId.make(input.activeRunId ?? "run-2"),
      settings: {
        providerInstances: {
          [claude]: {
            driver: "claudeAgent",
            config: { autoCompactWindow: input.window ?? "750000" },
          } as never,
        },
      },
    });
  }

  it("uses only kept root attempts and rejects stale live work", () => {
    expect(sample({ rolledBack: true }).telemetry?.latestTurnOutputTokens).toBe(80);
    expect(sample({ working: true }).telemetry?.latestTurnOutputTokens).toBe(900);
    expect(sample({ working: true, activeRunId: "run-1" }).telemetry).toBeNull();
    expect(sample({ model: "beta" }).snapshot?.maxTokens).toBeNull();
    expect(sample({ nativeId: "b" }).snapshot).toBeNull();
    expect(sample({ otherRoot: true }).telemetry?.latestTurnOutputTokens).toBe(80);
    expect(sample({ working: true, stale: true }).telemetry).toBeNull();
    expect(sample({ option: "compact" }).snapshot?.maxTokens).toBeNull();
    expect(sample({ model: "beta", catalog: 200_000, window: "150000" }).bounds).toMatchObject({
      maxTokens: 200_000,
      autoCompactThreshold: 117_000,
      thresholdSource: "configured",
    });
    expect(sample({ model: "custom", catalog: 200_000 }).bounds.maxTokens).toBeNull();
  });

  it("signals interactive work for Host quota reads only on user-initiated runs", () => {
    expect(sample({ working: true }).interactive).toBe(true);
    expect(sample({ working: false }).interactive).toBe(false);
    for (const source of [{ scheduled: true }, { restarted: true }, { subagent: true }]) {
      expect(sample({ working: true, ...source }).interactive).toBe(false);
    }
  });

  it("reserves 33K once and respects provider reports and cleared settings", () => {
    expect(sample({}).snapshot).toMatchObject({
      autoCompactThreshold: 717_000,
      thresholdSource: "configured",
    });
    expect(sample({ window: "783000" }).snapshot?.autoCompactThreshold).toBe(750_000);
    expect(sample({ explicitThreshold: 750_000 }).snapshot).toMatchObject({
      autoCompactThreshold: 750_000,
      thresholdSource: "reported",
      claudeReserveTokens: null,
    });
    expect(sample({ window: "" }).snapshot).toMatchObject({
      autoCompactThreshold: 967_000,
      thresholdSource: "model",
      claudeReserveTokens: 33_000,
    });
    expect(
      sample({ window: "", estimated: true, explicitThreshold: 717_000 }).bounds
        .autoCompactThreshold,
    ).toBe(967_000);
    expect(sample({ window: "1000000" }).snapshot?.autoCompactThreshold).toBe(967_000);
    expect(sample({ window: "", model: "custom" }).snapshot?.autoCompactThreshold).toBeNull();
    expect(sample({ window: "0" }).snapshot?.autoCompactThreshold).toBeNull();
    expect(
      sample({ window: "", compactsAutomatically: false }).snapshot?.autoCompactThreshold,
    ).toBeNull();
  });

  it("measures generation without charging a 28-minute render or overlapping tools to the model", () => {
    const elapsedMs = 1_742_000;
    const started = Date.parse(lastTurnAt) - elapsedMs;
    const at = (offset: number) => DateTime.makeUnsafe(started + offset);
    const entry = (
      type: "command_execution" | "dynamic_tool" | "assistant_message" | "reasoning",
      from: number,
      until: number | null,
      providerTurnId = "turn-2",
    ) => ({
      item: {
        type,
        runId: "run-2",
        providerTurnId,
        providerThreadId: "main",
        nodeId: "item-" + from,
        startedAt: at(from),
        completedAt: until === null ? null : at(until),
      } as unknown as ThreadStructure["turnItems"][number],
    });
    const measure = (...entries: ReturnType<typeof entry>[]) =>
      sample({ elapsedMs, outputTokens: 1_240, entries }).telemetry!;
    const tools = [
      entry("command_execution", 30_000, 1_710_000),
      entry("dynamic_tool", 90_000, 1_690_000),
      entry("dynamic_tool", 0, elapsedMs, "turn-1"),
    ];
    const fragment = entry("assistant_message", elapsedMs - 1_882, elapsedMs);
    for (const incomplete of [
      measure(),
      measure(...tools),
      measure(entry("command_execution", 30_000, 45_000)),
      measure(fragment),
      measure(entry("reasoning", 0, 920_000), fragment),
      measure(...tools, fragment),
      measure(...tools, entry("reasoning", 0, 30_000), fragment),
      measure(entry("command_execution", 30_000, null), fragment),
      measure(entry("command_execution", 30_000, 60_000), entry("dynamic_tool", 90_000, 1_690_000)),
    ]) {
      expect(incomplete.latestTurnDurationMs).toBeNull();
      expect(
        tokenGenerationRate(incomplete.latestTurnOutputTokens, incomplete.latestTurnDurationMs),
      ).toBeNull();
    }
    const generation = [
      entry("reasoning", 0, 30_000),
      entry("assistant_message", 1_710_000, elapsedMs),
    ];
    const entries = [...tools, ...generation];
    expect(sample({ elapsedMs, entries, stale: true }).telemetry?.latestTurnDurationMs).toBeNull();
    for (const usageStatus of ["complete", "partial"] as const) {
      const ledger = sample({
        elapsedMs,
        outputTokens: 100,
        entries,
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus,
          inputTokens: 400,
          outputTokens: 1_240,
          hasSubagents: false,
        },
      }).telemetry!;
      expect(tokenGenerationRate(ledger.latestTurnOutputTokens, ledger.latestTurnDurationMs)).toBe(
        usageStatus === "complete" ? 20 : null,
      );
    }
    const simple = sample({
      elapsedMs: 4_000,
      outputTokens: 160,
      entries: [entry("assistant_message", elapsedMs - 4_000, elapsedMs)],
    }).telemetry!;
    expect(tokenGenerationRate(simple.latestTurnOutputTokens, simple.latestTurnDurationMs)).toBe(
      40,
    );
    const withoutWait = measure(...entries);
    expect(withoutWait.latestTurnDurationMs).toBe(62_000);
    expect(
      tokenGenerationRate(withoutWait.latestTurnOutputTokens, withoutWait.latestTurnDurationMs),
    ).toBe(20);
    const active = measure(
      ...tools,
      entry("reasoning", 0, 20_000),
      entry("assistant_message", 10_000, 31_000),
      entry("assistant_message", 1_720_000, elapsedMs),
    );
    expect(active.latestTurnDurationMs).toBe(52_000);
    const legacy = measure(entry("command_execution", 30_000, null));
    expect(legacy.waitingForTool).toBe(true);
    expect(
      tokenGenerationRate(legacy.latestTurnOutputTokens, legacy.latestTurnDurationMs),
    ).toBeNull();
    const collapsed: ThreadStructure["nodes"][number] = {
      id: NodeId.make("item-30000"),
      kind: "tool_call",
      runId: RunId.make("run-2"),
      providerTurnId: ProviderTurnId.make("turn-2"),
      providerThreadId: ProviderThreadId.make("main"),
      threadId: v2Projection.thread.id,
      parentNodeId: null,
      rootNodeId: NodeId.make("root"),
      status: "completed",
      countsForRun: false,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: at(30_000),
      completedAt: at(1_710_000),
    };
    for (const toolsShown of [[], [entry("command_execution", 30_000, null)], tools]) {
      expect(
        sample({ elapsedMs, entries: toolsShown, nodes: [collapsed] }).telemetry
          ?.latestTurnDurationMs,
      ).toBeNull();
      expect(
        sample({ elapsedMs, entries: [...toolsShown, ...generation], nodes: [collapsed] }).telemetry
          ?.latestTurnDurationMs,
      ).toBe(62_000);
    }
    expect(measure(entry("dynamic_tool", elapsedMs, elapsedMs)).latestTurnDurationMs).toBeNull();
  });

  it("allows typed compaction to queue while protecting immediate compaction", () => {
    const ready = {
      canOperate: true,
      hasConversation: true,
      supported: true,
      unavailable: false,
      workspaceReady: true,
      blocked: false,
      pendingRequest: false,
      idle: true,
      supportsRequireIdle: true,
      switchingContext: false,
      activeModel: null,
      selectedModel: null,
    };
    expect(compactionAvailability(ready).immediate.available).toBe(true);
    expect(compactionAvailability({ ...ready, idle: false }).command.available).toBe(true);
    for (const [overrides, reason] of [
      [{ canOperate: false }, "read-only"],
      [{ hasConversation: false }, "empty"],
      [{ supported: false }, "unavailable"],
      [{ unavailable: true }, "offline"],
      [{ workspaceReady: false }, "workspace"],
      [{ idle: false }, "busy"],
      [{ pendingRequest: true }, "pending-request"],
      [{ switchingContext: true }, "model-transition"],
      [{ supportsRequireIdle: false }, "server-version"],
    ] as const) {
      expect(compactionAvailability({ ...ready, ...overrides }).immediate).toEqual({
        available: false,
        reason,
      });
    }
  });
});
