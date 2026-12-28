import { describe, expect, it, vi } from "vite-plus/test";
import type { EnvironmentId, ProjectId, RuntimeMode, ThreadId } from "@t3tools/contracts";

const testState = vi.hoisted(() => {
  type ProjectFile = { readonly defaultThreadEnvMode?: "local" | "worktree" } | null;
  let completeProjectFileRead: (value: ProjectFile) => void = () => undefined;
  let projectFileRead = Promise.resolve<ProjectFile>(null);
  let draftSession = {
    environmentId: "environment-ssh",
    projectId: "project-remote",
    envMode: "local",
    worktreePath: null,
    branch: null as string | null,
    environmentSelection: undefined as "manual" | undefined,
  };
  let connectedEnvironmentIds = ["environment-primary", "environment-ssh"];
  let targetSettings = {
    defaultThreadEnvMode: "local" as "local" | "worktree" | null,
    newWorktreesStartFromOrigin: false,
    defaultModelSelection: null,
    defaultRuntimeMode: "full-access" as RuntimeMode,
  };
  let storedDraft: {
    readonly draftId: string;
    readonly environmentId: string;
    readonly promotedTo: null;
    readonly threadId: string;
  } | null = null;
  let openDraftRoute: { readonly kind: "draft"; readonly draftId: string } | null = null;
  let openDraftGroup: { readonly id: string; readonly name: string } | undefined;
  let draftHasExplicitModelPick = false;
  const router = {
    state: {
      location: { href: "/" },
      matches: [{ params: {} }],
    },
    navigate: vi.fn(async (request: { readonly params: { readonly draftId: string } }) => {
      router.state.location.href = `/draft/${request.params.draftId}`;
    }),
    buildLocation: (request: { readonly params: { readonly draftId: string } }) => ({
      href: `/draft/${request.params.draftId}`,
    }),
  };
  const opening = new Map();
  const attachedDrafts: Record<
    string,
    {
      threadId: string;
      attachedParentThreadId: string;
      environmentId: string;
      projectId: string;
      logicalProjectKey: string;
      worktreePath: null;
      autoAttachedParentContextThreadId?: string;
      promotedTo: null | { threadId: string; environmentId: string };
    }
  > = {};
  const blankDraft = (draftId: string) => ({
    draftId,
    prompt: "",
    threadContexts: [] as Array<{
      contextId: string;
      threadId: string;
      environmentId: string;
    }>,
  });
  const drafts = new Map<string, ReturnType<typeof blankDraft>>();
  const activeVoice = vi.fn((_id: string) => false);
  const draftStore = {
    draftThreadsByThreadKey: attachedDrafts,
    sendingDraftsByThreadKey: {},
    backgroundSubmissionThreadKeys: {},
    addThreadContexts: vi.fn(),
    getComposerDraft: vi.fn((draftId: string) => {
      const existing = drafts.get(draftId) ?? blankDraft(draftId);
      drafts.set(draftId, existing);
      return existing;
    }),
    getDraftSessionByLogicalProjectKey: vi.fn(() => storedDraft),
    getDraftSession: vi.fn(
      (draftId: string) =>
        attachedDrafts[draftId] ??
        (openDraftRoute === null
          ? { ...draftSession, promotedTo: null, startFromOrigin: false }
          : {
              logicalProjectKey: "remote-project",
              promotedTo: null,
              threadId: "thread-open",
              createdAt: "2026-01-01T00:00:00.000Z",
              runtimeMode: "full-access",
              interactionMode: "default",
              ...(openDraftGroup ? { group: openDraftGroup } : {}),
            }),
    ),
    getDraftThread: vi.fn(() => null),
    applyStickyState: vi.fn(),
    setDraftThreadContext: vi.fn(),
    setLogicalProjectDraftThreadId: vi.fn(
      (
        logicalProjectKey: string,
        ref: { environmentId: string; projectId: string },
        draftId: string,
        context: {
          threadId: string;
          attachedParentThreadId?: string;
          group?: typeof openDraftGroup;
        },
      ) => {
        if (context.attachedParentThreadId) {
          attachedDrafts[draftId] = {
            ...attachedDrafts[draftId],
            ...ref,
            logicalProjectKey,
            threadId: context.threadId,
            attachedParentThreadId: context.attachedParentThreadId,
            promotedTo: null,
            worktreePath: null,
          };
        }
      },
    ),
    setModelSelection: vi.fn(),
    setPrompt: vi.fn(),
  };

  return {
    completeProjectFileRead: (value: ProjectFile) => completeProjectFileRead(value),
    discoverBranch(branch: string) {
      draftSession = { ...draftSession, branch };
    },
    keepEarlierManualChoice() {
      draftSession = { ...draftSession, environmentSelection: "manual" };
    },
    pickBranch(branch: string) {
      draftSession = { ...draftSession, branch, environmentSelection: "manual" };
    },
    switchMachine() {
      draftSession = { ...draftSession, environmentId: "environment-primary" };
    },
    draftStore,
    drafts,
    activeVoice,
    opening,
    get projectFileRead() {
      return projectFileRead;
    },
    get connectedEnvironmentIds() {
      return connectedEnvironmentIds;
    },
    disconnect(environmentId: string) {
      connectedEnvironmentIds = connectedEnvironmentIds.filter((id) => id !== environmentId);
    },
    get draftHasExplicitModelPick() {
      return draftHasExplicitModelPick;
    },
    pickModelInDraft() {
      draftHasExplicitModelPick = true;
    },
    get openDraftRoute() {
      return openDraftRoute;
    },
    openEmptyDraft(draftId: string, group?: typeof openDraftGroup) {
      openDraftRoute = { kind: "draft", draftId };
      openDraftGroup = group;
    },
    get targetSettings() {
      return targetSettings;
    },
    reset(
      nextStoredDraft: typeof storedDraft,
      workspaceDefaults = {
        envMode: "local" as "local" | "worktree" | null,
        startFromOrigin: false,
      },
    ) {
      storedDraft = nextStoredDraft;
      Object.keys(attachedDrafts).forEach((id) => {
        delete attachedDrafts[id];
      });
      opening.clear();
      drafts.clear();
      activeVoice.mockReset();
      openDraftRoute = null;
      openDraftGroup = undefined;
      draftHasExplicitModelPick = false;
      draftSession = {
        environmentId: "environment-ssh",
        projectId: "project-remote",
        envMode: "local",
        worktreePath: null,
        branch: null,
        environmentSelection: undefined,
      };
      connectedEnvironmentIds = ["environment-primary", "environment-ssh"];
      targetSettings = {
        defaultThreadEnvMode: workspaceDefaults.envMode,
        newWorktreesStartFromOrigin: workspaceDefaults.startFromOrigin,
        defaultModelSelection: null,
        defaultRuntimeMode: "full-access",
      };
      router.state.location.href = "/";
      router.navigate.mockClear();
      draftStore.setDraftThreadContext.mockClear();
      draftStore.setLogicalProjectDraftThreadId.mockClear();
      draftStore.setPrompt.mockClear();
      draftStore.applyStickyState.mockClear();
      draftStore.setModelSelection.mockClear();
      projectFileRead = new Promise<ProjectFile>((resolve) => {
        completeProjectFileRead = resolve;
      });
    },
    router,
  };
});

