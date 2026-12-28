/* oxlint-disable effecttsgo/node-builtin-import -- The SDK needs a synchronous workspace directory check before spawning. */
import * as NodeFS from "node:fs";
import { CODEX_DRIVER_KIND, parseAutoCompactWindow } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as CodexClient from "effect-codex-app-server/client";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { makeCodexAppServerProtocolLogger } from "../../remote/codexProtocolLogger.ts";
import { makeRemoteCodexStdio } from "../../remote/codexRemoteTransport.ts";
import { resolveRemoteWorkspaceConfig } from "../../remote/remoteWorkspaceConfig.ts";
import {
  logRemoteHookTruncation,
  acquireRemoteResource,
  makeScopedRemoteWorkspaceRuntime,
  mapT3RuntimeMode,
} from "../../remote/remoteWorkspaceRuntime.ts";
import type {
  CodexAppServerClientFactoryShape,
  CodexAppServerClientOpenInput,
} from "./CodexAdapterSupport.ts";

export const openRemoteCodexAppServerClient: (
  input: CodexAppServerClientOpenInput,
) => Effect.Effect<
  Effect.Success<ReturnType<CodexAppServerClientFactoryShape["open"]>>,
  ProviderAdapter.ProviderAdapterOpenSessionError,
  Scope.Scope | ProviderEventLoggers.ProviderEventLoggers
> = Effect.fn("RemoteCodexAdapter.open")(function* (input: CodexAppServerClientOpenInput) {
  const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
  const runtime = input.remoteWorkspace ?? (yield* makeScopedRemoteWorkspaceRuntime(undefined));

  const primaryDir = input.runtimePolicy.cwd?.trim() || process.cwd();
  const extraRoots: Array<{ id: string; dir: string; readOnly?: boolean }> = (
    input.runtimePolicy.workspace?.extraRoots ?? []
  ).map((dir, index) => ({
    id: `@extra${index}`,
    dir,
    readOnly: false,
  }));
  const allowedAttachmentDirs = input.attachmentsDir ? [input.attachmentsDir] : [];
  const onError = (cause: unknown) =>
    new ProviderAdapter.ProviderAdapterOpenSessionError({
      driver: CODEX_DRIVER_KIND,
      providerSessionId: input.providerSessionId,
      cause,
    });
  if (input.attachmentsDir) {
    const dir = input.attachmentsDir;
    yield* Effect.try({ try: () => NodeFS.mkdirSync(dir, { recursive: true }), catch: onError });
    extraRoots.push({ id: "@attachments", dir, readOnly: true });
  }
  const cfg = yield* Effect.try({
    try: () => resolveRemoteWorkspaceConfig(input.settings, "Codex", runtime.stateDir),
    catch: onError,
  });
  const pooled = yield* runtime.acquireScoped(cfg, onError);
  const proxy = yield* acquireRemoteResource(
    async () => {
      const { discoverLocalSkillsForEngine, discoverLocalHooksForEngine } =
        await import("@t3tools/remote-workspace/client");
      const accountId = input.settings.remoteAccountId?.trim() || undefined;
      const autoCompactWindow =
        parseAutoCompactWindow(input.settings.autoCompactWindow) ?? undefined;
      const localMcpTargets = runtime.getActiveLocalMcpTargetsForDriver("codex");
      const localSkills =
        input.settings.remoteSyncLocalSkills !== false
          ? discoverLocalSkillsForEngine("codex", {
              cwd: primaryDir,
              customHome: input.settings.homePath,
              customSkillsDir: input.settings.remoteLocalSkillsPath,
            })
          : [];
      const localHooks =
        input.settings.remoteBridgeLocalHooks === true
          ? discoverLocalHooksForEngine("codex", {
              cwd: primaryDir,
              customHome: input.settings.homePath,
            })
          : undefined;
      logRemoteHookTruncation("Codex", localHooks?.stats);
      return pooled.entry.client.openCodexProxy({
        threadId: String(input.threadId),
        primaryDir,
        extraRoots,
        ...(accountId ? { accountId } : {}),
        runtimeMode: mapT3RuntimeMode(input.runtimePolicy.runtimeMode),
        filesystemScope: runtime.getActiveRemoteFilesystemScope(),
        ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
        allowedAttachmentDirs,
        ...(Object.keys(localMcpTargets).length > 0 ? { localMcpTargets } : {}),
        ...(localSkills.length > 0 ? { localSkills } : {}),
        ...(localHooks && localHooks.descriptors.length > 0 ? { localHooks } : {}),
      });
    },
    (opened) => opened.close(false),
    onError,
  );
  const { stdio, terminationError } = yield* makeRemoteCodexStdio(proxy, {
    registerApprovalHandler: (handler) => pooled.registerApproval(String(input.threadId), handler),
  });

  const protocolLogger = makeCodexAppServerProtocolLogger({
    nativeEventLogger,
    providerSessionId: input.providerSessionId,
  });
  const clientOptions: CodexClient.CodexAppServerClientOptions =
    protocolLogger === undefined
      ? {}
      : {
          logIncoming: true,
          logOutgoing: true,
          logger: protocolLogger,
        };

  return yield* CodexClient.make(stdio, clientOptions, terminationError);
});
