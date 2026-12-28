import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  ProjectId,
  ThreadId,
  type DesktopEnvironmentBootstrap,
  type DesktopWslState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { desktopLocalConnectionId } from "~/connection/desktopLocal";
import { moveDraftToProject } from "~/lib/moveDraftToProject";

import {
  canUseNativeProjectFolderPicker,
  executePickAndAddProject,
  resolvePickedFolderPath,
  type PickedFolderEnvironmentCandidate,
} from "./usePickAndAddProject";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const ENV_WSL = EnvironmentId.make("env-wsl");

function makeDesktopEnvironments(): ReadonlyArray<PickedFolderEnvironmentCandidate> {
  return [
    {
      environmentId: ENV_LOCAL,
      entry: {
        target: new PrimaryConnectionTarget({
          environmentId: ENV_LOCAL,
          label: "Local",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        }),
      },
      displayUrl: "http://127.0.0.1:3773",
      serverConfig: { environment: { platform: { os: "win32" } } },
    },
    {
      environmentId: ENV_WSL,
      entry: {
        target: new BearerConnectionTarget({
          environmentId: ENV_WSL,
          label: "Ubuntu",
          connectionId: desktopLocalConnectionId("wsl:Ubuntu"),
        }),
      },
      displayUrl: "http://127.0.0.1:3774",
      serverConfig: { environment: { platform: { os: "linux" } } },
    },
  ];
}

function makeProject(overrides: Partial<EnvironmentProject> = {}): EnvironmentProject {
  return {
    id: ProjectId.make("proj-1"),
    environmentId: ENV_LOCAL,
    title: "Demo",
    workspaceRoot: "D:\\workspace\\demo",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    ...overrides,
  };
}

