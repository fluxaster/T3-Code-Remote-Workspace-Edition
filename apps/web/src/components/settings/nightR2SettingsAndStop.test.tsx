// oxlint-disable-next-line t3code/no-dom-test-environment -- This combined Node settings service and React DOM regression must run in the unit project.
// @vitest-environment jsdom
import {
  ClientServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type RemoteLocalMcpServerConfig,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
  ServerSettingsUpdateResult,
} from "@t3tools/contracts";
import {
  sharedStopIntentStore,
  stopIntentKey,
} from "@t3tools/client-runtime/state/stop-intent-store";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { it } from "@effect/vitest";
import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "../../../../server/src/config.ts";
import * as ServerSecretStore from "../../../../server/src/auth/ServerSecretStore.ts";
import * as ManagedPolicy from "../../../../server/src/policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../../../../server/src/persistence/Sqlite.ts";
import { resolveAutoBackupRemoteSyncTarget } from "../../../../server/src/remoteSync/RemoteSyncService.ts";
// oxlint-disable-next-line t3code/require-disposable-render -- The browser renderer needs Playwright. mount disposes the unit project's React root.
import { act, type ReactNode } from "react";
// oxlint-disable-next-line t3code/require-disposable-render -- The Node service and DOM share this disposable root.
import { createRoot } from "react-dom/client";
import { describe, expect, vi } from "vite-plus/test";
import * as Settings from "../../../../server/src/serverSettings.ts";
import {
  CollapsedComposerStopAction,
  ComposerPrimaryActions,
} from "../chat/ComposerPrimaryActions";
import { RemoteWorkspaceHostSection } from "./RemoteWorkspaceHostSection";
import { enqueueLocalMcpChange } from "./RemoteWorkspaceHostSection.logic";
import {
  clearProviderInstanceSaveLane,
  diffProviderInstancePatch,
  enqueueProviderInstancePatchDetailed,
  reconcileProviderInstanceServerSnapshot,
} from "./providerInstanceSaveQueue";

import * as RemoteHttp from "../../state/remoteSyncHttp";

const environmentId = EnvironmentId.make("t4");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");

function mount() {
  // oxlint-disable-next-line t3code/require-disposable-render -- Scoped to the disposable DOM fixture.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  return {
    container,
    show: (node: ReactNode) => act(async () => root.render(node)),
    [Symbol.dispose]() {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    },
  };
}

describe("stop intent", () => {
  it.each(["resume", "send", "collapsed"])("guards %s when activeRunId clears", async (mode) => {
    using screen = mount();
    vi.useFakeTimers();
    const onInterrupt = vi.fn();
    const replace = vi.fn();
    const view = (runId: string | null) => {
      const props = {
        environmentId,
        threadId: mode,
        runId,
        canInterrupt: runId !== null,
        canOperateThread: true,
        hasSendableContent: mode === "send" && !runId,
        isEditingQueuedMessage: false,
        onInterrupt,
      };
      return mode === "collapsed" ? (
        <CollapsedComposerStopAction {...props}>
          <button type="button" onClick={replace}>
            Send
          </button>
        </CollapsedComposerStopAction>
      ) : (
        <ComposerPrimaryActions
          {...props}
          compact
          pendingAction={null}
          isRunning={!!runId}
          canResume={!runId}
          isSendBusy={false}
          sendDisabledReason={null}
          isEnvironmentUnavailable={false}
          isPreparingWorktree={false}
          onPreviousPendingQuestion={vi.fn()}
          onResume={replace}
          onSubmitMessage={replace}
        />
      );
    };
    const click = () => act(() => screen.container.querySelector("button")!.click());
    const key = stopIntentKey(environmentId, mode, "one");
    await screen.show(view("one"));
    click();
    expect(sharedStopIntentStore.read(key)?.phase).toBe("pending");
    await screen.show(view(null));
    expect(sharedStopIntentStore.read(key)?.phase).toBe("landed");
    act(() => vi.advanceTimersByTime(65));
    click();
    act(() => vi.advanceTimersByTime(434));
    click();
    expect(replace).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    click();
    expect(replace).toHaveBeenCalledOnce();
    expect(sharedStopIntentStore.read(key)).toBeNull();
    await screen.show(view("two"));
    click();
    await screen.show(view(null));
    await screen.show(view("three"));
    expect(sharedStopIntentStore.read(stopIntentKey(environmentId, mode, null))).toBeNull();
    click();
    expect(onInterrupt).toHaveBeenCalledTimes(3);
    await screen.show(view(null));
    act(() => vi.advanceTimersByTime(500));
  });
});

const decodePatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);
const encodeResult = Schema.encodeSync(ServerSettingsUpdateResult);
const decodeResult = Schema.decodeUnknownSync(ServerSettingsUpdateResult);
function snapshot(settings: ServerSettings) {
  const result = Settings.redactServerSettingsForClient(settings, { secretReferences: true });
  return decodeResult(JSON.parse(JSON.stringify(encodeResult({ ...result, sparseWire: true }))));
}

function mcp(id: string): RemoteLocalMcpServerConfig {
  return {
    id,
    slug: id,
    name: id,
    enabled: true,
    transport: "stdio",
    command: "fixture",
    engines: ["codex"],
  };
}

const settingsLayer = Settings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerConfig.layerTest(import.meta.dirname, { prefix: "t4-settings-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const hostUrl = "wss://host.test/ws";
const remoteConfig = {
  remoteExecutionMode: "remote",
  remoteWorkspaceUrl: hostUrl,
  remoteDeviceId: "",
  remotePairingToken: "t3sk_fixture_1234567890abcdef",
};
const binding = {
  remoteCloudAutoBackupEnabled: true,
  remoteCloudAutoBackupTargetInstanceId: instanceId,
  remoteCloudAutoBackupTargetHostUrl: hostUrl,
};

it.layer(settingsLayer)("atomic settings writes", (it) => {
  it.effect(
    "preserves a disable and rename from independent windows, then an external usage edit between queued writes",
    () =>
      Effect.gen(function* () {
        const service = yield* Settings.ServerSettingsService;
        const original = { driver, enabled: true, config: { keep: true } };
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: original,
        });
        const submit = (laneKey: string, next: ProviderInstanceConfig) => {
          const patch = diffProviderInstancePatch(original, next);
          const request = Promise.withResolvers<ServerSettingsPatch>();
          const reply = Promise.withResolvers<ServerSettings>();
          const outcome = enqueueProviderInstancePatchDetailed({
            laneKey,
            serverInstance: original,
            patch,
            execute: async (_previous, _submitted, changes) => {
              request.resolve(
                decodePatch(
                  JSON.parse(
                    JSON.stringify({ providerInstancePatch: { driver, instanceId, ...changes } }),
                  ),
                ),
              );
              const saved = await reply.promise;
              return { ok: true, confirmedInstance: saved.providerInstances[instanceId] };
            },
          });
          return {
            commit: Effect.promise(() => request.promise).pipe(
              Effect.flatMap((input) => service.updateSettings(input)),
              Effect.map(snapshot),
            ),
            acknowledge: (saved: ServerSettings) => {
              reply.resolve(saved);
              return Effect.promise(() => outcome);
            },
          };
        };
        const disable = submit("window-a", { ...original, enabled: false });
        const rename = submit("window-b", { ...original, displayName: "Renamed" });
        const [first, second] = yield* Effect.all([disable.commit, rename.commit], {
          concurrency: 2,
        });
        expect(first.settingsCommit!.revision).not.toBe(second.settingsCommit!.revision);
        expect(yield* disable.acknowledge(first)).toBe("saved");
        expect(yield* rename.acknowledge(second)).toBe("saved");
        expect((yield* service.getSettings).providerInstances[instanceId]).toMatchObject({
          enabled: false,
          displayName: "Renamed",
        });
        const name = submit("window-b", { ...original, displayName: "Updated" });
        const compact = submit("window-b", {
          ...original,
          config: { keep: true, compactBeforeSendTokens: 32000 },
        });
        const committed = yield* name.commit;
        const external = yield* service.updateProviderInstanceWithCurrent(
          instanceId,
          (current) => ({
            kind: "upsert",
            instance: { ...current.providerInstances[instanceId]!, usageAccess: "denied" },
          }),
        );
        reconcileProviderInstanceServerSnapshot(
          "window-b",
          external.settings.providerInstances[instanceId]!,
        );
        expect(yield* name.acknowledge(committed)).toBe("saved");
        expect(yield* compact.acknowledge(yield* compact.commit)).toBe("saved");
        expect((yield* service.getSettings).providerInstances[instanceId]).toMatchObject({
          enabled: false,
          displayName: "Updated",
          usageAccess: "denied",
          config: { keep: true, compactBeforeSendTokens: 32000 },
        });
        clearProviderInstanceSaveLane("window-a");
        clearProviderInstanceSaveLane("window-b");
      }),
  );

  it.effect("round trips the saved API key and resolves the scheduler target after binding", () =>
    Effect.gen(function* () {
      const service = yield* Settings.ServerSettingsService;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const configured = yield* service.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: { driver, enabled: true, config: remoteConfig },
      });
      expect(snapshot(configured).remoteBackupStatus?.targets[instanceId]).toBe("ready");
      const legacy = { ...configured, remoteCloudAutoBackupEnabled: true };
      expect(resolveAutoBackupRemoteSyncTarget(legacy, stateDir)).toBeNull();
      expect(snapshot(legacy).remoteBackupStatus?.binding).toBe("incomplete_binding");
      const saved = yield* service.updateSettings(binding);
      expect(snapshot(saved).remoteBackupStatus?.binding).toBe("ready");
      expect(resolveAutoBackupRemoteSyncTarget(saved, stateDir)?.wsUrl).toBe(hostUrl);
    }),
  );

  it.effect(
    "deletes A and disables B from independent MCP windows, then edits and imports by id",
    () =>
      Effect.gen(function* () {
        const service = yield* Settings.ServerSettingsService;
        yield* service.updateSettings({ remoteLocalMcpServers: [mcp("a"), mcp("b")] });
        const commit = (localMcpChange: NonNullable<ServerSettingsPatch["localMcpChange"]>) =>
          service
            .updateSettings(decodePatch({ localMcpChange }))
            .pipe(Effect.map((saved) => snapshot(saved).settingsCommit!.localMcpCountDelta));
        const counts = yield* Effect.all(
          [
            commit({ type: "remove", id: "a" }),
            commit({ type: "toggle", id: "b", enabled: false }),
          ],
          { concurrency: 2 },
        );
        expect(counts).toEqual([-1, 0]);
        expect((yield* service.getSettings).remoteLocalMcpServers).toEqual([
          { ...mcp("b"), enabled: false },
        ]);
        yield* commit({ type: "update", id: "b", fields: { name: "edited" } });
        expect(yield* commit({ type: "import", servers: [mcp("b"), mcp("c")] })).toBe(1);
        expect((yield* service.getSettings).remoteLocalMcpServers).toEqual([
          { ...mcp("b"), name: "edited", enabled: false },
          mcp("c"),
        ]);
      }),
  );
});

