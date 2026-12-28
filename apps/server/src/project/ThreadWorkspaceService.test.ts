import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId, type OrchestrationV2ServerCommand } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadCommands from "../orchestration-v2/ThreadCommandExecutor.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { ManagedProjectFolders } from "./ManagedProjectFolders.ts";
import { ProjectService } from "./ProjectService.ts";
import * as Workspace from "./ThreadWorkspaceService.ts";

const parent = ThreadId.make("parent");
const child = ThreadId.make("child");
const other = ThreadId.make("other");
const source = ProjectId.make("source");
const destination = ProjectId.make("destination");
const target = { type: "project", projectId: destination } as const;

function fixture(onReadParent: Effect.Effect<void>, failOnce = false) {
  const shell = (id: ThreadId, attachedParentThreadId: ThreadId | null = null) => ({
    id,
    projectId: source,
    attachedParentThreadId,
    archivedAt: null,
    deletedAt: null,
    worktreePath: null,
    lineage: {},
  });
  const rows = new Map(
    [shell(parent), shell(child, parent), shell(other)].map((row) => [row.id, row]),
  );
  const writes: OrchestrationV2ServerCommand[] = [];
  const threads = {
    getThreadRecords: () => Effect.succeed({ runs: [], runtimeRequests: [] }),
    getWorkspaceMoveBlocker: () => Effect.succeed(null),
    getThreadShell: (id: ThreadId) =>
      Effect.gen(function* () {
        if (id === parent && rows.get(parent)?.projectId === destination) yield* onReadParent;
        return rows.get(id);
      }),
    getShellSnapshot: (options?: { projectId?: ProjectId }) =>
      Effect.sync(() => ({
        threads: [...rows.values()].filter(
          (row) => !options?.projectId || row.projectId === options.projectId,
        ),
        archivedThreads: [],
      })),
    dispatch: (command: OrchestrationV2ServerCommand) =>
      Effect.gen(function* () {
        writes.push(command);
        if (command.type === "thread.workspace.move") {
          const row = rows.get(command.threadId)!;
          rows.set(row.id, { ...row, projectId: command.projectId });
        } else if (command.type === "thread.attached-parent.set") {
          if (failOnce) {
            failOnce = false;
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "test detach failed",
            });
          }
          const row = rows.get(command.threadId)!;
          rows.set(row.id, { ...row, attachedParentThreadId: command.parentThreadId });
        }
      }),
  };
  const services = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.effect(
      ThreadManagementService,
      Effect.gen(function* () {
        const commands = yield* ThreadCommands.ThreadCommandExecutor;
        return {
          ...threads,
          dispatch: (command: OrchestrationV2ServerCommand) =>
            commands.withDeletionLock(threads.dispatch(command)),
        } as unknown as ThreadManagementService["Service"];
      }),
    ).pipe(Layer.provide(ThreadCommands.layer)),
    Layer.succeed(ManagedProjectFolders, {
      isScratchProject: () => Effect.succeed(false),
      scratchRoot: Effect.succeedNone,
      settledScratchRoot: Effect.succeedNone,
      ensureScratchProject: Effect.succeed({ workspaceRoot: "/scratch" } as never),
      folderForThread: () => Effect.succeedNone,
      namedProjectsRoot: "/projects",
      createNamedProject: () => Effect.succeed({ workspaceRoot: "/projects/new" } as never),
    }),
    Layer.succeed(ProjectService, {
      getById: () => Effect.succeedSome({ workspaceRoot: "/project" }),
    } as unknown as ProjectService["Service"]),
    Layer.succeed(ScheduledTaskService, {
      invalidateThreadBindings: Effect.void,
    } as ScheduledTaskService["Service"]),
  );
  return {
    rows,
    writes,
    layer: Layer.merge(ThreadCommands.layer, Workspace.layer.pipe(Layer.provide(services))),
  };
}

describe("workspace attachment reconciliation", () => {
  it.effect("releases the transaction and restores the executor when the layer closes", () =>
    Effect.gen(function* () {
      const test = fixture(Effect.void, true);
      const memo = yield* Layer.makeMemoMap;
      const base = yield* Layer.buildWithMemoMap(ThreadCommands.layer, memo, yield* Effect.scope);
      const commands = yield* Effect.provide(ThreadCommands.ThreadCommandExecutor, base);
      const original = commands.withDeletionLock;
      yield* Effect.gen(function* () {
        const services = yield* Layer.buildWithMemoMap(test.layer, memo, yield* Effect.scope);
        const workspace = yield* Effect.provide(Workspace.ThreadWorkspaceService, services);
        yield* workspace.moveWorkspace({ threadId: parent, target }).pipe(Effect.flip);
        yield* commands.withDeletionLock(Effect.void);
      }).pipe(Effect.scoped);
      expect(commands.withDeletionLock).toBe(original);
    }),
  );
  it.effect("serializes an independent reparent behind the move and detach", () =>
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const test = fixture(
        Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      yield* Effect.gen(function* () {
        const workspace = yield* Workspace.ThreadWorkspaceService;
        const commands = yield* ThreadCommands.ThreadCommandExecutor;
        const moving = yield* workspace
          .moveWorkspace({ threadId: parent, target })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(checking);
        const reparent = yield* commands
          .withDeletionLock(
            Effect.sync(() => {
              const previous = test.rows.get(child)!;
              test.rows.set(child, { ...previous, attachedParentThreadId: other });
              return previous.attachedParentThreadId;
            }),
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(moving);
        expect(yield* Fiber.join(reparent)).toBeNull();
        expect(test.rows.get(child)?.attachedParentThreadId).toBe(other);
      }).pipe(Effect.provide(test.layer));
    }),
  );
  it.effect("preserves a valid reparent while reading the prior parent", () =>
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const test = fixture(
        Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      yield* Effect.gen(function* () {
        const workspace = yield* Workspace.ThreadWorkspaceService;
        const moving = yield* workspace
          .moveWorkspace({ threadId: parent, target })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(checking);
        test.rows.set(child, { ...test.rows.get(child)!, attachedParentThreadId: other });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(moving);
        expect(test.rows.get(child)?.attachedParentThreadId).toBe(other);
        expect(test.writes).toHaveLength(1);
      }).pipe(Effect.provide(test.layer));
    }),
  );
  it.effect("retries orphan cleanup after the workspace move committed", () => {
    const test = fixture(Effect.void, true);
    return Effect.gen(function* () {
      const workspace = yield* Workspace.ThreadWorkspaceService;
      const move = workspace.moveWorkspace({ threadId: parent, target });
      yield* Effect.flip(move);
      expect(test.rows.get(parent)?.projectId).toBe(destination);
      expect(test.rows.get(child)?.attachedParentThreadId).toBe(parent);
      yield* move;
      expect(test.rows.get(child)?.attachedParentThreadId).toBeNull();
      expect(test.writes.at(-1)).toMatchObject({
        type: "thread.attached-parent.set",
        threadId: child,
        expectedParentThreadId: parent,
      });
    }).pipe(Effect.provide(test.layer));
  });
});