const testServerConfigs = () =>
  new Map([
    [
      "environment-primary",
      {
        settings: {
          ...testState.targetSettings,
          newWorktreesStartFromOrigin: !testState.targetSettings.newWorktreesStartFromOrigin,
        },
      },
    ],
    ["environment-ssh", { settings: testState.targetSettings }],
  ]);

vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === "connected-environment-ids"
        ? testState.connectedEnvironmentIds
        : atom === "server-configs"
          ? testServerConfigs()
          : testState.opening,
  },
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === "primary-settings"
      ? { newWorktreesStartFromOrigin: !testState.targetSettings.newWorktreesStartFromOrigin }
      : testServerConfigs(),
}));
vi.mock("@t3tools/client-runtime/environment", () => ({
  scopedThreadKey: (ref: { environmentId: string; threadId: string }) =>
    `${ref.environmentId}:${ref.threadId}`,
  scopedProjectKey: (ref: { environmentId: string; projectId: string }) =>
    `${ref.environmentId}:${ref.projectId}`,
  scopeProjectRef: (environmentId: string, projectId: string) => ({ environmentId, projectId }),
  scopeThreadRef: (environmentId: string, threadId: string) => ({ environmentId, threadId }),
}));
vi.mock("@t3tools/shared/projectSettings", () => ({
  resolveProjectSettings: (
    settings: Record<string, unknown>,
    _projectId: unknown,
    _project: unknown,
    projectFile?: { defaultThreadEnvMode?: "local" | "worktree" } | null,
  ) => ({
    settings:
      projectFile === undefined
        ? settings
        : {
            ...settings,
            defaultThreadEnvMode:
              settings.defaultThreadEnvMode ?? projectFile?.defaultThreadEnvMode ?? "local",
          },
    sources: { defaultModelSelection: "environment", defaultThreadEnvMode: "environment" },
    overrides: {},
  }),
  resolveNewThreadEnvMode: (input: {
    projectSettings: { settings: { defaultThreadEnvMode: "local" | "worktree" } };
  }) => input.projectSettings.settings.defaultThreadEnvMode,
}));
vi.mock("@tanstack/react-router", () => ({
  useParams: () => null,
  useRouter: () => testState.router,
}));
vi.mock("react-dom", () => ({ flushSync: (update: () => void) => update() }));
vi.mock("react", () => ({
  useCallback: <T>(callback: T) => callback,
  useMemo: <T>(factory: () => T) => factory(),
}));
vi.mock("../components/Sidebar.logic", () => ({
  orderItemsByPreferredIds: ({ items }: { items: unknown[] }) => items,
}));
vi.mock("../speech/voiceInputSession", () => ({ hasActiveVoiceInput: testState.activeVoice }));
vi.mock("../components/chat/pendingDraftWork", () => ({ hasPendingDraftWork: () => false }));
vi.mock("../composerDraftStore", () => {
  const useComposerDraftStore = Object.assign(() => null, {
    getState: () => testState.draftStore,
  });
  return {
    DraftId: { make: (id: string) => id },
    composerDraftHasUserContent: (draft: { prompt: string; threadContexts: unknown[] }) =>
      Boolean(draft?.prompt || draft?.threadContexts?.length),
    markPromotedDraftThreadByRef: vi.fn(),
    useComposerDraftStore,
  };
});
vi.mock("../lib/chatThreadActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/chatThreadActions")>()),
  hasExplicitComposerModelSelection: () => testState.draftHasExplicitModelPick,
  resolveNewThreadModelSelectionOverride: () => ({ instanceId: "codex", model: "project-model" }),
}));
vi.mock("../providerInstances", () => ({ resolveDefaultProviderModelSelection: () => null }));
vi.mock("../lib/t3ProjectFileDefaults", () => ({
  readT3ProjectFile: () => testState.projectFileRead,
  peekT3ProjectFile: () => undefined,
}));
vi.mock("../lib/utils", () => ({
  newDraftId: () => "draft-delayed",
  newThreadId: () => "thread-delayed",
}));
vi.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: () => "remote-project",
  getProjectOrderKey: () => "remote-project",
  selectProjectGroupingSettings: () => ({}),
}));
vi.mock("../state/entities", () => {
  const project = {
    id: "project-remote",
    environmentId: "environment-ssh",
    workspaceRoot: "/remote/project",
    defaultThreadEnvMode: null,
    defaultModelSelection: null,
  };
  return {
    readProjects: () => [project],
    readThreadShell: () => null,
    readThreadShells: () => [
      {
        id: "parent",
        title: "Other",
        projectId: project.id,
        environmentId: "environment-primary",
        archivedAt: null,
      },
      {
        id: "parent",
        title: "Local",
        projectId: project.id,
        environmentId: project.environmentId,
        archivedAt: null,
      },
    ],
    useProjects: () => [],
    useThread: () => null,
  };
});
vi.mock("../state/projects", () => ({ defaultProjectFallbackReadyAtom: () => true }));
vi.mock("../state/olderSettledShelf", () => ({ readUnloadedThreadCount: () => 0 }));
vi.mock("../state/presentation", () => ({
  environmentSummaries: { connectedEnvironmentIdsAtom: "connected-environment-ids" },
}));
vi.mock("../state/server", () => ({
  environmentServerConfigsAtom: "server-configs",
  primaryServerSettingsAtom: "primary-settings",
}));
vi.mock("../threadRoutes", () => ({
  resolveThreadRouteTarget: () => testState.openDraftRoute,
}));
vi.mock("../uiStateStore", () => ({
  legacyProjectCwdPreferenceKey: () => "remote-project",
  useUiStateStore: () => [],
}));
vi.mock("./useSettings", () => ({ getClientSettings: () => ({}) }));