it("serializes shared MCP acknowledgements per environment and releases the lane after failure", async () => {
  const gate = Promise.withResolvers<number>();
  const edit = { type: "remove" as const, id: "a" };
  const second = vi.fn(async () => 0);
  const first = enqueueLocalMcpChange("one", edit, () => gate.promise);
  const next = enqueueLocalMcpChange("one", edit, second);
  expect(await enqueueLocalMcpChange("two", edit, async () => -1)).toBe(-1);
  expect(second).not.toHaveBeenCalled();
  gate.reject(new Error("offline"));
  await expect(first).rejects.toThrow("offline");
  expect(await next).toBe(0);
});

it("enables API key backups without a device id and offers rebinding for a paused single Host", async () => {
  using screen = mount();
  using _http = vi
    .spyOn(RemoteHttp, "callEnvironmentRemoteSyncApi")
    .mockResolvedValue({ enabled: true });
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [instanceId]: { driver, enabled: true, config: remoteConfig } },
  };
  const update = vi.fn();
  const render = async (source: ServerSettings) => {
    const client = snapshot(source);
    expect(JSON.stringify(client)).not.toContain(remoteConfig.remotePairingToken);
    await screen.show(
      <RemoteWorkspaceHostSection
        environmentId={environmentId}
        providerInstances={client.providerInstances}
        serverProviders={[]}
        filesystemScope={client.remoteWorkspaceFilesystemScope}
        remoteBackupStatus={client.remoteBackupStatus}
        localMcpServers={[]}
        autoBackupEnabled={client.remoteCloudAutoBackupEnabled}
        autoBackupIntervalMinutes={60}
        autoBackupKeepCount={5}
        autoBackupTargetInstanceId={client.remoteCloudAutoBackupTargetInstanceId}
        autoBackupTargetHostUrl={client.remoteCloudAutoBackupTargetHostUrl}
        supportsRemoteCloudBackupTargetBinding
        readOnly={false}
        canManageProviders
        onApplyInstancePatch={async () => "saved"}
        onUpdateFilesystemScope={vi.fn()}
        onUpdateAutoBackup={update}
        onRefreshProviders={vi.fn(async () => {})}
      />,
    );
    return client.remoteBackupStatus;
  };
  expect((await render(settings))?.targets[instanceId]).toBe("ready");
  const toggle = screen.container.querySelector<HTMLElement>(
    '[aria-label="Enable automatic cloud backup"]',
  )!;
  act(() => toggle.click());
  expect(update).toHaveBeenCalledWith(binding);
  expect((await render({ ...settings, ...binding }))?.binding).toBe("ready");
  expect(screen.container.textContent).not.toContain("Automatic cloud backup is paused");
  const legacy = { ...settings, remoteCloudAutoBackupEnabled: true };
  expect(Settings.resolveAutoBackupTarget(legacy).status).toBe("incomplete_binding");
  expect((await render(legacy))?.binding).toBe("incomplete_binding");
  expect(screen.container.textContent).toContain("Automatic cloud backup is paused");
  const rebind = Array.from(screen.container.querySelectorAll("button")).find(
    (button) => button.textContent === "Bind to current Host",
  );
  act(() => rebind!.click());
  expect(update).toHaveBeenCalledTimes(2);
  expect(update).toHaveBeenLastCalledWith(binding);
});

