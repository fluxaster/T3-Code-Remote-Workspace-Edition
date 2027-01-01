import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  canonicalJsonDigest,
  ChatAttachmentId,
  EventId,
  ProviderSessionId,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type CollaborationArtifactReference,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as WaitCycleTracker from "./WaitCycleTracker.ts";
import * as Option from "effect/Option";
import {
  makeDynamicToolItem,
  makeMessage,
  makeRun,
  messageUpdatedEvent,
  turnItemUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerHttp from "../http.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { failure } from "./CollaborationErrorMapper.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { descriptorOf, linkTo, servePeer } from "../peer/PeerLinks.testkit.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { lastReply } from "../peer/RemoteResult.ts";
import { taskState } from "../peer/RemoteObservation.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as Http from "./McpHttpServer.ts";
import * as Invocation from "./McpInvocationContext.ts";
import * as Service from "./OrchestratorMcpService.ts";

const environmentId = EnvironmentId.make("local");
const peer = EnvironmentId.make("remote");
const parent = ThreadId.make("parent");
const target = ThreadId.make("destination");
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "fixture" };
const provider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-02-01T00:00:00.000Z",
  models: [{ slug: modelSelection.model, name: "Fixture", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};
const scope = (
  threadId = parent,
  providerSessionId = "session-1",
): Invocation.McpThreadInvocationScope => ({
  environmentId,
  requestNamespace: providerSessionId,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: { threadId, providerInstanceId: instanceId, providerSessionId },
  client: undefined,
});
const attachment = (id: string) => ({
  id: ChatAttachmentId.make(id),
  name: "recording.mp3",
  type: "file" as const,
  mimeType: "audio/mpeg",
  sizeBytes: 4,
});
const source = attachment(createAttachmentId(parent, "mp3")!);
const missing = attachment(createAttachmentId(parent, "mp3")!);
const reference: CollaborationArtifactReference = {
  artifactId: source.id,
  environmentId,
  sourceThreadId: parent,
  name: source.name,
  kind: "audio",
  mimeType: source.mimeType,
  sizeBytes: source.sizeBytes,
  availability: "available",
};

function support(onReplayStorage?: (attachmentsDir: string) => void, id = environmentId) {
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver,
    model: modelSelection.model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  return McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-collaboration-",
    name: "mcp-collaboration",
    environmentDescriptor: descriptorOf(id, "Here"),
    adapterRegistry: Layer.effect(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      Effect.gen(function* () {
        const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
        if (Option.isSome(config)) onReplayStorage?.(config.value.attachmentsDir);
        return yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      }),
    ).pipe(Layer.provide(ProviderAdapterRegistry.layerSingle(adapter)), Layer.fresh),
    providerRegistry: ProviderRegistryMock.layer([provider]),
    settings: { providerInstances: { [instanceId]: { driver: "codex", enabled: true } } },
  });
}

const seed = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  yield* fs.makeDirectory(attachmentsDir, { recursive: true });
  const pathOf = (file: typeof source) =>
    resolveAttachmentPath({ attachmentsDir, attachment: file })!;
  const bytes = Buffer.from([1, 3, 5, 7]);
  yield* fs.writeFile(pathOf(source), bytes);
  for (const threadId of [parent, target]) {
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      projectId: ProjectId.make("project:mcp-collaboration"),
      threadId,
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: attachmentsDir,
      createdBy: "user",
      creationSource: "web",
    });
  }
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("start:parent"),
    threadId: parent,
    messageId: MessageId.make("parent-input"),
    text: "Review the media",
    attachments: [source, missing],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  return { orchestrator, fs, attachmentsDir, pathOf, bytes };
});

