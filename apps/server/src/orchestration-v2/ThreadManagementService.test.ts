import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { resolveMessageDelivery } from "./MessageDelivery.ts";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ThreadManagementService test does not execute provider turns"),
});

const makeLayer = (options?: {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly worktreeRestore?: Layer.Layer<ThreadWorktreeRestore>;
  readonly agentScope?: Layer.Layer<never>;
  readonly runEffectWorker?: boolean;
}) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(options?.settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-management-test" },
    ProviderAdapterRegistry.layerFromAdapters(
      options?.adapters ?? [makeStubAdapter(codexInstanceId)],
    ),
    {
      databaseLayer: layerDb,
      runEffectWorker: options?.runEffectWorker ?? false,
      ...(options?.settings === undefined ? {} : { settings: options.settings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerMgmt = Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provide(
      options?.worktreeRestore === undefined
        ? Layer.mergeAll(layerCore, layerReceipts, layerSettings)
        : Layer.mergeAll(
            layerCore,
            layerReceipts,
            layerSettings,
            LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(layerCore, layerDb))),
            options.worktreeRestore,
          ),
    ),
  );
  const base = Layer.mergeAll(layerCore, layerReceipts, layerSettings, layerMgmt).pipe(
    Layer.provideMerge(NodeCrypto.layer),
  );
  return options?.agentScope === undefined ? base : base.pipe(Layer.provide(options.agentScope));
};

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    reviewPullRequest: {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("reviewPullRequest");
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
});