import { readPendingWorkspaceDefault } from "../lib/draftWorkspaceDefaults";
import {
  resolveDefaultProjectRef,
  resolveRecentCommunicatedProjectRef,
  useNewThreadHandler,
} from "./useHandleNewThread";

describe.each([
  ["new", null],
  [
    "reusable",
    {
      draftId: "draft-existing",
      environmentId: "environment-ssh",
      promotedTo: null,
      threadId: "thread-existing",
    },
  ],
])("useNewThreadHandler with a %s draft", (_, draft) => {
  it("opens the draft before the project file is read, then applies its workspace default", async () => {
    testState.reset(draft, { envMode: null, startFromOrigin: false });
    const opened = await useNewThreadHandler()({
      environmentId: "environment-ssh",
      projectId: "project-remote",
    } as never);

    expect(testState.router.navigate).toHaveBeenCalledOnce();
    expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledWith(
      "remote-project",
      expect.anything(),
      opened?.draftId,
      expect.objectContaining({ envMode: "local" }),
    );
    testState.draftStore.setDraftThreadContext.mockClear();

    testState.discoverBranch("main");
    const pendingDefault = readPendingWorkspaceDefault(opened!.draftId);
    expect(pendingDefault).not.toBeNull();
    testState.completeProjectFileRead({ defaultThreadEnvMode: "worktree" });
    await pendingDefault;

    expect(readPendingWorkspaceDefault(opened!.draftId)).toBeNull();

    expect(testState.draftStore.setDraftThreadContext).toHaveBeenCalledWith(opened?.draftId, {
      envMode: "worktree",
      startFromOrigin: false,
    });
  });
});

