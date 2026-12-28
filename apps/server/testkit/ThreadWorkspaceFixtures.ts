import {
  CommandId,
  type ModelSelection,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ScheduledTaskService from "../src/scheduledTasks/ScheduledTaskService.ts";

export const SCRATCH_ROOT = "/tmp/runtime-layer-promotion-scratch";
export const SCRATCH_PROJECT_ID = ProjectId.make("runtime-layer-promotion-scratch");

export const setupScratchFolder = Effect.fn("setupScratchFolder")(function* (
  name: string,
  modelSelection: ModelSelection,
) {
  const projects = yield* ProjectService.ProjectService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const folder = `${SCRATCH_ROOT}/2026-01-01-${name}`;
  if (Option.isNone(yield* projects.getById(SCRATCH_PROJECT_ID))) {
    yield* projects.create({
      commandId: CommandId.make("promotion-scratch-create"),
      projectId: SCRATCH_PROJECT_ID,
      title: "No project",
      workspaceRoot: SCRATCH_ROOT,
    });
  }
  const createThread = (suffix: string, worktreePath: string) =>
    orchestrator
      .dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`promotion-${name}-${suffix}-create`),
        threadId: ThreadId.make(`promotion-${name}-${suffix}`),
        projectId: SCRATCH_PROJECT_ID,
        title: `${name} ${suffix}`,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath,
      })
      .pipe(Effect.as(ThreadId.make(`promotion-${name}-${suffix}`)));
  const tasks = yield* ScheduledTaskService.ScheduledTaskService;
  const bindTask = (threadId: ThreadId) =>
    tasks.upsert({
      id: ScheduledTaskId.make(`bound-${threadId}`),
      title: "Bound",
      prompt: "Check in",
      enabled: true,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId: SCRATCH_PROJECT_ID,
      threadId,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
    });
  return { folder, createThread, bindTask };
});

export const prepareMembershipChanges = Effect.fn("prepareMembershipChanges")(function* (
  projectId: ProjectId,
  workspaceRoot: string,
  modelSelection: ModelSelection,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const tasks = yield* ScheduledTaskService.ScheduledTaskService;
  const { createThread, bindTask } = yield* setupScratchFolder("deletion-race", modelSelection);
  const moving = yield* createThread("moving", workspaceRoot);
  const adopting = yield* createThread("adopting", workspaceRoot);
  const pendingId = ThreadId.make("created-during-delete");
  const bound = [yield* bindTask(moving), yield* bindTask(adopting)];
  const expected = {
    projectId,
    expectedProjectId: SCRATCH_PROJECT_ID,
    expectedWorktreePath: workspaceRoot,
  };
  const create = (threadId: ThreadId) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`race-create-${threadId}`),
      threadId,
      projectId,
      title: "Original title",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  const arrivals = [
    create(pendingId),
    orchestrator.dispatch({
      type: "thread.workspace.move",
      commandId: CommandId.make("race-move-during-delete"),
      threadId: moving,
      worktreePath: null,
      ...expected,
    }),
    orchestrator.dispatch({
      type: "thread.project.adopt-folder",
      commandId: CommandId.make("race-adopt-during-delete"),
      threadId: adopting,
      ...expected,
    }),
  ];
  const start = Effect.forEach(arrivals, (request) =>
    request.pipe(Effect.result, Effect.forkChild({ startImmediately: true })),
  );
  const read = Effect.gen(function* () {
    const saved = (yield* tasks.list()).tasks;
    return {
      created: yield* orchestrator.getThreadShell(pendingId),
      threads: yield* Effect.forEach([moving, adopting], (id) =>
        orchestrator.getThreadShell(id).pipe(Effect.map((shell) => shell?.projectId)),
      ),
      tasks: bound.map(({ task }) => saved.find((item) => item.id === task.id)?.projectId),
    };
  });
  return { create, start, read };
});