it.effect(
  "refuses continuation dispatch on a project-disabled instance but allows replaying an accepted command",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const layer = makeLayer({
      adapters: [makeStubAdapter(instanceId)],
      settings: {
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:chokepoint:create"),
        threadId,
        projectId,
        title: "Chokepoint",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:chokepoint:disabled"),
          threadId,
          messageId: MessageId.make("message:chokepoint:disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(0);

      const replayCommandId = CommandId.make("command:chokepoint:replay");
      yield* receipts.insertIfAbsent({
        commandId: replayCommandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: replayCommandId,
        threadId,
        messageId: MessageId.make("message:chokepoint:replay"),
        text: "Replay accepted.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
])("sendToThread with an unrecoverable missing worktree $label", ({ running }) => {
  const projectId = ProjectId.make(`project:worktree-gone:${running}`);
  const threadId = ThreadId.make(`thread:worktree-gone:${running}`);
  const layer = makeLayer({
    worktreeRestore: Layer.succeed(ThreadWorktreeRestore, {
      markSetupPending: () => Effect.void,
      pendingSetup: () => Effect.undefined,
      setupDone: () => Effect.void,
      runSetupOnce: (_worktreePath, setup) => setup,
      restoreLeased: () => Effect.void,
      restore: () =>
        Effect.fail(
          new WorktreeRecreateError({
            worktreePath: "/worktrees/gone",
            branch: "t3/gone",
            cause: new Error("branch_checked_out_in_worktree"),
          }),
        ),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Missing worktree",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3/gone",
      worktreePath: "/worktrees/gone",
      createdBy: "user",
      creationSource: "web",
    });

    if (running) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Running turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const providerThreadId = run.providerThreadId ?? ProviderThreadId.make(`${threadId}:pt`);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:run-running`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
          {
            id: EventId.make(`${threadId}:turn-running`),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`${threadId}:turn`),
              providerThreadId,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
    }

    const result = yield* Effect.result(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make(`${threadId}:send`),
        messageId: MessageId.make(`${threadId}:send`),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );

    if (running) {
      expect(result._tag).toBe("Success");
    } else {
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("ThreadManagementWorktreeRestoreError");
      }
    }
  }).pipe(Effect.provide(layer));
});

it.effect(
  "rejects a workspace change during restoration and replays a committed send after a move",
  () =>
    Effect.gen(function* () {
      const restoring = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let restores = 0;
      const worktreeRestore = Layer.succeed(ThreadWorktreeRestore, {
        markSetupPending: () => Effect.void,
        pendingSetup: () => Effect.undefined,
        setupDone: () => Effect.void,
        runSetupOnce: (_worktreePath, setup) => setup,
        restoreLeased: () => Effect.void,
        restore: () =>
          Effect.gen(function* () {
            restores++;
            yield* Deferred.succeed(restoring, undefined);
            yield* Deferred.await(release);
          }),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("thread:relocation");
        const projectId = ProjectId.make("project:before");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:relocation"),
          threadId,
          projectId,
          title: "Moving",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const send = {
          threadId,
          projectId,
          commandId: CommandId.make("send:relocation"),
          messageId: MessageId.make("message:relocation"),
          text: "Run",
          mode: "queue",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
        } as const;
        const running = yield* threads.sendToThread(send).pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(restoring);
        const move = Effect.fnUntraced(function* (project: ProjectId, worktreePath: string | null) {
          const { thread } = yield* threads.getThreadRecords(threadId, []);
          yield* sink.write({
            events: [
              {
                id: EventId.make(`move:${project}`),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...thread, projectId: project, worktreePath },
              },
            ],
          });
        });
        yield* move(projectId, "moved");
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(running))._tag).toBe("Failure");
        expect((yield* threads.getMessagesById(threadId, [send.messageId])).size).toBe(0);
        const accepted = yield* threads.sendToThread(send);
        yield* move(ProjectId.make("project:after"), null);
        const replay = yield* threads.sendToThread(send);
        expect(replay.dispatch.replayed).toBe(true);
        expect(replay.message.id).toBe(accepted.message.id);
        expect(replay.run.id).toBe(accepted.run.id);
        expect(restores).toBe(2);
        expect((yield* threads.getThreadRecords(threadId, ["messages"])).messages).toHaveLength(1);
      }).pipe(Effect.provide(makeLayer({ worktreeRestore })));
    }),
);

it.effect(
  "checks the attached pair at dispatch and replays before checking a changed relationship",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parent = ThreadId.make("target:parent");
      const child = ThreadId.make("source:child");
      const projectId = ProjectId.make("project:attached");
      for (const threadId of [parent, child]) {
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId,
          title: "Related",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
          ...(threadId === child ? { attachedParentThreadId: parent } : {}),
        });
      }
      const send = {
        type: "message.dispatch",
        threadId: parent,
        senderThreadId: child,
        commandId: CommandId.make("send:attached"),
        messageId: MessageId.make("message:attached"),
        expectedProjectId: projectId,
        expectedWorktreePath: null,
        expectedAttachedParent: { childThreadId: child, parentThreadId: parent },
        text: "Report",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      } as const;
      const accepted = yield* threads.dispatch(send);
      expect(accepted.delivery).toBe("started");
      const busy = yield* threads
        .dispatch({
          ...send,
          commandId: CommandId.make("compact:busy"),
          messageId: MessageId.make("compact:busy"),
          text: "/compact",
          requireIdle: true,
        })
        .pipe(Effect.result);
      expect(busy._tag).toBe("Failure");
      yield* threads.dispatch({
        type: "thread.attached-parent.set",
        threadId: child,
        commandId: CommandId.make("detach"),
        parentThreadId: null,
      });
      expect(yield* threads.dispatch(send)).toMatchObject({
        replayed: true,
        delivery: "started",
        sequence: accepted.sequence,
      });
      const refused = yield* threads
        .dispatch({
          ...send,
          commandId: CommandId.make("send:detached"),
          messageId: MessageId.make("message:detached"),
        })
        .pipe(Effect.result);
      expect(refused._tag).toBe("Failure");
      expect((yield* threads.getThreadRecords(parent, ["messages"])).messages).toHaveLength(1);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "waitForThread waits past an ended run for delegated work, not for an independent queued message",
  () => {
    const projectId = ProjectId.make("project:thread-management:wait");
    const parentId = ThreadId.make("thread:thread-management:wait-parent");
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("wait:parent:create"),
        threadId: parentId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:first"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:first"),
        text: "Delegate work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:queued"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:queued"),
        text: "Independent queued send",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const firstRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("wait:delegate"),
        parentThreadId: parentId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Do child work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const parentAfterDelegate = yield* orchestrator.getThreadProjection(parentId);
      const subagent = parentAfterDelegate.subagents[0]!;
      const childId = subagent.childThreadId!;

      // Parent's first run completes while its delegated child is still running.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:parent:run1-complete"),
            type: "run.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: { ...firstRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });

      // Waiting with untilDelegatedWorkSettled stays open while the child is still running.
      const waiter = yield* threads
        .waitForThread({
          projectId,
          threadId: parentId,
          runId: firstRun.id,
          untilDelegatedWorkSettled: true,
          timeoutMs: 60_000,
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      expect(waiter.pollUnsafe()).toBeUndefined();

      // Completing the delegated child (without finishing the unrelated queued run) resolves the wait.
      const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:child:complete"),
            type: "run.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
          {
            id: EventId.make("wait:task:complete"),
            type: "subagent.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: {
              ...subagent,
              status: "completed",
              result: "Done",
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("wait:task:dispose"),
        parentThreadId: parentId,
        taskId: subagent.id,
      });

      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(firstRun.id);
      expect(waited.run?.status).toBe("completed");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("forceStopThread refuses once a newer run has started without killing anything", () => {
  const projectId = ProjectId.make("project:thread-management:force-stop");
  const threadId = ThreadId.make("thread:thread-management:force-stop");
  let killed = false;
  const layer = makeLayer({
    agentScope: Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      kill: () => Effect.sync(() => (killed = true)),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("force-stop:create"),
      threadId,
      projectId,
      title: "Force stop",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run1"),
      threadId,
      messageId: MessageId.make("force-stop:run1"),
      text: "First run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("force-stop:run1-done"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: now,
          payload: { ...run1, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run2"),
      threadId,
      messageId: MessageId.make("force-stop:run2"),
      text: "Newer run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const error = yield* Effect.flip(threads.forceStopThread({ threadId, runId: run1.id }));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("item, timeline and transcript reads carry a running command's live output", () => {
  const projectId = ProjectId.make("project:thread-management:live-output");
  const threadId = ThreadId.make("thread:thread-management:live-output");
  const itemId = TurnItemId.make("item:thread-management:live-output");
  const layer = makeLayer();

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Live output",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const command: OrchestrationV2TurnItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "serve",
      output: "starting\n",
    };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${threadId}:item`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: command,
        },
      ],
    });
    yield* hub.append({ threadId, itemId, chunk: "starting\nready\n" });

    const outputOf = (item: OrchestrationV2TurnItem | null | undefined) =>
      item?.type === "command_execution" ? item.output : undefined;
    expect(outputOf((yield* threads.getTurnItem({ threadId, itemId })).item)).toBe(
      "starting\nready\n",
    );
    const page = yield* threads.getTimelinePage(threadId, { view: "activity", limit: 10 });
    expect(outputOf(page.items[0]?.item)).toBe("starting\nready\n");
    const transcript = yield* threads.getThreadTranscript(threadId);
    expect(outputOf(transcript.items[0]?.item)).toBe("starting\nready\n");
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:live-output")),
    }),
  );
});