describe("useNewThreadHandler", () => {
  it("seeds the prompt into the empty draft that is already open", async () => {
    testState.reset(null);
    testState.openEmptyDraft("draft-open");

    const opened = await useNewThreadHandler()(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { prompt: "Read the playbook. " },
    );

    expect(opened?.draftId).toBe("draft-open");
    expect(testState.draftStore.setPrompt).toHaveBeenCalledWith(
      "draft-open",
      "Read the playbook. ",
    );
  });
});

describe("useNewThreadHandler with a thread group", () => {
  const projectRef = { environmentId: "environment-ssh", projectId: "project-remote" } as never;
  const group = { id: "group-1", name: "Launch" };

  it.each([
    // An ordinary New thread never takes over the group's open draft, nor the reverse.
    { name: "an ordinary thread from a group draft", open: group, ask: undefined, reuses: false },
    { name: "a group thread from an ordinary draft", open: undefined, ask: group, reuses: false },
    {
      name: "a group thread from another group's draft",
      open: { ...group, id: "group-2" },
      ask: group,
      reuses: false,
    },
    { name: "a group thread from that group's draft", open: group, ask: group, reuses: true },
  ])("$name reuses the open empty draft: $reuses", async ({ open, ask, reuses }) => {
    testState.reset(null);
    testState.openEmptyDraft("draft-open", open);

    const opened = await useNewThreadHandler()(projectRef, ask ? { group: ask } : undefined);

    expect(opened?.draftId).toBe(reuses ? "draft-open" : "draft-delayed");
    expect(testState.draftStore.getDraftSessionByLogicalProjectKey).toHaveBeenLastCalledWith(
      "remote-project",
      ask?.id,
    );
    const written = testState.draftStore.setLogicalProjectDraftThreadId.mock.lastCall?.[3];
    expect(written?.group).toEqual(reuses ? undefined : ask);
  });
});