it("keeps transient non-ready engine states neutral while awaiting a delayed onRefreshProviders promise", async () => {
  using screen = mount();
  using _http = vi
    .spyOn(RemoteHttp, "callEnvironmentRemoteSyncApi")
    .mockResolvedValue({ enabled: true });
  const envId = EnvironmentId.make("env-delayed-refresh");
  const codexId = ProviderInstanceId.make("codex");
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const agyId = ProviderInstanceId.make("antigravity");
  const codexDriver = ProviderDriverKind.make("codex");
  const claudeDriver = ProviderDriverKind.make("claudeAgent");
  const agyDriver = ProviderDriverKind.make("antigravity");
  const cfg = {
    remoteWorkspaceEnabled: true,
    remoteWorkspaceUrl: "https://host.example.com:52018",
    remotePairingToken: "t3sk_delayed_refresh_secret",
    remoteDeviceId: "",
  };
  const refreshStarted = Promise.withResolvers<void>();
  const refreshDeferred = Promise.withResolvers<void>();
  const onRefreshProviders = vi.fn(() => {
    refreshStarted.resolve();
    return refreshDeferred.promise;
  });
  const now = "2026-12-28T20:40:00.000Z";
  const serverProviders = [
    {
      driver: "claudeAgent",
      instanceId: claudeId,
      enabled: true,
      installed: false,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      checkedAt: now,
      models: [],
      slashCommands: [],
      skills: [],
    },
    {
      driver: "antigravity",
      instanceId: agyId,
      enabled: true,
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      checkedAt: now,
      models: [],
      slashCommands: [],
      skills: [],
    },
  ] as unknown as readonly ServerProvider[];

  await screen.show(
    <RemoteWorkspaceHostSection
      environmentId={envId}
      providerInstances={{
        [codexId]: {
          driver: codexDriver,
          enabled: true,
          config: { ...cfg, remoteWorkspaceEnabled: false },
        },
        [claudeId]: { driver: claudeDriver, enabled: true, config: cfg },
        [agyId]: { driver: agyDriver, enabled: true, config: cfg },
      }}
      serverProviders={serverProviders}
      filesystemScope="follow-runtime-mode"
      localMcpServers={[]}
      autoBackupEnabled={false}
      autoBackupIntervalMinutes={60}
      autoBackupKeepCount={5}
      readOnly={false}
      canManageProviders
      onApplyInstancePatch={async () => "saved"}
      onUpdateFilesystemScope={vi.fn()}
      onUpdateAutoBackup={vi.fn()}
      onRefreshProviders={onRefreshProviders}
    />,
  );

  // Toggle the first remote engine switch (Codex) so Connect & Apply is dirty and enabled.
  const codexSwitch = screen.container.querySelector<HTMLElement>('[role="switch"]')!;
  await act(async () => {
    codexSwitch.click();
  });
  const connectBtn = Array.from(screen.container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Connect & Apply"),
  )!;
  expect(connectBtn.disabled).toBe(false);
  await act(async () => {
    connectBtn.click();
    await refreshStarted.promise;
  });

  expect(onRefreshProviders).toHaveBeenCalledTimes(1);
  // While the refresh promise is still pending, neither Unavailable nor Needs attention may flash.
  expect(screen.container.textContent).not.toContain("Unavailable");
  expect(screen.container.textContent).not.toContain("Needs attention");
  expect(screen.container.textContent).not.toContain("Needs sign-in");
  expect(screen.container.textContent).toContain("Checking");

  await act(async () => {
    refreshDeferred.resolve();
    await refreshDeferred.promise;
  });
  // After refresh settles, real error status is revealed honestly.
  expect(screen.container.textContent).toContain("Unavailable");
});