describe("usePickAndAddProject helpers", () => {
  it("enables native OS folder picker only on desktop local non-Linux environments", () => {
    expect(
      canUseNativeProjectFolderPicker({
        hasDesktopPickFolder: true,
        targetEnvironmentId: ENV_LOCAL,
        primaryEnvironmentId: ENV_LOCAL,
        targetEnvironmentOs: "win32",
      }),
    ).toBe(true);

    expect(
      canUseNativeProjectFolderPicker({
        hasDesktopPickFolder: true,
        targetEnvironmentId: ENV_LOCAL,
        primaryEnvironmentId: ENV_LOCAL,
        targetEnvironmentOs: "darwin",
      }),
    ).toBe(true);

    expect(
      canUseNativeProjectFolderPicker({
        hasDesktopPickFolder: false,
        targetEnvironmentId: ENV_LOCAL,
        primaryEnvironmentId: ENV_LOCAL,
        targetEnvironmentOs: "win32",
      }),
    ).toBe(false);

    expect(
      canUseNativeProjectFolderPicker({
        hasDesktopPickFolder: true,
        targetEnvironmentId: ENV_REMOTE,
        primaryEnvironmentId: ENV_LOCAL,
        targetEnvironmentOs: "win32",
      }),
    ).toBe(false);

    expect(
      canUseNativeProjectFolderPicker({
        hasDesktopPickFolder: true,
        targetEnvironmentId: ENV_LOCAL,
        primaryEnvironmentId: ENV_LOCAL,
        targetEnvironmentOs: "linux",
      }),
    ).toBe(false);
  });

  it("P1-R4-04 & P1-R5-05: maps valid WSL UNC paths via real desktop targets, rejects trailing-whitespace POSIX folders and unmatched WSL distros", () => {
    const environments = makeDesktopEnvironments();
    const bootstraps: DesktopEnvironmentBootstrap[] = [
      {
        id: PRIMARY_LOCAL_ENVIRONMENT_ID,
        label: "Local",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
        bootstrapToken: "tok-primary",
        runningDistro: null,
      },
      {
        id: "wsl:Ubuntu",
        label: "Ubuntu",
        httpBaseUrl: "http://127.0.0.1:3774",
        wsBaseUrl: "ws://127.0.0.1:3774",
        bootstrapToken: "tok-wsl",
        runningDistro: "Ubuntu",
      },
    ];
    const wslState: DesktopWslState = {
      enabled: true,
      available: true,
      wslOnly: false,
      distro: "Ubuntu",
      distros: [{ name: "Ubuntu", isDefault: true, version: 2 }],
      preflightError: null,
    };

    expect(
      resolvePickedFolderPath("\\\\wsl.localhost\\Ubuntu\\home\\demo", ENV_LOCAL, environments, {
        primaryEnvironmentId: ENV_LOCAL,
        wslState,
        desktopLocalBootstraps: bootstraps,
      }),
    ).toEqual({
      ok: true,
      environmentId: ENV_WSL,
      workspaceRoot: "/home/demo",
    });

    // Rejects WSL folder ending in whitespace rather than letting downstream trim open a sibling project.
    expect(
      resolvePickedFolderPath("\\\\wsl.localhost\\Ubuntu\\home\\demo ", ENV_LOCAL, environments, {
        primaryEnvironmentId: ENV_LOCAL,
        wslState,
        desktopLocalBootstraps: bootstraps,
      }),
    ).toEqual({
      ok: false,
      reason: "unrepresentable-path",
    });

    // Rejects macOS/POSIX native folder ending in whitespace as well.
    expect(
      resolvePickedFolderPath("/Users/dev/demo ", ENV_LOCAL, [], {
        primaryEnvironmentId: ENV_LOCAL,
        fallbackPlatformOs: "darwin",
      }),
    ).toEqual({
      ok: false,
      reason: "unrepresentable-path",
    });

    // Windows paths keep standard Windows handling.
    expect(
      resolvePickedFolderPath("D:\\workspace\\demo-app", ENV_LOCAL, environments, {
        primaryEnvironmentId: ENV_LOCAL,
      }),
    ).toEqual({
      ok: true,
      environmentId: ENV_LOCAL,
      workspaceRoot: "D:\\workspace\\demo-app",
    });

    // Unmatched WSL distro does NOT fall back to creating a raw UNC project in Windows primary env.
    expect(
      resolvePickedFolderPath("\\\\wsl.localhost\\Debian\\home\\demo", ENV_LOCAL, environments, {
        primaryEnvironmentId: ENV_LOCAL,
        wslState,
        desktopLocalBootstraps: bootstraps,
      }),
    ).toEqual({
      ok: false,
      reason: "unmatched-wsl",
    });
  });

  it("P1-R5-05: blocks trailing-whitespace WSL pick with zero reuse, zero create, zero open in both existing-sibling and fresh states", async () => {
    const environments = makeDesktopEnvironments();
    const bootstraps: DesktopEnvironmentBootstrap[] = [
      {
        id: PRIMARY_LOCAL_ENVIRONMENT_ID,
        label: "Local",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
        bootstrapToken: "tok-primary",
        runningDistro: null,
      },
      {
        id: "wsl:Ubuntu",
        label: "Ubuntu",
        httpBaseUrl: "http://127.0.0.1:3774",
        wsBaseUrl: "ws://127.0.0.1:3774",
        bootstrapToken: "tok-wsl",
        runningDistro: "Ubuntu",
      },
    ];
    const wslState: DesktopWslState = {
      enabled: true,
      available: true,
      wslOnly: false,
      distro: "Ubuntu",
      distros: [{ name: "Ubuntu", isDefault: true, version: 2 }],
      preflightError: null,
    };
    const siblingProject = makeProject({
      id: ProjectId.make("proj-wsl-sibling"),
      environmentId: ENV_WSL,
      workspaceRoot: "/home/demo",
    });

    for (const existing of [siblingProject, undefined] as const) {
      const inFlightRef = { current: false };
      let lookupCalls = 0;
      let createCalls = 0;
      let openCalls = 0;
      let unrepresentableAlerts = 0;

      const result = await executePickAndAddProject({
        inFlightRef,
        targetEnvironmentId: ENV_LOCAL,
        primaryEnvironmentId: ENV_LOCAL,
        environments,
        pickFolder: async () => "\\\\wsl.localhost\\Ubuntu\\home\\demo ",
        readWslState: async () => wslState,
        readLocalBootstraps: () => bootstraps,
        findExistingProject: () => {
          lookupCalls += 1;
          return existing;
        },
        unarchiveProject: async () => AsyncResult.success(undefined),
        createProject: async () => {
          createCalls += 1;
          return AsyncResult.success(undefined);
        },
        waitForCreatedProject: async () => null,
        bindOrOpenProject: async () => {
          openCalls += 1;
        },
        onUnrepresentablePath: () => {
          unrepresentableAlerts += 1;
        },
      });

      expect(result).toBeNull();
      expect(unrepresentableAlerts).toBe(1);
      expect(lookupCalls).toBe(0);
      expect(createCalls).toBe(0);
      expect(openCalls).toBe(0);
      expect(inFlightRef.current).toBe(false);
    }

    // Normal WSL folder without trailing whitespace still resolves and opens cleanly.
    const normalOpenTargets: EnvironmentProject[] = [];
    const normalResult = await executePickAndAddProject({
      inFlightRef: { current: false },
      targetEnvironmentId: ENV_LOCAL,
      primaryEnvironmentId: ENV_LOCAL,
      environments,
      pickFolder: async () => "\\\\wsl.localhost\\Ubuntu\\home\\demo",
      readWslState: async () => wslState,
      readLocalBootstraps: () => bootstraps,
      findExistingProject: (envId, root) =>
        envId === ENV_WSL && root === "/home/demo" ? siblingProject : undefined,
      unarchiveProject: async () => AsyncResult.success(undefined),
      createProject: async () => AsyncResult.success(undefined),
      waitForCreatedProject: async () => null,
      bindOrOpenProject: async (project) => {
        normalOpenTargets.push(project);
      },
    });
    expect(normalResult).toEqual(siblingProject);
    expect(normalOpenTargets).toEqual([siblingProject]);
  });

  it("P1-R4-05: aborts silently on Cause.interrupt() during project unarchive without moving user draft or invoking callbacks", async () => {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("draft-unarchive-interrupt");
    const originalProjectId = ProjectId.make("proj-original");
    const archivedProject = makeProject({
      id: ProjectId.make("proj-archived"),
      workspaceRoot: "D:\\workspace\\archived-app",
      archivedAt: "2026-03-01T12:00:00.000Z",
    });
    const inFlightRef = { current: false };
    let unarchiveToastCount = 0;
    let bindCount = 0;

    try {
      store.setLogicalProjectDraftThreadId(
        "logical-original",
        scopeProjectRef(ENV_LOCAL, originalProjectId),
        draftId,
        { threadId: ThreadId.make("thread-orig") },
      );
      store.setPrompt(draftId, "Keep my draft on the original project");

      const result = await executePickAndAddProject({
        inFlightRef,
        targetEnvironmentId: ENV_LOCAL,
        primaryEnvironmentId: ENV_LOCAL,
        environments: makeDesktopEnvironments(),
        pickFolder: async () => archivedProject.workspaceRoot,
        readWslState: async () => null,
        readLocalBootstraps: () => [],
        findExistingProject: () => archivedProject,
        unarchiveProject: async () => AsyncResult.failure(Cause.interrupt(1)),
        createProject: async () => AsyncResult.success(undefined),
        waitForCreatedProject: async () => null,
        bindOrOpenProject: async (project) => {
          bindCount += 1;
          moveDraftToProject(draftId, project);
        },
        onUnarchiveFailure: () => {
          unarchiveToastCount += 1;
        },
      });

      expect(result).toBeNull();
      expect(unarchiveToastCount).toBe(0);
      expect(bindCount).toBe(0);
      expect(inFlightRef.current).toBe(false);
      expect(useComposerDraftStore.getState().getDraftSession(draftId)?.projectId).toBe(
        originalProjectId,
      );
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
        "Keep my draft on the original project",
      );
    } finally {
      useComposerDraftStore.getState().clearDraftThread(draftId);
    }
  });

  it("P2-R4-02: enforces single-flight pick guard and catches binding callback rejections cleanly", async () => {
    const inFlightRef = { current: false };
    let pickCalls = 0;
    let resolvePick: (path: string | null) => void = () => undefined;
    const pickedProject = makeProject({
      id: ProjectId.make("proj-created"),
      workspaceRoot: "D:\\workspace\\new-app",
    });
    const bindErrors: unknown[] = [];

    const deps = {
      inFlightRef,
      targetEnvironmentId: ENV_LOCAL,
      primaryEnvironmentId: ENV_LOCAL,
      environments: makeDesktopEnvironments(),
      pickFolder: () => {
        pickCalls += 1;
        return new Promise<string | null>((resolve) => {
          resolvePick = resolve;
        });
      },
      readWslState: async () => null,
      readLocalBootstraps: () => [],
      findExistingProject: () => pickedProject,
      unarchiveProject: async () => AsyncResult.success(undefined),
      createProject: async () => AsyncResult.success(undefined),
      waitForCreatedProject: async () => pickedProject,
      bindOrOpenProject: async () => {
        throw new Error("Navigation failed");
      },
      onBindError: (error: unknown) => {
        bindErrors.push(error);
      },
    };

    const first = executePickAndAddProject(deps);
    const overlapping = executePickAndAddProject(deps);

    expect(await overlapping).toBeNull();
    expect(pickCalls).toBe(1);

    resolvePick(pickedProject.workspaceRoot);
    expect(await first).toBeNull();
    expect(bindErrors).toHaveLength(1);
    expect(inFlightRef.current).toBe(false);

    // Guard is released in finally, so a subsequent click runs normally.
    const next = executePickAndAddProject({
      ...deps,
      pickFolder: async () => pickedProject.workspaceRoot,
      bindOrOpenProject: async () => undefined,
    });
    expect(await next).toEqual(pickedProject);
    expect(inFlightRef.current).toBe(false);
  });
});
