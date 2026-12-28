import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import * as commandPalette from "../commandPaletteBus";
import * as newThread from "../hooks/useHandleNewThread";
import * as scratchProject from "../hooks/useScratchProject";
import * as settings from "../hooks/useSettings";
import * as storage from "../hooks/useLocalStorage";
import * as threadActions from "../lib/chatThreadActions";
import * as entities from "../state/entities";
import * as projectsState from "../state/projects";
import { useUiStateStore } from "../uiStateStore";
import { Atom } from "effect/reactivity";
import type { Project } from "../types";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { installChatRouteCommands } from "./chatRouteCommands";
import * as dispatcher from "./dispatcher";

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("new thread commands", () => {
  it("chat.new directly enters the most recent communicated thread's project without opening picker", () => {
    using _settings = vi
      .spyOn(settings, "getClientSettings")
      .mockReturnValue(DEFAULT_CLIENT_SETTINGS);
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([project("active"), project("idle")]);
    using _threads = vi.spyOn(entities, "readThreadShells").mockReturnValue([
      {
        id: ThreadId.make("t-older"),
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("active"),
        deletedAt: null,
        archivedAt: null,
        lineage: {
          rootThreadId: ThreadId.make("t-older"),
          parentThreadId: null,
          relationshipToParent: null,
          sideChat: false,
        },
        latestUserAuthoredMessageAt: "2026-03-01T10:00:00.000Z",
        latestUserMessageAt: "2026-03-01T10:00:00.000Z",
        itemCount: 2,
        latestRun: null,
        updatedAt: "2026-03-01T10:00:00.000Z",
      } as never,
      {
        id: ThreadId.make("t-recent"),
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("idle"),
        deletedAt: null,
        archivedAt: null,
        lineage: {
          rootThreadId: ThreadId.make("t-recent"),
          parentThreadId: null,
          relationshipToParent: null,
          sideChat: false,
        },
        latestUserAuthoredMessageAt: "2026-03-02T12:00:00.000Z",
        latestUserMessageAt: "2026-03-02T12:00:00.000Z",
        itemCount: 4,
        latestRun: null,
        updatedAt: "2026-03-02T12:00:00.000Z",
      } as never,
    ]);
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const handleNewThread = vi.fn(async () => null);
    using _handler = vi
      .spyOn(newThread, "createNewThreadHandler")
      .mockReturnValue(handleNewThread as never);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = { state: { matches: [] } } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));

    register.mock.calls[0]![0]["chat.new"]!({
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent);

    expect(openPicker).not.toHaveBeenCalled();
    expect(handleNewThread).toHaveBeenCalledWith({ environmentId: "local", projectId: "idle" });
  });

  it("chat.new falls back to scratch thread when no communicated history exists", () => {
    using _settings = vi
      .spyOn(settings, "getClientSettings")
      .mockReturnValue(DEFAULT_CLIENT_SETTINGS);
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([project("active"), project("idle")]);
    using _threads = vi.spyOn(entities, "readThreadShells").mockReturnValue([]);
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const startScratchThread = vi.fn(async () => {});
    using _scratch = vi.spyOn(scratchProject, "createScratchProjectActions").mockReturnValue({
      scratchWorkspaceRootFor: () => "/tmp/scratch",
      scratchEnvironmentId: () => EnvironmentId.make("local"),
      openScratchProject: vi.fn(async () => null),
      startScratchThread,
    });
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = { state: { matches: [] } } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));

    register.mock.calls[0]![0]["chat.new"]!({
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent);

    expect(openPicker).not.toHaveBeenCalled();
    expect(startScratchThread).toHaveBeenCalledWith(EnvironmentId.make("local"));
  });

  it.each([
    { mode: "normal", count: 2, command: "chat.new" },
    { mode: "boring", count: 1, command: "chat.new" },
    { mode: "boring", count: 2, command: "chat.newLocal" },
  ] as const)(
    "$mode sidebar, $count projects, $command: falls back cleanly without opening picker",
    (scenario) => {
      using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
        ...DEFAULT_CLIENT_SETTINGS,
        boringSidebarEnabled: scenario.mode === "boring",
      });
      using _projects = vi
        .spyOn(entities, "readProjects")
        .mockReturnValue([project("active"), project("idle")].slice(0, scenario.count));
      using _threads = vi.spyOn(entities, "readThreadShells").mockReturnValue([]);
      using _ready = vi
        .spyOn(projectsState, "defaultProjectFallbackReadyAtom")
        .mockReturnValue(Atom.make(true));
      using storedProject = vi
        .spyOn(storage, "getLocalStorageItem")
        .mockReturnValue("local:active");
      using openPicker = vi
        .spyOn(commandPalette, "openCommandPalette")
        .mockImplementation(() => {});
      using startLocal = vi
        .spyOn(threadActions, "startNewThreadFromContext")
        .mockResolvedValue(true);
      using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
      const router = { state: { matches: [] } } as unknown as AnyRouter;
      using stack = new DisposableStack();
      stack.defer(installChatRouteCommands(router));
      const commands = register.mock.calls[0]![0];
      const event = {
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as KeyboardEvent;

      storedProject.mockReturnValue("local:idle");
      commands[scenario.command]!(event);

      expect(openPicker).not.toHaveBeenCalled();
      expect(startLocal).toHaveBeenCalledOnce();
      expect(startLocal.mock.calls[0]![0].defaultProjectRef).toEqual({
        environmentId: "local",
        projectId: scenario.count === 1 ? "active" : "idle",
      });
    },
  );

  it("starts in the project the sidebar is filtered to without opening the picker", () => {
    using _settings = vi
      .spyOn(settings, "getClientSettings")
      .mockReturnValue(DEFAULT_CLIENT_SETTINGS);
    using _projects = vi
      .spyOn(entities, "readProjects")
      .mockReturnValue([project("active"), project("idle")]);
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const handleNewThread = vi.fn(async () => {});
    using _handler = vi
      .spyOn(newThread, "createNewThreadHandler")
      .mockReturnValue(handleNewThread as never);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = { state: { matches: [] } } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const idleKey = buildSidebarProjectSnapshots({
      projects: [project("idle")],
      groupScratchProjects: true,
      settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
      primaryEnvironmentId: null,
      resolveEnvironmentLabel: () => null,
    })[0]!.projectKey;
    const previous = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(previous, true));
    useUiStateStore.setState({ sidebarProjectScopeKeys: [idleKey] });

    const start = () =>
      register.mock.calls[0]![0]["chat.new"]!({
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      } as unknown as KeyboardEvent);

    start();
    expect(openPicker).not.toHaveBeenCalled();
    expect(handleNewThread).toHaveBeenCalledWith({ environmentId: "local", projectId: "idle" });

    const remote = { ...project("remote"), environmentId: EnvironmentId.make("studio") };
    _projects.mockReturnValue([project("idle"), remote]);
    useUiStateStore.setState({
      sidebarProjectScopeKeys: [],
      sidebarExcludedEnvironmentIds: [EnvironmentId.make("local")],
    });
    start();
    expect(handleNewThread).toHaveBeenLastCalledWith({
      environmentId: "studio",
      projectId: "remote",
    });
  });
});