it.effect(
  "regrants stored media for delegation and send, replays across provider sessions and refuses mismatched or missing input before dispatch",
  () => {
    // The provider replay runtime has its own isolated server config, separate from MCP's.
    let replayStorage: string | undefined;
    return Effect.gen(function* () {
      const { orchestrator, fs, attachmentsDir, bytes } = yield* seed;
      expect(replayStorage).toBeDefined();
      yield* fs.writeFile(
        resolveAttachmentPath({ attachmentsDir: replayStorage!, attachment: source })!,
        bytes,
      );
      const service = yield* Service.OrchestratorMcpService;
      const request = { task: "Review", clientRequestId: "child", artifactRefs: [reference] };
      const [first, replay] = yield* Effect.all(
        [
          service.delegateTask(scope(), request),
          service.delegateTask(scope(parent, "replacement"), { ...request, mode: "async" }),
        ],
        { concurrency: 2 },
      );
      expect(first).toEqual(replay);
      const rebuilt = Context.get(
        yield* Layer.build(Layer.fresh(Service.layer)),
        Service.OrchestratorMcpService,
      );
      expect(yield* rebuilt.delegateTask(scope(parent, "after-restart"), request)).toEqual(first);
      expect(first.childThreadId).not.toBeNull();
      const child = yield* orchestrator.getThreadProjection(first.childThreadId!);
      expect(child.runs).toHaveLength(1);
      const copy = child.messages[0]!.attachments[0]!;
      expect(copy.id).not.toBe(source.id);
      expect(
        yield* fs.readFile(
          resolveAttachmentPath({ attachmentsDir: replayStorage!, attachment: copy })!,
        ),
      ).toEqual(bytes);
      for (const change of [{ task: "Changed" }, { target: { model: "other" } }]) {
        const result = yield* service
          .delegateTask(scope(), { ...request, ...change })
          .pipe(Effect.flip);
        expect(result.reasonCode).toBe("IDEMPOTENCY_CONFLICT");
      }
      const absent = yield* service
        .delegateTask(scope(), {
          task: "Missing",
          attachments: [missing],
          clientRequestId: "fix-delegate",
        })
        .pipe(Effect.flip);
      expect(absent.reasonCode).toBe("ARTIFACT_NOT_FOUND");
      expect((yield* orchestrator.getThreadProjection(parent)).subagents).toHaveLength(1);
      const list = yield* service.taskList(scope(), { view: "list" });
      expect(list.tasks.map((entry) => entry.taskId)).toEqual([first.taskId]);
      expect(
        (yield* service.delegateTask(scope(), {
          task: "Corrected",
          clientRequestId: "fix-delegate",
        })).taskId,
      ).not.toBe(first.taskId);
      const send = {
        threadId: target,
        message: "Review",
        attachments: [source],
        clientRequestId: "send",
      };
      expect(
        yield* service.sendToThread(scope(), { ...send, attachments: [missing] }).pipe(Effect.flip),
      ).toMatchObject({
        reasonCode: "ARTIFACT_NOT_FOUND",
        commitState: "not_submitted",
      });
      const sent = yield* service.sendToThread(scope(), send);
      expect(yield* service.sendToThread(scope(parent, "new"), { ...send, mode: "auto" })).toEqual(
        sent,
      );
      expect(
        (yield* service.sendToThread(scope(), { ...send, message: "changed" }).pipe(Effect.flip))
          .reasonCode,
      ).toBe("IDEMPOTENCY_CONFLICT");
      expect(
        (yield* service
          .sendToThread(scope(), { threadId: target, message: "Missing", attachments: [missing] })
          .pipe(Effect.flip)).reasonCode,
      ).toBe("ARTIFACT_NOT_FOUND");
      const received = yield* orchestrator.getThreadProjection(target);
      expect(received.messages).toHaveLength(1);
      expect(received.messages[0]!.attachments[0]!.id).not.toBe(source.id);
      expect(
        yield* fs.readFile(
          resolveAttachmentPath({
            attachmentsDir,
            attachment: received.messages[0]!.attachments[0]!,
          })!,
        ),
      ).toEqual(bytes);
      expect(
        yield* fs.readFile(resolveAttachmentPath({ attachmentsDir, attachment: source })!),
      ).toEqual(bytes);
      expect(
        (yield* service.waitForThread(scope(), { threadId: parent }).pipe(Effect.flip)).reasonCode,
      ).toBe("WAIT_SELF");
      const thirdParty = yield* service.sendToThread(scope(target), {
        threadId: first.childThreadId!,
        message: "A message from another top level thread",
        mode: "queue",
      });
      expect(thirdParty.taskId).toBeUndefined();
      expect(thirdParty.delivery).toBe("queued");
      const call = yield* callerTools;
      const queuedReceipt = yield* call(
        "t3_queue",
        {
          action: "read",
          threadId: thirdParty.threadId,
          queuedRunId: thirdParty.runId,
        },
        "session-1",
        target,
      );
      expect(queuedReceipt.structuredContent).toMatchObject({
        queuedRunId: thirdParty.runId,
        text: "A message from another top level thread",
      });
      const history = yield* service.readThread(scope(target), { threadId: target });
      expect(history.items.find((item) => item.messageId === sent.messageId)).toMatchObject({
        sender: { environmentId, threadId: parent, title: parent },
        runId: sent.runId,
      });
      const childCaller = scope(first.childThreadId!);
      const childCapabilities = yield* service.capabilities(childCaller);
      expect(childCapabilities.features.appOwnedSubagents).toBe(false);
      expect(childCapabilities.features.batchThreadCreation).toBe(false);
      expect(childCapabilities.features.scheduledTasks).toBe(false);
      expect(
        (yield* service.delegateTask(childCaller, { task: "nested" }).pipe(Effect.flip)).reasonCode,
      ).toBe("NESTED_SUBAGENT_NOT_ALLOWED");
      expect(
        (yield* service
          .createThreads(childCaller, {
            threads: [{ title: "Bypass via create_threads", prompt: "Do nested review" }],
          })
          .pipe(Effect.flip)).reasonCode,
      ).toBe("NESTED_SUBAGENT_NOT_ALLOWED");
      const childFork = yield* call(
        "t3_thread_transfer",
        { threadId: first.childThreadId!, action: "fork", title: "Bypass via fork" },
        "session-1",
        first.childThreadId!,
      );
      expect(childFork.isError).toBe(true);
      expect(childFork.structuredContent).toMatchObject({
        code: "capability_denied",
        reasonCode: "NESTED_SUBAGENT_NOT_ALLOWED",
        parentThreadId: parent,
      });
      const childTransferStatus = yield* call(
        "t3_thread_transfer",
        { threadId: first.childThreadId!, action: "status" },
        "session-1",
        first.childThreadId!,
      );
      expect(childTransferStatus.isError).toBe(false);
      const childRunScheduled = yield* call(
        "run_scheduled_task_now",
        { taskId: "sched-1" },
        "session-1",
        first.childThreadId!,
      );
      expect(childRunScheduled.isError).toBe(true);
      expect(childRunScheduled.structuredContent).toMatchObject({
        code: "capability_denied",
        reasonCode: "NESTED_SUBAGENT_NOT_ALLOWED",
        parentThreadId: parent,
      });
    }).pipe(
      Effect.provide(
        Http.layerThreadToolkit.pipe(
          Layer.provideMerge(Http.layerInProcessMcpServer),
          Layer.provideMerge(Service.layer),
          Layer.provideMerge(
            support((dir) => {
              replayStorage = dir;
            }),
          ),
        ),
      ),
    );
  },
);

