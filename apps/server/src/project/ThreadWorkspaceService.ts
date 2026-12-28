import {
  CommandId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  type ThreadId,
  type ThreadWorkspaceDestination,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  OrchestratorDispatchError,
  threadHasUnfinishedWork,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";

export class ThreadWorkspaceError extends Schema.TaggedError<ThreadWorkspaceError>()(
  "ThreadWorkspaceError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

// Project refusals and the orchestrator's own string rejections are written for users;
// wrapped lower-level failures are not.
const isProjectInvalid = Schema.is(ProjectService.ProjectInvalidError);
const isDispatchError = Schema.is(OrchestratorDispatchError);
const workspaceFailure = (fallback: string) => (cause: unknown) =>
  new ThreadWorkspaceError({
    reason: isProjectInvalid(cause)
      ? cause.detail
      : isDispatchError(cause) && typeof cause.cause === "string"
        ? (userFacingDispatchErrorMessage(cause.cause) ?? fallback)
        : fallback,
    cause,
  });

export class ThreadWorkspaceService extends Context.Service<
  ThreadWorkspaceService,
  {
    readonly moveWorkspace: (input: {
      readonly threadId: ThreadId;
      readonly target: ThreadWorkspaceDestination;
    }) => Effect.Effect<
      { readonly projectId: ProjectId; readonly cwd: string },
      ThreadWorkspaceError
    >;
    /**
     * Turns a No project thread's folder into a project, in place, and moves the other
     * threads in that folder with it, except side chats. Running it again finishes a partial move.
     */
    readonly promote: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<{ readonly projectId: ProjectId }, ThreadWorkspaceError>;
  }
>()("t3/project/ThreadWorkspaceService") {}

// The orchestrator takes this same non-reentrant lock inside each dispatch. Only the
// fiber holding a workspace transaction may re-enter it, never its forked children.
const workspaceTopology = Effect.gen(function* () {
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const { withDeletionLock } = executor;
  let owner: number | undefined;
  const enter: typeof withDeletionLock = (work) =>
    Effect.withFiber((fiber) => (fiber.id === owner ? work : withDeletionLock(work)));
  yield* Effect.acquireRelease(
    Effect.sync(() => Object.assign(executor, { withDeletionLock: enter })),
    () =>
      Effect.sync(() => {
        if (executor.withDeletionLock === enter) Object.assign(executor, { withDeletionLock });
      }),
  );
  const transaction: typeof withDeletionLock = (work) =>
    withDeletionLock(
      Effect.acquireUseRelease(
        Effect.withFiberSucceed((fiber) => {
          owner = fiber.id;
        }),
        () => work,
        () =>
          Effect.sync(() => {
            owner = undefined;
          }),
      ),
    );
  return transaction;
});

const make = Effect.gen(function* () {
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const realPath = (folder: string) =>
    fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));

  const fail = (reason: string) => (cause: unknown) => new ThreadWorkspaceError({ reason, cause });

  const workspaceChanged = () =>
    new ThreadWorkspaceError({ reason: "The thread's workspace changed. Try again." });
  const readThread = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.mapError(fail("Could not read the thread.")),
      Effect.filterOrFail(
        (shell): shell is OrchestrationV2ThreadShell => shell !== null && shell.deletedAt === null,
        () => new ThreadWorkspaceError({ reason: "Thread is unavailable." }),
      ),
    );

  const changes = yield* KeyedLock.make<ThreadId>();
  const withTopology = yield* workspaceTopology;
  const withWorkspaceChanges = <A, E, R>(ids: Iterable<ThreadId>, effect: Effect.Effect<A, E, R>) =>
    Array.from(new Set(ids))
      .sort()
      .reduceRight((locked, threadId) => changes.withLock(threadId, locked), effect);

  const detach = Effect.fn("ThreadWorkspaceService.detach")(function* (
    threadId: ThreadId,
    expectedParentThreadId: ThreadId,
  ) {
    const command = {
      type: "thread.attached-parent.set" as const,
      commandId: CommandId.make(`workspace-detach:${yield* randomId}`),
      threadId,
      expectedParentThreadId,
      parentThreadId: null,
    };
    const read = (id: ThreadId) =>
      threads.getThreadShell(id).pipe(Effect.mapError(fail("Could not read the thread.")));
    const parent = yield* read(command.expectedParentThreadId);
    const child = yield* read(command.threadId);
    if (
      !child ||
      child.deletedAt !== null ||
      child.attachedParentThreadId !== command.expectedParentThreadId
    )
      return;
    if (parent && parent.deletedAt === null && parent.projectId === child.projectId) return;
    yield* threads
      .dispatch(command)
      .pipe(Effect.mapError(fail("Could not update the thread's parent.")));
  });

  const reconcileAttachments = Effect.fn("ThreadWorkspaceService.reconcileAttachments")(function* (
    moved: ReadonlySet<ThreadId>,
  ) {
    // A retry may already be at the destination. Its children can still be in any previous project.
    const snapshot = yield* threads
      .getShellSnapshot()
      .pipe(Effect.mapError(fail("Could not read the project's threads.")));
    for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
      const parentId = shell.attachedParentThreadId;
      if (parentId && (moved.has(shell.id) || moved.has(parentId)))
        yield* detach(shell.id, parentId);
    }
  });

  const promote: ThreadWorkspaceService["Service"]["promote"] = Effect.fn(
    "ThreadWorkspaceService.promote",
  )(function* (input) {
    const thread = yield* readThread(input.threadId);
    if (thread.lineage.sideChat) {
      return yield* new ThreadWorkspaceError({ reason: "Side chats cannot change projects." });
    }
    const project = yield* projects
      .getById(thread.projectId)
      .pipe(Effect.mapError(fail("Could not read the thread's project.")));
    const folder = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    const scratchRoot = Option.getOrUndefined(yield* managedFolders.scratchRoot);
    const isScratch = yield* managedFolders.isScratchProject(thread.projectId);
    // A thread already rooted at its folder is a partial earlier promotion; finish it.
    const alreadyPromoted =
      Option.isSome(project) && project.value.workspaceRoot === folder && !isScratch;
    if (
      folder === undefined ||
      scratchRoot === undefined ||
      (yield* realPath(path.dirname(folder))) !== (yield* realPath(scratchRoot)) ||
      !(isScratch || alreadyPromoted)
    ) {
      return yield* new ThreadWorkspaceError({
        reason: "Only a No project thread with its own folder can become a project.",
      });
    }

    const snapshot = yield* Effect.flatten(
      threads.readShellSnapshot({ worktreePath: folder }),
    ).pipe(Effect.mapError(fail("Could not read the threads in this folder.")));
    const moveSet = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (isScratch) moveSet.set(thread.id, thread);
    for (const candidate of [...snapshot.threads, ...snapshot.archivedThreads]) {
      if (candidate.lineage.sideChat) continue;
      if (yield* managedFolders.isScratchProject(candidate.projectId)) {
        moveSet.set(candidate.id, candidate);
      }
    }

    return yield* withWorkspaceChanges(
      [thread.id, ...moveSet.keys()],
      Effect.gen(function* () {
        if (alreadyPromoted) {
          const anchor = yield* readThread(thread.id);
          const owner = yield* projects
            .getByWorkspaceRoot(folder)
            .pipe(Effect.mapError(fail("Could not read the thread's project.")));
          if (
            anchor.projectId !== thread.projectId ||
            anchor.worktreePath !== thread.worktreePath ||
            Option.getOrUndefined(owner)?.id !== thread.projectId
          )
            return yield* workspaceChanged();
        }
        const candidates = Array.from(moveSet.keys())
          .sort()
          .map((id) => moveSet.get(id)!);
        for (const candidate of candidates) {
          const records = yield* threads
            .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], { turnItemTypes: [] })
            .pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));
          if (
            records.thread.projectId !== candidate.projectId ||
            records.thread.worktreePath !== candidate.worktreePath ||
            records.thread.deletedAt !== null
          ) {
            return yield* workspaceChanged();
          }
          if (threadHasUnfinishedWork(records)) {
            return yield* new ThreadWorkspaceError({
              reason: `"${candidate.title}" is still working. Finish or stop it first.`,
            });
          }
        }
        const projectId = alreadyPromoted
          ? thread.projectId
          : yield* createProject(thread.title, folder);
        for (const candidate of candidates) {
          const commandId = CommandId.make(`scratch-promotion:${yield* randomId}`);
          yield* threads
            .dispatch({
              type: "thread.project.adopt-folder",
              commandId,
              threadId: candidate.id,
              projectId,
              expectedProjectId: candidate.projectId,
              expectedWorktreePath: candidate.worktreePath,
            })
            .pipe(
              Effect.mapError(fail(`Could not move "${candidate.title}". Try again.`)),
              Effect.andThen(scheduledTasks.invalidateThreadBindings),
              Effect.uninterruptible,
            );
        }
        yield* reconcileAttachments(new Set([thread.id, ...moveSet.keys()]));
        return { projectId };
      }).pipe(withTopology),
    );
  });

  const randomId = random.uuidV4();

  // bootstrap returns the project that already owns the folder, so retries reuse it.
  const createProject = Effect.fn("ThreadWorkspaceService.createProject")(function* (
    title: string,
    workspaceRoot: string,
  ) {
    const id = yield* randomId;
    return yield* projects
      .bootstrap({
        commandId: CommandId.make(`scratch-promotion-project:${id}`),
        projectId: ProjectId.make(id),
        title,
        workspaceRoot,
      })
      .pipe(
        Effect.map(({ project }) => project.id),
        // bootstrap reads before locking; racing creates return the winner in a conflict.
        Effect.catchTags({
          ProjectConflictError: (conflict) => Effect.succeed(conflict.conflictingProjectId),
        }),
        Effect.mapError(fail("Could not create the project.")),
      );
  });

  type MoveInput = Parameters<ThreadWorkspaceService["Service"]["moveWorkspace"]>[0];
  const moveLocked = Effect.fn("ThreadWorkspaceService.moveLocked")(function* (
    { threadId, target }: MoveInput,
    group?: {
      readonly anchor: OrchestrationV2ThreadShell;
      readonly members: ReadonlySet<ThreadId>;
    },
  ) {
    const thread = yield* readThread(threadId);
    if (thread.archivedAt !== null) {
      return yield* new ThreadWorkspaceError({ reason: "Thread is unavailable." });
    }
    if (
      group &&
      (thread.projectId !== group.anchor.projectId ||
        thread.worktreePath !== group.anchor.worktreePath)
    )
      return yield* workspaceChanged();
    if (
      thread.lineage.relationshipToParent === "subagent" ||
      thread.handoff?.state === "pending" ||
      thread.handoff?.state === "departing" ||
      thread.handoff?.state === "departed"
    ) {
      return yield* new ThreadWorkspaceError({
        reason: "This thread cannot change workspace.",
      });
    }
    if (thread.lineage.sideChat && (target.type === "project" || target.type === "scratch")) {
      return yield* new ThreadWorkspaceError({ reason: "Side chats cannot change projects." });
    }
    const blocker = yield* threads
      .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
        turnItemTypes: [],
      })
      .pipe(
        Effect.flatMap(threads.getWorkspaceMoveBlocker),
        Effect.mapError(fail("Could not read the thread's activity.")),
      );
    if (blocker !== null) {
      return yield* new ThreadWorkspaceError({
        reason:
          blocker === "unfinished-work"
            ? "Finish or stop the thread's current work before moving it."
            : "This thread is still saving a checkpoint. Try again after it finishes.",
      });
    }
    const projectId =
      target.type === "scratch"
        ? (yield* managedFolders.ensureScratchProject.pipe(
            Effect.mapError(fail("Could not open No project.")),
          )).projectId
        : target.type === "project"
          ? target.projectId
          : thread.projectId;
    const project = Option.getOrUndefined(
      yield* projects.getById(projectId).pipe(Effect.mapError(fail("Could not read the project."))),
    );
    if (project === undefined || project.archivedAt != null) {
      return yield* new ThreadWorkspaceError({
        reason: "The destination project is unavailable.",
      });
    }
    const isScratch = yield* managedFolders.isScratchProject(projectId);
    const directoryTarget =
      target.type === "directory" || target.type === "project-directory"
        ? {
            type: target.type,
            path: expandHomePath(target.path, yield* HostProcess.HomeDirectory),
          }
        : null;
    if (directoryTarget !== null && !path.isAbsolute(directoryTarget.path)) {
      return yield* new ThreadWorkspaceError({
        reason: "Enter an absolute path on the thread's machine.",
      });
    }
    if (directoryTarget?.type === "project-directory") {
      if (isScratch || thread.worktreePath !== null) {
        return yield* new ThreadWorkspaceError({
          reason: "This thread does not use the project directory.",
        });
      }
      // A capture can still read the project's tracked folders after its thread is archived.
      const rooted = yield* threads.getShellSnapshot({ projectId }).pipe(
        Effect.map(({ threads, archivedThreads }) =>
          [...threads, ...archivedThreads].filter(
            (candidate) =>
              candidate.worktreePath === null &&
              candidate.lineage.relationshipToParent !== "subagent",
          ),
        ),
        Effect.mapError(fail("Could not read the project's threads.")),
      );
      if (!group || rooted.some((candidate) => !group.members.has(candidate.id)))
        return yield* workspaceChanged();
      for (const candidate of rooted) {
        if (candidate.id === threadId) continue;
        const candidateBlocker = yield* (
          candidate.archivedAt === null
            ? threads
                .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], {
                  turnItemTypes: [],
                })
                .pipe(Effect.flatMap(threads.getWorkspaceMoveBlocker))
            : threads
                .hasUnsettledCheckpointCapture(candidate.id)
                .pipe(Effect.map((pending) => (pending ? "checkpoint-capture" : null)))
        ).pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));
        if (candidateBlocker !== null) {
          return yield* new ThreadWorkspaceError({
            reason:
              candidateBlocker === "unfinished-work"
                ? `"${candidate.title}" is still working in this project. Finish or stop it first.`
                : `"${candidate.title}" is still saving a checkpoint. Try again after it finishes.`,
          });
        }
      }
      const repaired = yield* projects
        .update({
          commandId: CommandId.make(`repair-project-directory:${yield* randomId}`),
          projectId,
          workspaceRoot: directoryTarget.path,
          expectedMissingWorkspaceRoot: project.workspaceRoot,
        })
        .pipe(Effect.mapError(workspaceFailure("Could not change the project folder.")));
      for (const candidate of rooted) {
        if (candidate.archivedAt !== null) continue;
        yield* threads
          .dispatch({
            type: "thread.workspace.move",
            commandId: CommandId.make(`repair-project-directory-session:${yield* randomId}`),
            threadId: candidate.id,
            projectId,
            worktreePath: null,
            expectedProjectId: projectId,
            expectedWorktreePath: null,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("thread-workspace.repair-session-detach-failed", {
                threadId: candidate.id,
                cause,
              }),
            ),
          );
      }
      return { projectId, cwd: repaired.workspaceRoot };
    }
    let worktreePath: string | null = null;
    if (directoryTarget?.type === "directory") {
      worktreePath = yield* fileSystem
        .realPath(directoryTarget.path)
        .pipe(
          Effect.mapError(
            fail(`The destination directory is unavailable: ${directoryTarget.path}`),
          ),
        );
    } else if (isScratch) {
      if (thread.projectId === projectId && thread.worktreePath !== null) {
        const existingPath = thread.worktreePath;
        const exists = yield* fileSystem.stat(existingPath).pipe(
          Effect.map((stat) => stat.type === "Directory"),
          Effect.catch((error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(false)
              : Effect.fail(
                  new ThreadWorkspaceError({
                    reason: `Could not check the thread's folder: ${existingPath}`,
                    cause: error,
                  }),
                ),
          ),
        );
        if (exists) worktreePath = existingPath;
      }
      worktreePath ??= yield* managedFolders
        .folderForThread({ threadId, projectId, text: thread.title })
        .pipe(
          Effect.map(Option.getOrNull),
          Effect.filterOrFail(
            (folder) => folder !== null,
            () => new ThreadWorkspaceError({ reason: "Could not create a No project folder." }),
          ),
          Effect.mapError(fail("Could not create a No project folder.")),
        );
    }
    const commandId = CommandId.make(`thread-workspace-move:${yield* randomId}`);
    yield* withTopology(
      Effect.gen(function* () {
        yield* threads
          .dispatch({
            type: "thread.workspace.move",
            commandId,
            threadId,
            projectId,
            worktreePath,
            expectedProjectId: thread.projectId,
            expectedWorktreePath: thread.worktreePath,
          })
          .pipe(Effect.mapError(workspaceFailure("Could not change the thread's workspace.")));
        if (thread.projectId !== projectId) {
          yield* scheduledTasks.invalidateThreadBindings;
        }
        if (target.type === "project" || target.type === "scratch")
          yield* reconcileAttachments(new Set([threadId]));
      }).pipe(Effect.uninterruptible),
    );
    return { projectId, cwd: worktreePath ?? project.workspaceRoot };
  });

  const moveWorkspace: ThreadWorkspaceService["Service"]["moveWorkspace"] = Effect.fn(
    "ThreadWorkspaceService.moveWorkspace",
  )(function* (input) {
    if (input.target.type !== "project-directory")
      return yield* withWorkspaceChanges([input.threadId], moveLocked(input));
    const anchor = yield* readThread(input.threadId);
    const snapshot = yield* threads
      .getShellSnapshot({ projectId: anchor.projectId })
      .pipe(Effect.mapError(fail("Could not read the project's threads.")));
    const members = new Set([anchor.id]);
    for (const item of [...snapshot.threads, ...snapshot.archivedThreads]) {
      if (item.worktreePath === null) members.add(item.id);
    }
    return yield* withWorkspaceChanges(members, moveLocked(input, { anchor, members }));
  });

  return ThreadWorkspaceService.of({ promote, moveWorkspace });
});

export const layer = Layer.effect(ThreadWorkspaceService, make).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);
