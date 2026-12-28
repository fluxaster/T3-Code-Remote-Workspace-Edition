// oxlint-disable effecttsgo/node-builtin-import -- These integration fixtures create executable CLI scripts and inspect their files synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CodexSettings,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { ServerConfig } from "../../config.ts";
import { makeReplayServerConfig } from "../../../testkit/ProviderReplayHarness.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import { checkCodexProviderStatus } from "../../provider/CodexProvider.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexSampleUsage from "../../usage/CodexSampleUsage.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as CodexAdapter from "./CodexAdapter.ts";
import { CodexAppServerClientFactory, layerAppServerClientFactory } from "./CodexAdapterSupport.ts";
import { isRemoteExecution } from "../../remote/remoteExecutionPolicy.ts";
import {
  acquireRemoteResource,
  makeRemoteWorkspaceRuntime,
} from "../../remote/remoteWorkspaceRuntime.ts";

import { withRemoteCodexAppServerClient } from "../../remote/codexRemoteTransport.ts";

const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const decodeRuntimePolicy = Schema.decodeEffect(ProviderAdapter.ProviderAdapterRuntimePolicy);
const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeCodexExecutable(dir: string): string {
  const jsPath = NodePath.join(dir, "fake-codex.mjs");
  NodeFS.writeFileSync(
    jsPath,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let threadSeq = 0;
let turnSeq = 0;
const knownThreads = new Set();
const injectedByThread = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const m = msg.method;
  if (m === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        userAgent: "T3 Code/0.179.0 (Linux; x86_64)",
        codexHome: "/tmp/should-be-sanitized",
        platformFamily: "unix",
        platformOs: "linux",
      },
    });
  } else if (m === "account/read") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        requiresOpenaiAuth: true,
        account: { type: "chatgpt", email: "remote-107@example.com", planType: "pro" },
      },
    });
  } else if (m === "model/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        data: [
          {
            id: "gpt-5.4",
            model: "gpt-5.4",
            displayName: "GPT-5.4",
            description: "Remote Codex model",
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }, { reasoningEffort: "medium", description: "Medium" }],
            inputModalities: ["text", "image"],
            supportsPersonality: false,
          },
        ],
        nextCursor: null,
      },
    });
  } else if (m === "config/read") {
    send({ jsonrpc: "2.0", id: msg.id, result: { config: {}, origins: {} } });
  } else if (m === "configRequirements/read") {
    send({ jsonrpc: "2.0", id: msg.id, result: { requirements: null } });
  } else if (m === "thread/start") {
    const tid = "remote-native-thr-" + process.pid + "-" + (++threadSeq);
    knownThreads.add(tid);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        thread: {
          id: tid,
          sessionId: tid,
          projectId: null,
          preview: "",
          ephemeral: Boolean(msg.params?.ephemeral),
          modelProvider: "openai",
          createdAt: Math.floor(Date.now() / 1000),
          updatedAt: Math.floor(Date.now() / 1000),
          status: { type: "idle" },
          path: null,
          cwd: msg.params.cwd,
          cliVersion: "0.179.0",
          source: "appServer",
          turns: [],
        },
        model: "gpt-5.4",
        modelProvider: "openai",
        cwd: msg.params.cwd,
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandbox: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
        reasoningEffort: "medium",
      },
    });
  } else if (m === "thread/resume") {
    const tid = msg.params?.threadId;
    if (!knownThreads.has(tid)) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32004, message: "Thread not found on ephemeral remote host: " + tid },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        thread: {
          id: tid,
          sessionId: tid,
          projectId: null,
          preview: "",
          ephemeral: false,
          modelProvider: "openai",
          createdAt: Math.floor(Date.now() / 1000),
          updatedAt: Math.floor(Date.now() / 1000),
          status: { type: "idle" },
          path: null,
          cwd: msg.params.cwd,
          cliVersion: "0.179.0",
          source: "appServer",
          turns: [],
        },
        model: "gpt-5.4",
        modelProvider: "openai",
        cwd: msg.params.cwd,
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandbox: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
        reasoningEffort: "medium",
      },
    });
  } else if (m === "thread/inject_items") {
    const tid = msg.params?.threadId;
    const prev = injectedByThread.get(tid) ?? [];
    injectedByThread.set(tid, [...prev, ...(msg.params?.items ?? [])]);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (m === "turn/start") {
    const turnId = "remote-native-turn-" + (++turnSeq);
    const tid = msg.params.threadId;
    const hasOutputSchema = Boolean(msg.params?.outputSchema);
    const injectedCount = (injectedByThread.get(tid) ?? []).length;
    const replyText = hasOutputSchema
      ? JSON.stringify({ title: "Remote Generated Thread Title" })
      : injectedCount > 0
        ? "Recovered after 107 restart with " + injectedCount + " injected items!"
        : "Hello from remote 107 Codex!";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { turn: { id: turnId, items: [], status: "inProgress", error: null } },
    });
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "turn/started",
        params: { threadId: tid, turn: { id: turnId, items: [], status: "inProgress", error: null } },
      });
      send({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          threadId: tid,
          turnId,
          startedAtMs: Date.now(),
          item: { type: "agentMessage", id: "msg-1", text: "", phase: "final_answer" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId: tid, turnId, itemId: "msg-1", delta: replyText },
      });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId: tid,
          turnId,
          completedAtMs: Date.now(),
          item: {
            type: "agentMessage",
            id: "msg-1",
            text: replyText,
            phase: "final_answer",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: tid,
          turn: { id: turnId, items: [], status: "completed", error: null },
        },
      });
    }, 30);
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
    "utf8",
  );
  if (HostProcess.Platform.defaultValue() === "win32") {
    const cmdPath = NodePath.join(dir, "codex.cmd");
    NodeFS.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = NodePath.join(dir, "codex");
  NodeFS.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, {
    encoding: "utf8",
    mode: 0o755,
  });
  return shPath;
}