it.effect.each(["completed", "failed"] as const)(
  "regrants a %s child's media-only result to another thread and a new task",
  (status) => {
    let replayStorage: string | undefined;
    return Effect.gen(function* () {
      const { orchestrator, fs, attachmentsDir, bytes } = yield* seed;
      const service = yield* Service.OrchestratorMcpService;
      const child = yield* service.delegateTask(scope(), { task: "Render audio" });
      const id = child.childThreadId!;
      const run = (yield* orchestrator.getThreadProjection(id)).runs[0]!;
      const media = attachment(createAttachmentId(id, "mp3")!);
      for (const directory of [attachmentsDir, replayStorage!])
        yield* fs.writeFile(
          resolveAttachmentPath({ attachmentsDir: directory, attachment: media })!,
          bytes,
        );
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          messageUpdatedEvent(
            "audio",
            makeMessage(id, MessageId.make("audio"), now, {
              runId: run.id,
              nodeId: run.rootNodeId,
              text: "",
              attachments: [media],
            }),
          ),
          runEvent("finished", "run.updated", { ...run, status, completedAt: now }),
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const result = yield* service.taskStatus(scope(), child.taskId);
      expect(result.artifacts).toMatchObject([
        { taskId: child.taskId, sourceThreadId: id, artifactId: media.id },
      ]);
      const ref = result.artifacts![0]!;
      const send = { threadId: target, message: "Listen", artifactRefs: [ref] };
      expect(
        (yield* service
          .sendToThread(scope(), { ...send, artifactRefs: [{ ...ref, revision: 999 }] })
          .pipe(Effect.flip)).reasonCode,
      ).toBe("ARTIFACT_CHANGED");
      yield* service.sendToThread(scope(), send);
      const next = yield* service.delegateTask(scope(), {
        task: "Review audio",
        artifactRefs: [ref],
        attachments: [media],
      });
      const copies = new Set([media.id]);
      for (const [threadId, directory] of [
        [target, attachmentsDir],
        [next.childThreadId!, replayStorage!],
      ] as const) {
        const copy = (yield* orchestrator.getThreadProjection(threadId)).messages[0]!
          .attachments[0]!;
        copies.add(copy.id);
        expect(
          yield* fs.readFile(
            resolveAttachmentPath({ attachmentsDir: directory, attachment: copy })!,
          ),
        ).toEqual(bytes);
      }
      expect(copies.size).toBe(3);
      expect(
        (yield* service
          .sendToThread(scope(target), { ...send, threadId: parent })
          .pipe(Effect.flip)).reasonCode,
      ).toBe("ARTIFACT_ACCESS_DENIED");
    }).pipe(
      Effect.provide(
        Service.layer.pipe(
          Layer.provideMerge(
            support((dir) => {
              replayStorage = dir;
            }),
          ),
        ),
      ),
    );
  },
);

it.effect("releases the active wait edge when the caller's run ends on the event stream", () =>
  Effect.gen(function* () {
    const { orchestrator } = yield* seed;
    const sink = yield* EventSink.EventSinkV2;
    const run = (yield* orchestrator.getThreadProjection(parent)).runs[0]!;
    const waits = yield* WaitCycleTracker.make;
    const source = { environmentId, threadId: parent, runId: run.id };
    const other = { environmentId, threadId: target };
    const entered = yield* Deferred.make<void>();
    const pending = yield* waits
      .track(source, other, Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)))
      .pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(entered);
    expect((yield* waits.track(other, source, Effect.void).pipe(Effect.flip)).reasonCode).toBe(
      "WAIT_CYCLE_DETECTED",
    );
    yield* sink.write({
      events: [
        runEvent("end", "run.updated", {
          ...run,
          status: "completed",
          completedAt: yield* DateTime.now,
        }),
      ],
    });
    expect((yield* Fiber.join(pending)).reasonCode).toBe("THREAD_CLOSED");
    expect((yield* waits.track(source, other, Effect.void).pipe(Effect.flip)).reasonCode).toBe(
      "THREAD_CLOSED",
    );
    yield* waits.track(other, source, Effect.void);
  }).pipe(Effect.provide(support())),
);