it.effect("classifies committed starts, queues, steers and restarts by both ids on replay", () =>
  Effect.gen(function* () {
    const captured = yield* Ref.make<readonly CapturedTurn[]>([]);
    const adapter = makeCapturingCodexAdapter(captured, { modelSelection, response: "Done" });
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const sessions = yield* ProviderSessionManagerV2;
      const threadId = ThreadId.make("receipt:recipient");
      const senderThreadId = ThreadId.make("receipt:sender");
      const projectId = ProjectId.make("receipt:project");
      for (const id of [threadId, senderThreadId]) {
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          threadId: id,
          projectId,
          title: "Receipt",
          modelSelection,
          branch: null,
          worktreePath: null,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
        });
      }
      const send = (id: string) =>
        ({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          threadId,
          senderThreadId,
          text: id,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        }) as const;
      expect((yield* threads.dispatch(send("start"))).delivery).toBe("started");
      const projection = yield* threads.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const provider = projection.providerThreads.find(
        (entry) => entry.id === run.providerThreadId,
      )!;
      const now = yield* DateTime.now;
      yield* sessions.open({
        threadId,
        providerSessionId: provider.providerSessionId!,
        modelSelection,
        runtimePolicy: {
          cwd: process.cwd(),
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("receipt:running"),
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
          {
            type: "provider-turn.updated",
            id: EventId.make("receipt:turn"),
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make("receipt:turn"),
              providerThreadId: provider.id,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
      const queued = {
        ...send("queued"),
        dispatchMode: { type: "queue_after_active" },
        explicitQueue: true,
      } as const;
      const steer = {
        ...send("steer"),
        dispatchMode: { type: "steer_active", targetRunId: run.id },
      } as const;
      const restart = {
        ...send("restart"),
        dispatchMode: { type: "restart_active", targetRunId: run.id },
      } as const;
      expect((yield* threads.dispatch(queued)).delivery).toBe("queued");
      const received = yield* threads.dispatch(steer);
      expect(received).toMatchObject({ delivery: "steered", read: false });
      const row = received.storedEvents.find(
        ({ event }) => event.type === "turn-item.updated" && event.payload.type === "user_message",
      )?.event;
      if (row?.type !== "turn-item.updated" || row.payload.type !== "user_message") {
        throw new Error("Missing committed steer");
      }
      expect(
        resolveMessageDelivery(steer, received.storedEvents, {
          run,
          turnItem: {
            ...row.payload,
            status: "completed",
            startedAt: now,
            completedAt: DateTime.add(now, { seconds: 1 }),
          },
        }),
      ).toEqual({ delivery: "steered", read: true });
      expect(
        resolveMessageDelivery({ ...steer, messageId: queued.messageId }, received.storedEvents),
      ).toBeNull();
      expect(
        resolveMessageDelivery({ ...steer, commandId: restart.commandId }, received.storedEvents),
      ).toBeNull();
      expect(
        resolveMessageDelivery(steer, [], {
          run,
          turnItem: { ...row.payload, messageId: queued.messageId },
        }),
      ).toBeNull();
      expect(
        resolveMessageDelivery(steer, [], {
          run: { ...run, threadId: senderThreadId },
          turnItem: row.payload,
        }),
      ).toBeNull();
      expect(
        resolveMessageDelivery(steer, [], {
          run,
          turnItem: null,
        }),
      ).toBeNull();
      expect((yield* threads.dispatch(restart)).delivery).toBe("restarted");
      for (const [command, delivery] of [
        [queued, "queued"],
        [steer, "steered"],
        [restart, "restarted"],
      ] as const) {
        expect(yield* threads.dispatch(command)).toMatchObject({ delivery, replayed: true });
      }
    }).pipe(Effect.provide(makeLayer({ adapters: [adapter] })));
  }),
);