import {
  loadRemoteHostRuntime,
  resolveRemoteWorkspaceMcpBridgePath,
} from "./remoteWorkspaceTestHost.ts";

describe("Native T3 RemoteCodexAppServerClient Integration", () => {
  it.live(
    "probes remote host WITHOUT local codex CLI and runs a full native T3 CodexAdapter turn with shared device pool",
    () =>
      Effect.gen(function* () {
        const { DeviceRegistry, RemoteWorkspaceHost } =
          yield* Effect.promise(loadRemoteHostRuntime);
        const dataDir = makeTempDir("t3-native-remote-data-");
        const authDir = makeTempDir("t3-native-remote-auth-");
        const fakeBinDir = makeTempDir("t3-native-remote-bin-");
        const wsDir = makeTempDir("t3-native-remote-ws-");
        NodeFS.writeFileSync(NodePath.join(authDir, "auth.json"), '{"tokens":{}}', "utf8");

        const fakeCodex = createFakeCodexExecutable(fakeBinDir);
        const mcpBridge = resolveRemoteWorkspaceMcpBridgePath();

        const registry = new DeviceRegistry(NodePath.join(dataDir, "devices.json"));
        const paired = registry.pairDevice("school-win11-t3", "School PC B");
        const host = new RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry,
          codexAuthSourceDir: authDir,
          codexExecutable: fakeCodex,
          allowDirectEgress: true,
          mcpBridgeScriptPath: mcpBridge,
        });
        yield* Effect.promise(() => host.start());

        try {
          const settings = decodeCodexSettings({
            enabled: true,
            // Intentionally nonexistent local binary — proves Client B needs ZERO local codex installation!
            binaryPath: "/nonexistent/codex-cli-not-installed",
            remoteWorkspaceUrl: host.url,
            remoteDeviceId: paired.deviceId,
            remotePairingToken: paired.token,
          });
          expect(isRemoteExecution(settings)).toBe(true);

          // 1) Native T3 checkCodexProviderStatus MUST report ready + models purely via remote host!
          const providerDraft = yield* Effect.scoped(
            checkCodexProviderStatus(settings).pipe(Effect.provide(NodeServices.layer)),
          );
          expect(providerDraft.status).toBe("ready");
          expect(providerDraft.version).toBe("0.179.0");
          expect(providerDraft.auth.status).toBe("authenticated");
          expect(providerDraft.models.some((m) => m.slug === "gpt-5.4")).toBe(true);

          // 2) Native T3 11k-line CodexAdapter running end-to-end through RemoteCodexAppServerClient!
          const infraLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
          const serverConfigLayer = Layer.effect(
            ServerConfig,
            makeReplayServerConfig("remote-codex-e2e").pipe(Effect.orDie),
          ).pipe(Layer.provideMerge(infraLayer));
          const baseLayer = Layer.mergeAll(
            ServerSettings.layerTest().pipe(Layer.orDie),
            PortScanner.layerTest,
            CodexSampleUsage.layer,
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ).pipe(
            Layer.provideMerge(serverConfigLayer),
            Layer.provideMerge(AdapterHarness.testLayer()),
          );
          const testLayer = layerAppServerClientFactory.pipe(Layer.provideMerge(baseLayer));

          const turnSummary = yield* Effect.scoped(
            Effect.gen(function* () {
              const clientFactory = yield* CodexAppServerClientFactory;
              const instanceId = ProviderInstanceId.make("codex-remote-107");
              const adapter = yield* CodexAdapter.makeCodexAdapter({
                instanceId,
                settings,
                environment: process.env,
                clientFactory,
                digest: yield* Digest.Digest,
                fileSystem: yield* FileSystem.FileSystem,
                idAllocator: yield* IdAllocator.IdAllocatorV2,
                serverConfig: yield* ServerConfig,
                sampleUsage: yield* CodexSampleUsage.CodexSampleUsage,
              });

              const adapterCaps = yield* adapter.getCapabilities();
              expect(adapterCaps.sessions.supportsMultipleProviderThreadsPerSession).toBe(false);
              expect(adapterCaps.sessions.supportsRuntimeModeSwitchInSession).toBe(false);

              const wsDirB = makeTempDir("t3-native-remote-ws-B-");
              const policy = yield* decodeRuntimePolicy({
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: wsDir,
              });
              const policyB = yield* decodeRuntimePolicy({
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: wsDirB,
              });

              const modelSelection = { instanceId, model: "gpt-5.4" };

              // Open TWO concurrent sessions for TWO DIFFERENT projects on the SAME deviceId (P0-01!)
              const sessionA = yield* adapter.openSession({
                threadId: ThreadId.make("t3-thr-A"),
                providerSessionId: ProviderSessionId.make("t3-sess-A"),
                runtimePolicy: policy,
                modelSelection,
              });
              const sessionB = yield* adapter.openSession({
                threadId: ThreadId.make("t3-thr-B"),
                providerSessionId: ProviderSessionId.make("t3-sess-B"),
                runtimePolicy: policyB,
                modelSelection,
              });
              expect(
                sessionA.providerSession.capabilities.sessions
                  .supportsMultipleProviderThreadsPerSession,
              ).toBe(false);
              expect(
                sessionB.providerSession.capabilities.sessions.supportsRuntimeModeSwitchInSession,
              ).toBe(false);

              const collected: Array<ProviderAdapter.ProviderAdapterEvent> = [];
              const collector = yield* sessionA.events.pipe(
                Stream.takeUntil((ev) => ev.type === "turn.terminal"),
                Stream.runForEach((ev) =>
                  Effect.sync(() => {
                    collected.push(ev);
                  }),
                ),
                Effect.forkScoped,
              );

              const startedThread = yield* sessionA.ensureThread({
                threadId: ThreadId.make("t3-thr-A"),
                runtimePolicy: policy,
                modelSelection,
              });
              // Verify second concurrent session on same device also starts thread cleanly!
              const startedThreadB = yield* sessionB.ensureThread({
                threadId: ThreadId.make("t3-thr-B"),
                runtimePolicy: policy,
                modelSelection,
              });

              const appThread = {
                id: ThreadId.make("t3-thr-A"),
                projectId: "proj-1" as OrchestrationV2AppThread["projectId"],
                title: "Remote Workspace Test",
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              } as unknown as OrchestrationV2AppThread;

              yield* sessionA.startTurn({
                appThread,
                threadId: ThreadId.make("t3-thr-A"),
                runId: RunId.make("run-1"),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make("attempt-1"),
                rootNodeId: NodeId.make("node-root-1"),
                providerThread: startedThread,
                runtimePolicy: policy,
                modelSelection,
                message: {
                  messageId: MessageId.make("msg-user-1"),
                  text: "Say hello from remote 107",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                  scheduledTaskId: undefined,
                  senderThreadId: undefined,
                },
              });

              yield* Fiber.join(collector);
              return {
                threadAId: startedThread.nativeThreadRef?.nativeId,
                threadBId: startedThreadB.nativeThreadRef?.nativeId,
                eventTypes: collected.map((e) => e.type),
                terminal: collected.find((e) => e.type === "turn.terminal"),
                messages: collected.filter((e) => e.type === "message.updated"),
              };
            }).pipe(Effect.provide(testLayer)),
          );

          expect(turnSummary.threadAId).toMatch(/^remote-native-thr-\d+-1$/);
          expect(turnSummary.threadBId).toMatch(/^remote-native-thr-\d+-1$/);
          expect(turnSummary.threadAId).not.toBe(turnSummary.threadBId);
          expect(turnSummary.eventTypes).toContain("provider_turn.updated");
          expect(turnSummary.eventTypes).toContain("turn.terminal");
          expect(turnSummary.terminal?.type).toBe("turn.terminal");
          expect(JSON.stringify(turnSummary.messages)).toContain("Hello from remote 107 Codex!");
        } finally {
          yield* Effect.promise(() => host.stop());
        }
      }),
  );

  it("P0-05: 20 concurrent first-time acquires on the same device pool key create EXACTLY ONE RemoteWorkspaceClient", async () => {
    const started = Promise.withResolvers<void>();
    const connected = Promise.withResolvers<void>();
    let createdCount = 0;
    let connectCount = 0;
    class FakePooledClient {
      isConnected = false;
      remoteHostName = "fake-107";
      constructor() {
        createdCount += 1;
      }
      async connect() {
        connectCount += 1;
        started.resolve();
        await connected.promise;
        this.isConnected = true;
        return { hostName: "fake-107", capabilities: { platform: "linux" } };
      }
      async openCodexProxy() {
        throw new Error("not used");
      }
      async disconnect() {
        this.isConnected = false;
      }
    }

    const fakeLoader = async () => {
      return { RemoteWorkspaceClient: FakePooledClient as never };
    };

    const cfg = {
      serverUrl: "ws://127.0.0.1:19999/ws",
      deviceId: "concurrent-device",
      token: "t3rw_race_token",
    };

    const runtime = makeRemoteWorkspaceRuntime(undefined, fakeLoader);
    const acquiring = Promise.all(Array.from({ length: 20 }, () => runtime.acquire(cfg)));
    await started.promise;
    connected.resolve();
    const acquired = await acquiring;
    expect(createdCount).toBe(1);
    const firstEntry = acquired[0]!.entry;
    expect(acquired.every((a) => a.entry === firstEntry)).toBe(true);
    expect(firstEntry.refCount).toBe(20);
    expect(connectCount).toBe(1);

    for (const a of acquired) a.release();
    expect(firstEntry.refCount).toBe(0);
    await runtime.close();
  });

  it("shuts down while the remote module is loading without constructing a client", async () => {
    const loading = Promise.withResolvers<void>();
    let clients = 0;
    const runtime = makeRemoteWorkspaceRuntime(undefined, async () => {
      await loading.promise;
      class Client {
        readonly isConnected = false;
        constructor() {
          clients++;
        }
      }
      return { RemoteWorkspaceClient: Client as never };
    });
    const opening = runtime.acquire({
      serverUrl: "wss://host.example/ws",
      deviceId: "test",
      token: "test",
    });
    const closed = runtime.close();
    expect(runtime.close()).toBe(closed);
    await closed;
    loading.resolve();
    await expect(opening).rejects.toThrow("closed");
    expect(clients).toBe(0);
  });

  it("disconnects a transport that finished connecting after shutdown", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let connected = false;
    class Client {
      get isConnected() {
        return connected;
      }
      async connect() {
        started.resolve();
        await finish.promise;
        connected = true;
      }
      async disconnect() {
        connected = false;
      }
    }
    const runtime = makeRemoteWorkspaceRuntime(undefined, async () => ({
      RemoteWorkspaceClient: Client as never,
    }));
    const opening = runtime.acquire({
      serverUrl: "wss://host.example/ws",
      deviceId: "test",
      token: "test",
    });
    await started.promise;
    await runtime.close();
    finish.resolve();
    await expect(opening).rejects.toThrow("expired");
    expect(connected).toBe(false);
  });

  it.effect(
    "closes a proxy acquired after interruption exactly once before outer scope disposal",
    () =>
      Effect.gen(function* () {
        const opening = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const ready = Promise.withResolvers<string>();
        const closed: string[] = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const fiber = yield* acquireRemoteResource(
              () => {
                opening.resolve();
                return ready.promise;
              },
              (proxy) => {
                closed.push(proxy);
                release.resolve();
              },
              String,
            ).pipe(Effect.forkScoped);
            yield* Effect.promise(() => opening.promise);
            yield* Fiber.interrupt(fiber);
            ready.resolve("late");
            yield* Effect.promise(() => release.promise);
            expect(closed).toEqual(["late"]);
          }),
        );
        expect(closed).toEqual(["late"]);
      }),
  );

  it.live(
    "P1-03: remote CodexTextGeneration generates thread titles via Remote Host with ZERO local codex CLI",
    () =>
      Effect.gen(function* () {
        const { DeviceRegistry, RemoteWorkspaceHost } =
          yield* Effect.promise(loadRemoteHostRuntime);
        const dataDir = makeTempDir("t3-remote-textgen-data-");
        const authDir = makeTempDir("t3-remote-textgen-auth-");
        const fakeBinDir = makeTempDir("t3-remote-textgen-bin-");
        const wsDir = makeTempDir("t3-remote-textgen-ws-");
        NodeFS.writeFileSync(NodePath.join(authDir, "auth.json"), '{"tokens":{}}', "utf8");

        const fakeCodex = createFakeCodexExecutable(fakeBinDir);
        const mcpBridge = resolveRemoteWorkspaceMcpBridgePath();

        const registry = new DeviceRegistry(NodePath.join(dataDir, "devices.json"));
        const paired = registry.pairDevice("school-textgen-dev", "School PC TextGen");
        const host = new RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry,
          codexAuthSourceDir: authDir,
          codexExecutable: fakeCodex,
          allowDirectEgress: true,
          mcpBridgeScriptPath: mcpBridge,
        });
        yield* Effect.promise(() => host.start());

        try {
          const settings = decodeCodexSettings({
            enabled: true,
            binaryPath: "/nonexistent/codex-not-installed",
            remoteWorkspaceUrl: host.url,
            remoteDeviceId: paired.deviceId,
            remotePairingToken: paired.token,
          });

          const layer = ServerConfig.layerTest(wsDir, { prefix: "t3-remote-tg-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          );

          const generated = yield* Effect.gen(function* () {
            const textGen = yield* makeCodexTextGeneration(settings, process.env);
            return yield* textGen.generateThreadTitle({
              cwd: wsDir,
              message: "Help me refactor the remote workspace bridge",
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex-remote"),
                model: "gpt-5.4",
              },
            });
          }).pipe(Effect.provide(layer));

          expect(generated.title).toBe("Remote Generated Thread Title");
        } finally {
          yield* Effect.promise(() => host.stop());
        }
      }),
  );

  it.live(
    "P1-02: cold recovery after remote host restart wipes ephemeral rollout and recovers via thread/inject_items",
    () =>
      Effect.gen(function* () {
        const { DeviceRegistry, RemoteWorkspaceHost } =
          yield* Effect.promise(loadRemoteHostRuntime);
        const dataDir = makeTempDir("t3-cold-rec-data-");
        const authDir = makeTempDir("t3-cold-rec-auth-");
        const fakeBinDir = makeTempDir("t3-cold-rec-bin-");
        const wsDir = makeTempDir("t3-cold-rec-ws-");
        NodeFS.writeFileSync(NodePath.join(authDir, "auth.json"), '{"tokens":{}}', "utf8");

        const fakeCodex = createFakeCodexExecutable(fakeBinDir);
        const mcpBridge = resolveRemoteWorkspaceMcpBridgePath();

        const registry = new DeviceRegistry(NodePath.join(dataDir, "devices.json"));
        const paired = registry.pairDevice("school-coldrec-dev", "School PC ColdRec");

        // 1) Start Host 1 and run initial turn
        const host1 = new RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry,
          codexAuthSourceDir: authDir,
          codexExecutable: fakeCodex,
          allowDirectEgress: true,
          mcpBridgeScriptPath: mcpBridge,
        });
        yield* Effect.promise(() => host1.start());

        let firstNativeThreadId = "";
        try {
          const settings1 = decodeCodexSettings({
            enabled: true,
            binaryPath: "/nonexistent/codex",
            remoteWorkspaceUrl: host1.url,
            remoteDeviceId: paired.deviceId,
            remotePairingToken: paired.token,
          });
          firstNativeThreadId = yield* Effect.scoped(
            Effect.gen(function* () {
              const { client } = yield* withRemoteCodexAppServerClient(settings1, wsDir);
              const started = yield* client.request("thread/start", {
                cwd: wsDir,
                approvalPolicy: "on-request",
                sandbox: "read-only",
              });
              return started.thread.id;
            }),
          );
          expect(firstNativeThreadId).toMatch(/^remote-native-thr-/);
        } finally {
          // Simulate remote host reboot / idle reaper wiping /tmp/t3-rw-sessions!
          yield* Effect.promise(() => host1.stop());
        }

        // 2) Start Host 2 (completely fresh ephemeral state)
        const host2 = new RemoteWorkspaceHost({
          host: "127.0.0.1",
          port: 0,
          dataDir,
          registry,
          codexAuthSourceDir: authDir,
          codexExecutable: fakeCodex,
          allowDirectEgress: true,
          mcpBridgeScriptPath: mcpBridge,
        });
        yield* Effect.promise(() => host2.start());

        try {
          const settings2 = decodeCodexSettings({
            enabled: true,
            binaryPath: "/nonexistent/codex",
            remoteWorkspaceUrl: host2.url,
            remoteDeviceId: paired.deviceId,
            remotePairingToken: paired.token,
          });
          const recovery = yield* Effect.scoped(
            Effect.gen(function* () {
              const { client } = yield* withRemoteCodexAppServerClient(settings2, wsDir);
              // Attempting thread/resume for the pre-reboot ID MUST fail cleanly (not hang)
              const resumeErr = yield* client
                .request("thread/resume", {
                  threadId: firstNativeThreadId,
                  cwd: wsDir,
                  approvalPolicy: "on-request",
                  sandbox: "read-only",
                })
                .pipe(
                  Effect.as(null),
                  Effect.catch((err) => Effect.succeed(String(err.message ?? err))),
                );

              // Cold recovery: open fresh thread + inject prior transcript items via thread/inject_items
              const fresh = yield* client.request("thread/start", {
                cwd: wsDir,
                approvalPolicy: "on-request",
                sandbox: "read-only",
              });
              yield* client.request("thread/inject_items", {
                threadId: fresh.thread.id,
                items: [
                  {
                    type: "userMessage",
                    content: [{ type: "text", text: "Prior user message before 107 reboot" }],
                  },
                  {
                    type: "agentMessage",
                    text: "Prior assistant reply before 107 reboot",
                  },
                ],
              });
              let completedReply = "";
              const done = yield* Deferred.make<void>();
              yield* client.handleServerNotification("item/completed", (payload) =>
                Effect.sync(() => {
                  if (payload.item.type === "agentMessage") completedReply = payload.item.text;
                }),
              );
              yield* client.handleServerNotification("turn/completed", () =>
                Deferred.succeed(done, undefined).pipe(Effect.asVoid),
              );
              yield* client.request("turn/start", {
                threadId: fresh.thread.id,
                input: [{ type: "text", text: "Continue after reboot", text_elements: [] }],
              });
              yield* Deferred.await(done);
              return { resumeErr, freshThreadId: fresh.thread.id, completedReply };
            }),
          );

          expect(recovery.resumeErr).toContain("Thread not found");
          expect(recovery.freshThreadId).not.toBe(firstNativeThreadId);
          expect(recovery.completedReply).toContain(
            "Recovered after 107 restart with 2 injected items!",
          );
        } finally {
          yield* Effect.promise(() => host2.stop());
        }
      }),
  );
});