it.effect(
  "lists local, native and linked tasks without consuming them and protects a newer user turn from cancellation",
  () =>
    Effect.gen(function* () {
      const { orchestrator } = yield* seed;
      const service = yield* Service.OrchestratorMcpService;
      const sink = yield* EventSink.EventSinkV2;
      const child = yield* service.delegateTask(scope(), { task: "Original" });
      const threadId = child.childThreadId!;
      const original = (yield* orchestrator.getThreadProjection(parent)).subagents[0]!;
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const nativeId = NodeId.make("background");
      const peerId = NodeId.make("linked");
      yield* sink.write({
        events: [
          {
            id: EventId.make("native"),
            type: "subagent.updated",
            threadId: parent,
            occurredAt: now,
            payload: {
              ...original,
              id: nativeId,
              origin: "provider_native",
              childThreadId: null,
              status: "running",
            },
          },
          {
            id: EventId.make("peer"),
            type: "subagent.updated",
            threadId: parent,
            occurredAt: now,
            payload: {
              ...original,
              id: peerId,
              childThreadId: null,
              status: "running",
              remoteChild: { environmentId: peer, threadId: target, label: "Other" },
            },
          },
          messageUpdatedEvent(
            "report",
            makeMessage(threadId, MessageId.make("answer"), now, {
              runId: run.id,
              nodeId: run.rootNodeId,
              text: "Original report",
            }),
          ),
          runEvent("finished", "run.updated", { ...run, status: "completed", completedAt: now }),
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const open = yield* service.taskList(scope(), { view: "list" });
      expect(new Set(open.tasks.map((entry) => entry.taskId))).toEqual(
        new Set([child.taskId, nativeId, peerId]),
      );
      expect(open.tasks.find((entry) => entry.taskId === peerId)).toMatchObject({
        environmentId: peer,
        childThreadId: target,
      });
      const pending = yield* service.taskList(scope(), { view: "list", filter: "unacknowledged" });
      expect(pending.tasks.some((task) => task.taskId === child.taskId)).toBe(true);
      const summary = yield* service.taskStatus(scope(), child.taskId, { view: "summary" });
      expect(summary.deliveryState).not.toBe("acknowledged");
      const read = yield* service.taskStatus(scope(), child.taskId);
      expect(read.deliveryState).not.toBe("acknowledged");
      yield* service.readThread(scope(), { threadId });
      expect((yield* service.taskStatus(scope(), child.taskId)).deliveryState).not.toBe(
        "acknowledged",
      );
      expect(
        (yield* service.taskStatus(scope(), child.taskId, {
          resultId: read.resultId,
          acknowledge: true,
        })).deliveryState,
      ).toBe("acknowledged");
      const beforeCancel = yield* sink.latestSequence();
      expect(yield* service.cancelTask(scope(), { taskId: child.taskId })).toMatchObject({
        status: "completed",
      });
      expect(yield* sink.latestSequence()).toBe(beforeCancel);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        threadId,
        commandId: CommandId.make("user-turn"),
        messageId: MessageId.make("user-turn"),
        text: "I will take it from here.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const taken = yield* orchestrator.getThreadProjection(threadId);
      expect(taken.runs.at(-1)?.ownership).toEqual({ owner: "user", generation: 1 });
      const afterTakeover = yield* sink.latestSequence();
      expect(
        (yield* service.cancelTask(scope(), { taskId: child.taskId }).pipe(Effect.flip)).reasonCode,
      ).toBe("TASK_OWNERSHIP_CHANGED");
      expect(yield* sink.latestSequence()).toBe(afterTakeover);
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toEqual(taken.runs);
    }).pipe(Effect.provide(Service.layer.pipe(Layer.provideMerge(support())))),
);

it.effect(
  "claims a peer's staged file and returns the original sender address in thread history",
  () =>
    Effect.gen(function* () {
      const { orchestrator, fs, bytes, pathOf } = yield* seed;
      const owners = yield* PendingUploadOwners.PendingUploadOwners;
      const service = yield* Service.OrchestratorMcpService;
      const senderThread = {
        environmentId: peer,
        threadId: ThreadId.make("remote-sender"),
        title: "Peer sender",
      };
      const caller: Invocation.McpInvocationScope = {
        ...scope(),
        thread: undefined,
        requestNamespace: "client:peer",
        client: {
          sessionId: "peer",
          label: "Peer",
          linked: true,
          access: "full-access",
          senderThread,
        },
      };
      const uploaded = attachment(createPendingAttachmentId("mp3"));
      yield* fs.writeFile(pathOf(uploaded), bytes);
      yield* owners.record(uploaded.id, Invocation.pendingUploadOwner(caller));
      const sent = yield* service.sendToThread(caller, {
        threadId: target,
        message: "From remote",
        attachments: [uploaded],
        artifactRefs: [
          {
            ...reference,
            artifactId: uploaded.id,
            environmentId: peer,
            sourceThreadId: senderThread.threadId,
          },
        ],
      });
      const history = yield* service.readThread(scope(), { threadId: target });
      const item = history.items.find((item) => item.messageId === sent.messageId);
      expect(item?.sender).toEqual(senderThread);
      expect(item?.artifacts).toMatchObject([
        { mimeType: source.mimeType, sizeBytes: 4, sourceThreadId: target },
      ]);
      expect(item?.artifacts?.[0]?.artifactId).not.toBe(uploaded.id);
      const received = yield* orchestrator.getThreadProjection(target);
      const message = received.messages[0]!;
      const turn = received.turnItems.find((entry) => entry.type === "user_message");
      if (!turn) throw new Error("The submitted peer turn is absent");
      const senders = new Map([[sent.messageId, senderThread]]);
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: Array.from({ length: 97 }, (_, index) => {
          const id = MessageId.make(`message:${index}`);
          const linkedSender = {
            ...senderThread,
            threadId: ThreadId.make(`from:${index}`),
            title: `Sender ${index}`,
          };
          senders.set(id, linkedSender);
          return [
            messageUpdatedEvent(`history-message:${index}`, { ...message, id, linkedSender }),
            turnItemUpdatedEvent(`history-turn:${index}`, {
              ...turn,
              id: TurnItemId.make(`item:${index}`),
              messageId: id,
              ordinal: turn.ordinal + index + 1,
            }),
          ];
        }).flat(),
      });
      let beforePosition: number | undefined;
      do {
        const page = yield* service.readThread(scope(), {
          threadId: target,
          limit: 100,
          beforePosition,
        });
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(30_000);
        for (const entry of page.items) {
          expect(entry.sender).toEqual(senders.get(entry.messageId!));
          expect(entry.artifacts?.[0]?.artifactId).toBe(message.attachments[0]!.id);
          expect(senders.delete(entry.messageId!)).toBe(true);
        }
        beforePosition = page.earlierPosition ?? undefined;
      } while (beforePosition !== undefined);
      expect(senders.size).toBe(0);
    }).pipe(Effect.provide(Service.layer.pipe(Layer.provideMerge(support())))),
);

it.effect.each(["approval", "question", "user takeover"] as const)(
  "refreshes a blocking peer call on %s",
  (scenario) => {
    const kind = scenario === "approval" ? "approval" : "question";
    const layerPeer = Layer.effect(
      RemoteDelegation.RemoteDelegation,
      Effect.gen(function* () {
        const real = yield* RemoteDelegation.RemoteDelegation;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const childRun = RunId.make("remote:followup");
        const snapshot = (task: OrchestrationV2Subagent, pending: boolean) =>
          taskState(
            {
              ...task,
              executedModel: "actual-v2",
              remoteStopState: "unconfirmed",
              pendingRequests: pending
                ? [
                    {
                      kind,
                      runId: childRun,
                      requestId: RuntimeRequestId.make("pending"),
                      ...(kind === "approval" ? { requestKind: "command" as const } : {}),
                    },
                  ]
                : [],
            },
            {
              connectionState: pending ? "online" : "recovering",
              lastKnownStatus: "running",
              activeRunIds: [childRun],
              acceptedRunIds: [RunId.make("remote:first"), childRun],
            },
          );
        return RemoteDelegation.RemoteDelegation.of({
          ...real,
          delegate: () =>
            Effect.gen(function* () {
              const run = (yield* orchestrator.getThreadProjection(parent)).runs[0]!;
              yield* orchestrator.dispatch({
                type: "delegated_task.remote.request",
                commandId: CommandId.make("peer:delegate"),
                parentThreadId: parent,
                parentRunId: run.id,
                parentNodeId: run.rootNodeId!,
                task: "Review",
                driver,
                modelSelection,
                completionWake: "settled_only",
                remoteChild: {
                  environmentId: peer,
                  threadId: target,
                  label: "Remote",
                  runId: RunId.make("remote:first"),
                },
              });
              return { taskId: (yield* orchestrator.getThreadProjection(parent)).subagents[0]!.id };
            }).pipe(Effect.orDie),
          waitForTask: (_scope, id) =>
            Effect.gen(function* () {
              const task = (yield* orchestrator.getThreadProjection(parent)).subagents.find(
                (entry) => entry.id === id,
              )!;
              const observed = snapshot(task, true);
              if (scenario === "user takeover") {
                yield* sink.write({
                  events: [
                    {
                      id: EventId.make("takeover"),
                      type: "subagent.updated",
                      threadId: parent,
                      occurredAt: yield* DateTime.now,
                      payload: { ...task, ownership: { owner: "user", generation: 1 } },
                    },
                  ],
                });
              }
              return observed;
            }).pipe(Effect.orDie),
          taskState: (_scope, task) => Effect.succeed(snapshot(task, false)),
          runStatus: () => Effect.die("Should use the full observation"),
        });
      }),
    );
    return Effect.gen(function* () {
      yield* seed;
      const service = yield* Service.OrchestratorMcpService;
      const first = yield* service.delegateTask(scope(), {
        task: "Review",
        target: { environmentId: peer },
        mode: "wait",
      });
      if (scenario === "user takeover") {
        expect(first).toMatchObject({
          ownership: { owner: "user", generation: 1 },
          hasPendingQuestion: false,
          pendingRequests: [],
        });
        expect(first.next).toBeUndefined();
        expect(
          (yield* service.cancelTask(scope(), { taskId: first.taskId }).pipe(Effect.flip))
            .reasonCode,
        ).toBe("TASK_OWNERSHIP_CHANGED");
        return;
      }
      expect(first).toMatchObject({
        waitTimedOut: false,
        hasPendingQuestion: kind === "question",
        pendingRequests: [{ kind }],
        connectionState: "online",
        executedModel: "actual-v2",
        hasPendingChildRuns: true,
        remoteStopState: "unconfirmed",
        childRunId: "remote:followup",
      });
      expect(first.pendingApproval?.requestId).toBe(kind === "approval" ? "pending" : undefined);
      expect(first.next).toBeUndefined();
      expect(yield* service.taskStatus(scope(), first.taskId)).toMatchObject({
        connectionState: "recovering",
        pendingRequests: [],
        hasPendingQuestion: false,
        pendingApproval: null,
      });
    }).pipe(
      Effect.provide(Service.layer.pipe(Layer.provide(layerPeer), Layer.provideMerge(support()))),
    );
  },
);

const callerTools = Effect.gen(function* () {
  const server = yield* McpServer.McpServer;
  const clientInfo = { name: "test", version: "1" };
  const call = (name: string, args: Record<string, unknown>, session = "one", caller = parent) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(Invocation.McpInvocationContext, scope(caller, session)),
      Effect.provideService(McpSchema.McpServerClient, {
        clientId: 1,
        clientCapabilities: {},
        protocolVersion: "2025-06-18",
        clientInfo,
        initializePayload: { clientInfo, protocolVersion: "2025-06-18", capabilities: {} },
        getClient: Effect.die("unused"),
      }),
    );
  return call;
});
it.effect(
  "keeps the wake through a lost task_status response and a complete paged t3_thread_read",
  () =>
    Effect.gen(function* () {
      const { orchestrator } = yield* seed;
      const call = yield* callerTools;
      const delegated = yield* call("delegate_task", { task: "Write report" });
      const { taskId, childThreadId: threadId } = delegated.structuredContent as {
        taskId: NodeId;
        childThreadId: ThreadId;
      };
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const messageId = MessageId.make("report");
      const itemId = TurnItemId.make("report");
      const text = "Report line\n".repeat(400);
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          messageUpdatedEvent(
            "report-message",
            makeMessage(threadId, messageId, now, {
              runId: run.id,
              nodeId: run.rootNodeId,
              text,
            }),
          ),
          turnItemUpdatedEvent("report-item", {
            ...makeDynamicToolItem(threadId, itemId, now, {
              ordinal: 2,
              runId: run.id,
              nodeId: run.rootNodeId,
            }),
            type: "assistant_message",
            messageId,
            text,
            streaming: false,
          }),
          runEvent("report-complete", "run.updated", {
            ...run,
            status: "completed",
            completedAt: now,
          }),
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const pending = () => call("task_status", { view: "list", filter: "unacknowledged" });
      yield* call("task_status", { taskId });
      expect((yield* pending()).structuredContent).toMatchObject({ tasks: [{ taskId }] });
      const status = yield* call("task_status", { taskId, view: "summary" }, "reconnected");
      const { resultId } = status.structuredContent as { resultId: string };
      expect(resultId).toBeTruthy();
      expect((yield* pending()).structuredContent).toMatchObject({ tasks: [{ taskId }] });
      let body = "";
      while (body.length < text.length) {
        const page = yield* call(
          "t3_thread_read",
          { threadId, itemId, textOffset: body.length, maxCharsPerItem: 1600 },
          "reconnected",
        );
        expect(page.isError).toBe(false);
        const { items } = page.structuredContent as { items: { text: string }[] };
        expect(items[0]!.text.length).toBeGreaterThan(0);
        body += items[0]!.text;
      }
      expect(body).toBe(text);
      expect((yield* pending()).structuredContent).toMatchObject({ tasks: [{ taskId }] });
      const confirmed = yield* call(
        "task_status",
        { taskId, resultId, acknowledge: true },
        "reconnected",
      );
      expect(confirmed.structuredContent).toMatchObject({ deliveryState: "acknowledged" });
      expect((yield* pending()).structuredContent).toMatchObject({ tasks: [] });
    }).pipe(
      Effect.provide(
        Http.layerOrchestratorToolkit.pipe(
          Layer.provideMerge(Http.layerInProcessMcpServer),
          Layer.provideMerge(support()),
        ),
      ),
    ),
);