describe("default project selection", () => {
  it("prefers the last used project in its environment and falls back when unavailable", () => {
    const projects = [
      { id: "project", environmentId: "first", workspaceRoot: "/first" },
      { id: "project", environmentId: "last-used", workspaceRoot: "/last-used" },
    ].map((project) => ({
      ...project,
      id: project.id as ProjectId,
      environmentId: project.environmentId as EnvironmentId,
      title: project.environmentId,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-11-09T00:00:00.000Z",
      updatedAt: "2026-11-09T00:00:00.000Z",
    }));
    expect(resolveDefaultProjectRef(projects, [], "last-used:project")).toEqual({
      environmentId: "last-used",
      projectId: "project",
    });
    expect(
      resolveDefaultProjectRef(projects.slice(0, 1), [], "last-used:project", false),
    ).toBeNull();
    expect(resolveDefaultProjectRef(projects.slice(0, 1), [], "last-used:project")).toEqual({
      environmentId: "first",
      projectId: "project",
    });
    expect(
      resolveDefaultProjectRef(
        [projects[0]!, { ...projects[1]!, archivedAt: "2026-11-09T00:00:00.000Z" }],
        [],
        "last-used:project",
      ),
    ).toEqual({ environmentId: "first", projectId: "project" });
  });

  it("resolveRecentCommunicatedProjectRef selects the latest normal communicated thread's active project", () => {
    const env = "env-local" as EnvironmentId;
    const activeProjects = [
      { id: "proj-a" as ProjectId, environmentId: env, archivedAt: null },
      { id: "proj-b" as ProjectId, environmentId: env, archivedAt: null },
      {
        id: "proj-archived" as ProjectId,
        environmentId: env,
        archivedAt: "2026-03-01T00:00:00.000Z",
      },
    ];

    expect(
      resolveRecentCommunicatedProjectRef(
        [
          // Newer but empty (no messages, no items, no run) -> ignored
          {
            environmentId: env,
            projectId: "proj-a" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            itemCount: 0,
            latestRun: null,
            updatedAt: "2026-03-10T10:00:00.000Z",
          },
          // Newer but subagent -> ignored
          {
            environmentId: env,
            projectId: "proj-a" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            lineage: { relationshipToParent: "subagent", sideChat: false },
            latestUserAuthoredMessageAt: "2026-03-10T09:00:00.000Z",
            itemCount: 3,
          },
          // Newer but sideChat -> ignored
          {
            environmentId: env,
            projectId: "proj-a" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            lineage: { relationshipToParent: null, sideChat: true },
            latestUserMessageAt: "2026-03-10T08:00:00.000Z",
            itemCount: 3,
          },
          // Newer but archived project -> ignored
          {
            environmentId: env,
            projectId: "proj-archived" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            latestUserAuthoredMessageAt: "2026-03-10T07:00:00.000Z",
            itemCount: 2,
          },
          // Valid communicated thread on proj-b (most recent eligible)
          {
            environmentId: env,
            projectId: "proj-b" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            latestUserAuthoredMessageAt: "2026-03-09T15:00:00.000Z",
            itemCount: 4,
          },
          // Older valid thread on proj-a
          {
            environmentId: env,
            projectId: "proj-a" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            latestUserAuthoredMessageAt: "2026-03-08T10:00:00.000Z",
            itemCount: 2,
          },
        ],
        activeProjects,
      ),
    ).toEqual({ environmentId: env, projectId: "proj-b" });

    // Returns null when no normal communicated thread exists.
    expect(resolveRecentCommunicatedProjectRef([], activeProjects)).toBeNull();
  });

  it("P2-R4-01: excludes workflowStep lineages and ignores metadata-only updatedAt bumps when message timestamps exist", () => {
    const env = "env-local" as EnvironmentId;
    const activeProjects = [
      { id: "proj-recent" as ProjectId, environmentId: env, archivedAt: null },
      { id: "proj-unarchived" as ProjectId, environmentId: env, archivedAt: null },
      { id: "proj-workflow" as ProjectId, environmentId: env, archivedAt: null },
      { id: "proj-legacy" as ProjectId, environmentId: env, archivedAt: null },
    ];

    expect(
      resolveRecentCommunicatedProjectRef(
        [
          // Hidden workflow step with the newest timestamp -> excluded via isListedThreadLineage
          {
            environmentId: env,
            projectId: "proj-workflow" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            lineage: { workflowStep: true },
            latestUserAuthoredMessageAt: "2026-03-12T12:00:00.000Z",
            itemCount: 3,
          },
          // Old thread whose project was just unarchived (updatedAt is newer, real message is older)
          {
            environmentId: env,
            projectId: "proj-unarchived" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            latestUserAuthoredMessageAt: "2026-03-01T10:00:00.000Z",
            updatedAt: "2026-03-12T11:59:00.000Z",
            itemCount: 5,
          },
          // Legacy thread with no message timestamp (only itemCount + updatedAt) -> never beats real messageTs
          {
            environmentId: env,
            projectId: "proj-legacy" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            itemCount: 2,
            updatedAt: "2026-03-12T11:58:00.000Z",
          },
          // Actually most recently communicated normal session
          {
            environmentId: env,
            projectId: "proj-recent" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            latestUserMessageAt: "2026-03-10T15:00:00.000Z",
            updatedAt: "2026-03-10T15:00:00.000Z",
            itemCount: 4,
          },
        ],
        activeProjects,
      ),
    ).toEqual({ environmentId: env, projectId: "proj-recent" });

    // Falls back to updatedAt tier only when NO candidate has an explicit message timestamp.
    expect(
      resolveRecentCommunicatedProjectRef(
        [
          {
            environmentId: env,
            projectId: "proj-legacy" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            itemCount: 2,
            updatedAt: "2026-03-09T09:00:00.000Z",
          },
          {
            environmentId: env,
            projectId: "proj-recent" as ProjectId,
            deletedAt: null,
            archivedAt: null,
            latestRun: { id: "run-1" },
            updatedAt: "2026-03-08T09:00:00.000Z",
          },
        ],
        activeProjects,
      ),
    ).toEqual({ environmentId: env, projectId: "proj-legacy" });
  });
});