it.effect(
  "reads an archived parent by id without including it in the active list or changing legacy replies",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make("archive-parent");
      const projectId = ProjectId.make("archive-project");
      const title = "Archived parent";
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-archive-parent"),
        threadId,
        projectId,
        title,
        modelSelection,
        branch: null,
        worktreePath: null,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      expect((yield* threads.getThreadLinkMetadata([threadId], true))[threadId]).toEqual({
        title,
        projectId,
        archivedAt: null,
      });
      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-parent"),
        threadId,
      });
      expect(
        (yield* threads.getShellSnapshot()).threads.some((entry) => entry.id === threadId),
      ).toBe(false);
      expect(yield* threads.getThreadTitles([threadId])).toEqual({ [threadId]: title });
      expect(yield* threads.getThreadLinkMetadata([threadId])).toEqual({
        [threadId]: { title, projectId },
      });
      const projection = yield* threads.getThreadProjection(threadId);
      expect(projection.thread.archivedAt).not.toBeNull();
      expect((yield* threads.getThreadLinkMetadata([threadId], true))[threadId]).toEqual({
        title,
        projectId,
        archivedAt: DateTime.formatIso(projection.thread.archivedAt!),
      });
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-archive-parent"),
        threadId,
      });
      expect(yield* threads.getThreadLinkMetadata([threadId], true)).toEqual({});
    }).pipe(Effect.provide(makeLayer())),
);