const askBoth = Effect.fn("test.askBoth")(function* (
  sink: EventSink.EventSinkV2["Service"],
  run: OrchestrationV2Run,
) {
  const now = yield* DateTime.now;
  const kinds = ["user_input", "command"] as const;
  yield* sink.write({
    events: kinds.map((kind) => ({
      id: EventId.make(`event:${run.id}:${kind}`),
      type: "runtime-request.updated" as const,
      threadId: run.threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make(`request:${run.id}:${kind}`),
        nodeId: run.rootNodeId!,
        kind,
        status: "pending" as const,
        responseCapability: {
          type: "live" as const,
          providerSessionId: ProviderSessionId.make("peer:session"),
        },
        createdAt: now,
        resolvedAt: null,
        nativeRequestRef: null,
        providerTurnId: null,
      },
    })),
  });
});

const linkedPeer = Effect.gen(function* () {
  const box = yield* Layer.merge(AssetSigner.layer, DocumentText.layer).pipe(
    Layer.provideMerge(support(undefined, peer)),
    Layer.fresh,
    Layer.build,
  );
  // servePeer owns the upload route's config. Resolve it inside that same service scope.
  const boxLayer = Layer.succeedContext(Context.omit(ServerConfig.ServerConfig)(box));
  const remote = yield* seed.pipe(Effect.provide(box));
  const projectId = ProjectId.make("project:mcp-collaboration");
  const at = "2026-01-01T00:00:00.000Z";
  yield* Context.get(box, ProjectStore.ProjectStoreV2).apply({
    sequence: 1,
    eventId: EventId.make("project"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Remote project",
      workspaceRoot: remote.attachmentsDir,
      defaultModelSelection: modelSelection,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  const launches = Context.get(box, ThreadLaunch.ThreadLaunchService);
  const requesting = Layer.succeed(
    ThreadLaunch.ThreadLaunchService,
    ThreadLaunch.ThreadLaunchService.of({
      ...launches,
      launch: (input) =>
        launches
          .launch(input)
          .pipe(
            Effect.tap(({ projection }) =>
              askBoth(Context.get(box, EventSink.EventSinkV2), projection.runs[0]!).pipe(
                Effect.orDie,
              ),
            ),
          ),
    }),
  );
  let uploadedTo: string | undefined;
  const tools = Layer.mergeAll(
    Http.layerOrchestratorToolkit,
    Http.layerAttachmentToolkit,
    Http.layerProjectRegistration.pipe(Layer.provide(requesting)),
    Layer.effectDiscard(
      Effect.map(ServerConfig.ServerConfig, (config) => {
        uploadedTo = config.attachmentsDir;
      }),
    ),
  ).pipe(Layer.provide(boxLayer));
  const served = yield* servePeer(
    descriptorOf(peer, "Box"),
    tools,
    ServerHttp.layerAttachmentUploadRoute,
  ).pipe(Effect.provide(Context.pick(AssetSigner.AssetSigner, DocumentText.DocumentText)(box)));

  return { box, remote, served, uploadedTo, projectId };
});

it.effect(
  "delegates media over real linked MCP and wakes its waiting parent on peer requests",
  () =>
    Effect.gen(function* () {
      const { box, remote, served, uploadedTo, projectId } = yield* linkedPeer;
      yield* Effect.gen(function* () {
        yield* linkTo(yield* PeerLinks.PeerLinks, served, "full-access");
        const { bytes } = yield* seed;
        const call = yield* callerTools;
        const request = {
          task: "Review the recording",
          mode: "wait",
          timeoutMs: 10000,
          clientRequestId: "linked-delegate",
          target: { environmentId: peer, projectId },
          attachments: [source],
        };
        const answer = yield* call("delegate_task", request);
        expect(answer.isError, JSON.stringify(answer.structuredContent)).toBe(false);
        expect(answer.structuredContent).toMatchObject({
          hasPendingQuestion: true,
          pendingApproval: { kind: "command" },
          connectionState: "online",
          waitTimedOut: false,
          remoteChild: { environmentId: peer },
        });
        expect((yield* call("delegate_task", request, "rotated")).structuredContent).toEqual(
          answer.structuredContent,
        );
        const { taskId, remoteChild } = answer.structuredContent as {
          taskId: NodeId;
          remoteChild: { threadId: ThreadId };
        };
        expect((yield* call("task_status", { view: "list" })).structuredContent).toMatchObject({
          tasks: [{ taskId, environmentId: peer }],
        });
        const child = yield* remote.orchestrator.getThreadProjection(remoteChild.threadId);
        expect(child.thread.delegatedFrom).toMatchObject({ environmentId, threadId: parent });
        const before = yield* Context.get(box, EventSink.EventSinkV2).latestSequence();
        const peerService = Context.get(
          yield* Layer.build(
            Service.layer.pipe(Layer.provide(Layer.succeedContext(box)), Layer.fresh),
          ),
          Service.OrchestratorMcpService,
        );
        const delegated = { ...scope(remoteChild.threadId), environmentId: peer };
        expect((yield* peerService.capabilities(delegated)).features.appOwnedSubagents).toBe(false);
        expect(
          yield* peerService.delegateTask(delegated, { task: "Nested" }).pipe(Effect.flip),
        ).toMatchObject({
          reasonCode: "NESTED_SUBAGENT_NOT_ALLOWED",
          parentThreadId: parent,
          parentEnvironmentId: environmentId,
        });
        expect(yield* Context.get(box, EventSink.EventSinkV2).latestSequence()).toBe(before);
        expect(child.messages).toHaveLength(1);
        expect(child.messages[0]!.linkedSender).toMatchObject({ environmentId, threadId: parent });
        const copy = child.messages[0]!.attachments[0]!;
        expect(copy.id).not.toBe(source.id);
        expect(
          yield* remote.fs.readFile(
            resolveAttachmentPath({ attachmentsDir: uploadedTo!, attachment: copy })!,
          ),
        ).toEqual(bytes);
      }).pipe(
        Effect.provide(
          Http.layerOrchestratorToolkit.pipe(
            Layer.provideMerge(Http.layerInProcessMcpServer),
            Layer.provideMerge(support()),
            Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost")),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "transfers media over real linked MCP and signed HTTP routes, preserving the reply address",
  () =>
    Effect.gen(function* () {
      const { box, remote, served, uploadedTo } = yield* linkedPeer;
      let forwards = 0;
      let uploads = 0;
      const loseFirstReceipt = Layer.effect(
        PeerForwarding.PeerForwarding,
        Effect.map(PeerForwarding.PeerForwarding, (peer) =>
          PeerForwarding.PeerForwarding.of({
            ...peer,
            call: (scope, tool, id, input) =>
              peer.call(scope, tool, id, input).pipe(
                Effect.tap(() => {
                  if (tool.name === "t3_attachment_prepare_upload") uploads++;
                  if (tool.name === "t3_thread_send" && ++forwards === 1) {
                    return Effect.fail(
                      failure("orchestration_error", "Lost reply.", "DELIVERY_UNCONFIRMED"),
                    );
                  }
                  return Effect.void;
                }),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        yield* linkTo(yield* PeerLinks.PeerLinks, served, "full-access");
        const { bytes } = yield* seed;
        const call = yield* callerTools;
        const send = (session: string, message = "Listen") =>
          call(
            "t3_thread_send",
            {
              threadId: target,
              environmentId: peer,
              message,
              artifactRefs: [reference],
              clientRequestId: "copy",
            },
            session,
          );
        const lost = yield* send("original");
        expect(lost.structuredContent).toMatchObject({ reasonCode: "DELIVERY_UNCONFIRMED" });
        expect((yield* send("conflicting", "Different")).structuredContent).toMatchObject({
          reasonCode: "IDEMPOTENCY_CONFLICT",
        });
        const first = yield* send("retried");
        expect(first.isError, JSON.stringify(first.structuredContent)).toBe(false);
        expect((yield* send("recreated")).structuredContent).toEqual(first.structuredContent);
        expect(forwards).toBe(2);
        expect(uploads).toBe(1);
        const received = yield* remote.orchestrator.getThreadProjection(target);
        expect(received.messages).toHaveLength(1);
        const message = received.messages[0]!;
        expect(message.linkedSender).toMatchObject({
          environmentId,
          threadId: parent,
          title: parent,
        });
        const file = message.attachments[0]!;
        expect(file.id).not.toBe(source.id);
        expect(uploadedTo).toBeDefined();
        expect(
          yield* remote.fs.readFile(
            resolveAttachmentPath({ attachmentsDir: uploadedTo!, attachment: file })!,
          ),
        ).toEqual(bytes);
        expect(
          (yield* remote.fs.readDirectory(uploadedTo!)).some((name) => name.startsWith("pending-")),
        ).toBe(false);
        const run = received.runs[0]!;
        yield* askBoth(Context.get(box, EventSink.EventSinkV2), run);
        const forwarding = yield* PeerForwarding.PeerForwarding;
        const waited = yield* forwarding.waitForThread(
          scope(),
          peer,
          { threadId: target, runId: run.id, timeoutMs: 5000 },
          canonicalJsonDigest([]),
        );
        expect(waited.timedOut).toBe(false);
        expect(waited.pendingRequests).toMatchObject([
          { kind: "approval", requestKind: "command", runId: run.id, environmentId: peer },
          { kind: "question", runId: run.id, environmentId: peer },
        ]);
        const read = yield* forwarding.readThread(scope(), peer, { threadId: target });
        expect(read.thread.pendingRequests).toHaveLength(2);
        expect(read.items.find((item) => item.messageId === message.id)).toMatchObject({
          sender: message.linkedSender,
          artifacts: [{ artifactId: file.id, mimeType: file.mimeType, sizeBytes: file.sizeBytes }],
        });
        const now = yield* DateTime.now;
        const rendered = makeDynamicToolItem(target, TurnItemId.make("peer-render"), now, {
          ordinal: 2,
          runId: run.id,
          nodeId: run.rootNodeId,
          output: {
            content: [
              {
                type: "audio",
                data: "YWJj",
                mimeType: "audio/wav",
                sizeBytes: 3,
                name: "reply.wav",
              },
            ],
          },
        });
        const sink = Context.get(box, EventSink.EventSinkV2);
        yield* sink.write({
          events: [
            turnItemUpdatedEvent("render", rendered),
            runEvent("media-completed", "run.updated", {
              ...run,
              status: "completed",
              completedAt: now,
            }),
          ],
        });
        const waitFor = (runId: RunId) =>
          forwarding.waitForThread(scope(), peer, {
            threadId: target,
            runId,
            timeoutMs: 5000,
            untilDelegatedWorkSettled: true,
          });
        const completed = yield* waitFor(run.id);
        expect(completed).toMatchObject({
          status: "completed",
          artifacts: [
            {
              sourceRunId: run.id,
              sourceThreadId: target,
              environmentId: peer,
              mimeType: "audio/wav",
            },
          ],
        });
        const outcome = yield* lastReply(
          forwarding.readThread,
          scope(),
          {
            threadId: target,
            environmentId: peer,
            label: "Remote",
            runId: run.id,
          },
          run.id,
          "completed",
          completed,
        );
        expect(outcome.text).toBe("reply.wav");
        expect(outcome.patch.artifacts).toHaveLength(1);

        const second = makeRun(target, RunId.make("peer-failed"), now, {
          status: "failed",
          completedAt: now,
          ordinal: 2,
          providerInstanceId: instanceId,
          modelSelection,
        });
        const resetAt = "2026-06-01T00:00:00.000Z";
        yield* sink.write({
          events: [
            runEvent("failed", "run.created", second),
            turnItemUpdatedEvent("partial", {
              ...rendered,
              id: TurnItemId.make("partial"),
              ordinal: 3,
              runId: second.id,
              nodeId: null,
            }),
            turnItemUpdatedEvent("failure", {
              ...rendered,
              id: TurnItemId.make("failure"),
              ordinal: 4,
              runId: second.id,
              nodeId: null,
              type: "error",
              status: "failed",
              failure: {
                class: "usage_limit",
                message: "Quota",
                code: "USAGE_LIMIT",
                retryable: true,
                resetAt,
                retryAfterMs: 5000,
              },
            }),
          ],
        });
        const failed = yield* waitFor(second.id);
        expect(failed.failure).toMatchObject({
          reasonCode: "QUOTA_EXHAUSTED",
          resetAt,
          retryAfterMs: 5000,
          partialResultAvailable: true,
        });
        expect(failed.artifacts).toMatchObject([{ sourceRunId: second.id }]);
        const activity = yield* forwarding.readThread(scope(), peer, {
          threadId: target,
          view: "activity",
        });
        expect(activity.items.find((entry) => entry.type === "error")?.failure).toMatchObject({
          reasonCode: "QUOTA_EXHAUSTED",
          resetAt,
          retryAfterMs: 5000,
        });
      }).pipe(
        Effect.provide(
          Http.layerOrchestratorToolkit.pipe(
            Layer.provide(loseFirstReceipt),
            Layer.provideMerge(Http.layerInProcessMcpServer),
            Layer.provideMerge(support()),
            Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost")),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reports and resumes a stopped queue through the MCP tool", () =>
  Effect.gen(function* () {
    const { orchestrator } = yield* seed;
    const service = yield* Service.OrchestratorMcpService;
    yield* service.sendToThread(scope(), { threadId: target, message: "Active" });
    const queued = yield* service.sendToThread(scope(), {
      threadId: target,
      mode: "queue",
      message: "Next",
    });
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("pause"),
      threadId: target,
    });
    const call = yield* callerTools;
    const list = () => call("t3_queue", { threadId: target, action: "list" });
    const paused = yield* list();
    expect(paused.structuredContent).toMatchObject({
      held: true,
      holdReason: "queue_paused",
      resume: expect.stringContaining("action=resume"),
      items: [{ queuedRunId: queued.runId, held: true, text: "Next" }],
    });
    const read = yield* call("t3_queue", {
      threadId: target,
      action: "read",
      queuedRunId: queued.runId,
    });
    expect(read.structuredContent).toMatchObject({ held: true, holdReason: "queue_paused" });
    const resumed = yield* call("t3_queue", { threadId: target, action: "resume" });
    expect(resumed.isError, JSON.stringify(resumed.structuredContent)).toBe(false);
    expect((yield* list()).structuredContent).toMatchObject({ held: false });
  }).pipe(
    Effect.provide(
      Http.layerThreadToolkit.pipe(
        Layer.provideMerge(Http.layerInProcessMcpServer),
        Layer.provideMerge(Service.layer),
        Layer.provideMerge(support()),
      ),
    ),
  ),
);

it.effect(
  "a fork replays across sessions, conflicts on different content and validates configured model slugs",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const call = yield* callerTools;
      const invalid = yield* call("t3_thread_configure", {
        threadId: target,
        modelSelection: { instanceId, model: "unknown" },
      });
      expect(invalid.structuredContent).toMatchObject({ reasonCode: "MODEL_NOT_FOUND" });
      const sink = yield* EventSink.EventSinkV2;
      const stable = makeRun(target, RunId.make("stable"), yield* DateTime.now, {
        providerInstanceId: instanceId,
        modelSelection,
      });
      yield* sink.write({ events: [runEvent("stable", "run.created", stable)] });
      const fork = {
        threadId: target,
        action: "fork",
        sourcePoint: { type: "run", runId: stable.id },
        title: "Independent",
        clientRequestId: "fork",
      };
      const created = yield* call("t3_thread_transfer", fork);
      expect(created.isError, JSON.stringify(created.structuredContent)).toBe(false);
      expect((yield* call("t3_thread_transfer", fork, "recreated")).structuredContent).toEqual(
        created.structuredContent,
      );
      const independent = (created.structuredContent as { targetThreadId: ThreadId })
        .targetThreadId;
      const service = yield* Service.OrchestratorMcpService;
      expect((yield* service.capabilities(scope(independent))).features.appOwnedSubagents).toBe(
        true,
      );
      const conflict = yield* call("t3_thread_transfer", { ...fork, title: "Different" });
      expect(conflict.structuredContent).toMatchObject({ reasonCode: "IDEMPOTENCY_CONFLICT" });
    }).pipe(
      Effect.provide(
        Http.layerThreadToolkit.pipe(
          Layer.provideMerge(Http.layerInProcessMcpServer),
          Layer.provideMerge(Service.layer),
          Layer.provideMerge(support()),
        ),
      ),
    ),
);

it.effect(
  "pages large attachment trees and retains full delegation on manually attached threads",
  () =>
    Effect.gen(function* () {
      const { orchestrator } = yield* seed;
      const service = yield* Service.OrchestratorMcpService;
      const ids = Array.from({ length: 98 }, (_, i) => ThreadId.make(`attached-${i}`));
      for (const threadId of ids) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`add:${threadId}`),
          threadId,
          title: "目录".repeat(96),
          projectId: ProjectId.make("project:mcp-collaboration"),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
          attachedParentThreadId: parent,
        });
      }
      expect((yield* service.capabilities(scope(ids[0]!))).features.appOwnedSubagents).toBe(true);
      const found = new Set<ThreadId>();
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: Effect.Success<ReturnType<typeof service.readThread>> =
          yield* service.readThread(scope(), { threadId: parent, attachedCursor: cursor });
        expect(page.thread.attachedChildrenTotal).toBe(ids.length);
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(30_000);
        for (const child of page.thread.attachedChildren ?? []) found.add(child.threadId);
        const next: number | null | undefined = page.thread.attachedChildrenNextCursor;
        if (next != null) expect(next).toBeGreaterThan(cursor);
        cursor = next ?? null;
      }
      expect(found).toEqual(new Set(ids));
    }).pipe(Effect.provide(Service.layer.pipe(Layer.provideMerge(support())))),
);