describe("attached draft creation", () => {
  const ref = {
    environmentId: "environment-ssh" as EnvironmentId,
    projectId: "project-remote" as ProjectId,
  };
  const options = { attachedParentThreadId: "parent" as ThreadId };

  it("joins repeated openings across entry points and never adopts the same id on another machine", async () => {
    testState.reset(null);
    const pending = Promise.withResolvers<void>();
    testState.router.navigate.mockImplementationOnce(() => pending.promise);
    const requests = Array.from({ length: 10 }, () => useNewThreadHandler()(ref, options));
    expect(testState.router.navigate).toHaveBeenCalledOnce();
    expect(testState.draftStore.setLogicalProjectDraftThreadId).toHaveBeenCalledOnce();
    expect(testState.draftStore.addThreadContexts).toHaveBeenCalledWith(
      "draft-delayed",
      [expect.objectContaining({ environmentId: ref.environmentId, title: "Local" })],
      { insertAtCaret: false },
    );
    pending.resolve();
    const opened = await Promise.all(requests);
    expect(opened.every((value) => value?.draftId === "draft-delayed")).toBe(true);
    expect(
      await useNewThreadHandler()({ ...ref, environmentId: "missing" as EnvironmentId }, options),
    ).toBeNull();
    expect(testState.router.navigate).toHaveBeenCalledOnce();
  });

  it("preserves edits made during navigation and drops the stale opening", async () => {
    testState.reset(null);
    const pending = Promise.withResolvers<void>();
    testState.router.navigate.mockImplementationOnce(() => pending.promise);
    const opening = useNewThreadHandler()(ref, options);
    const draftId = "draft-delayed";
    const edited = { ...testState.draftStore.getComposerDraft(draftId), prompt: "Keep my changes" };
    testState.drafts.set(draftId, edited);
    pending.resolve();
    expect(await opening).toBeNull();
    expect(testState.draftStore.getComposerDraft(draftId)).toBe(edited);
  });

  it("holds a draft with active dictation for its existing editor", async () => {
    testState.reset(null);
    const draftId = "voice-active";
    testState.draftStore.draftThreadsByThreadKey[draftId] = {
      ...ref,
      logicalProjectKey: "remote-project",
      threadId: "reserved",
      worktreePath: null,
      attachedParentThreadId: "parent",
      promotedTo: null,
    };
    testState.activeVoice.mockImplementation((id) => id === draftId);
    expect((await useNewThreadHandler()(ref, options))?.draftId).toBe("draft-delayed");
    expect(testState.draftStore.draftThreadsByThreadKey[draftId]?.threadId).toBe("reserved");
  });

  it("drops the result of a navigation if the draft has already been promoted", async () => {
    testState.reset(null);
    const pending = Promise.withResolvers<void>();
    testState.router.navigate.mockImplementationOnce(() => pending.promise);
    const opening = useNewThreadHandler()(ref, options);
    const draft = testState.draftStore.draftThreadsByThreadKey["draft-delayed"]!;
    draft.promotedTo = { threadId: draft.threadId, environmentId: draft.environmentId };
    pending.resolve();
    expect(await opening).toBeNull();
  });

  it.each([true, false])(
    "distinguishes automatic and manual parent references (automatic=%s)",
    async (automatic) => {
      testState.reset(null);
      const draftId = "draft-seeded";
      testState.draftStore.draftThreadsByThreadKey[draftId] = {
        ...ref,
        logicalProjectKey: "remote-project",
        threadId: "seeded",
        worktreePath: null,
        attachedParentThreadId: "parent",
        promotedTo: null,
        ...(automatic ? { autoAttachedParentContextThreadId: "parent" } : {}),
      };
      testState.drafts.set(draftId, {
        draftId,
        prompt: "",
        threadContexts: [
          {
            contextId: "parent-ref",
            environmentId: ref.environmentId,
            threadId: "parent",
          },
        ],
      });
      expect((await useNewThreadHandler()(ref, options))?.draftId).toBe(
        automatic ? draftId : "draft-delayed",
      );
    },
  );
});
