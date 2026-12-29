import {
  canonicalJsonDigest,
  CollaborationFailure,
  CommandId,
  EnvironmentId,
  IsoDateTime,
  ModelSelection,
  NodeId,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2RunStatus,
  type OrchestrationV2Subagent,
  type OrchestratorMcpThreadSendResult,
  ProjectId,
  ProviderInstanceId,
  RemoteStopState,
  RuntimeMode,
  ProviderInteractionMode,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { peerFailure } from "./PeerErrorMapper.ts";

const Launch = Schema.Struct({
  operationId: Schema.String,
  commandId: CommandId,
  parentThreadId: ThreadId,
  parentRunId: RunId,
  parentNodeId: NodeId,
  providerInstanceId: ProviderInstanceId,
  targetEnvironmentId: EnvironmentId,
  projectId: ProjectId,
  requestDigest: Schema.String,
  requestNamespace: Schema.String,
  clientRequestId: Schema.String,
  task: Schema.String,
  title: Schema.optional(Schema.String),
  childTitle: Schema.String,
  label: Schema.String,
  modelSelection: ModelSelection,
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  completionWake: Schema.Literals(["always", "settled_only"]),
});
export type Launch = typeof Launch.Type;

const Intent = Schema.Struct({
  ...Launch.fields,
  task: Schema.optional(Schema.String),
  launchStatus: Schema.optional(OrchestrationV2RunStatus),
  state: Schema.Literals(["launching", "launch_unconfirmed", "cancel_requested", "registered"]),
  remoteStopState: RemoteStopState,
  remoteChild: Schema.optional(OrchestrationV2RemoteTaskChild),
  taskId: Schema.optional(NodeId),
  failure: Schema.optional(CollaborationFailure),
});
export type Intent = typeof Intent.Type;

const Observation = Schema.Struct({
  connectionState: Schema.Literals(["online", "unreachable", "recovering"]),
  lastKnownStatus: Schema.optional(OrchestrationV2RunStatus),
  lastSyncedAt: Schema.optional(IsoDateTime),
  requestedModel: Schema.optional(Schema.NullOr(Schema.String)),
  requestedProviderInstanceId: Schema.optional(ProviderInstanceId),
  activeRunIds: Schema.Array(RunId),
  acceptedRunIds: Schema.Array(RunId),
  syncFailure: Schema.optional(CollaborationFailure),
  stopKey: Schema.optional(Schema.String),
  stopCount: Schema.optional(Schema.Number),
  stopReason: Schema.optional(Schema.String),
  stopFailure: Schema.optional(CollaborationFailure),
});
export type Observation = typeof Observation.Type;

const encodeIntent = Schema.encodeEffect(Schema.fromJsonString(Intent));
const decodeIntent = Schema.decodeUnknownEffect(Schema.fromJsonString(Intent));
const encodeObservation = Schema.encodeEffect(Schema.fromJsonString(Observation));
const decodeObservation = Schema.decodeUnknownEffect(Schema.fromJsonString(Observation));

const storageError = (cause: unknown) =>
  Effect.logError("peer.delegation.storage", cause).pipe(
    Effect.andThen(
      Effect.fail(
        peerFailure(
          "Unable to persist or recover the linked task.",
          "HISTORY_PERSISTENCE_DEGRADED",
          "delegation",
          "unknown",
          true,
        ),
      ),
    ),
  );

export const scopedRequestId = (digest: Digest.Digest["Service"], namespace: string, key: string) =>
  digest.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${key}`)).pipe(
    Effect.map((bytes) => `fwd:${Hex.encode(bytes)}`),
    Effect.orDie,
  );

const initialObservation = (task: OrchestrationV2Subagent): Observation => {
  const runIds = task.remoteChild?.runId === undefined ? [] : [task.remoteChild.runId];
  return {
    connectionState: "recovering",
    requestedModel: task.model,
    requestedProviderInstanceId: task.providerInstanceId,
    activeRunIds: task.result === null ? runIds : [],
    acceptedRunIds: runIds,
  };
};

// Intent and remote identity outlive the link. Deleting a link must not delete an owed stop.
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const locks = yield* KeyedLock.make<string>();
  const setup = yield* Effect.cached(
    Effect.gen(function* () {
      yield* sql`CREATE TABLE IF NOT EXISTS peer_delegation_intents (
        operation_id TEXT PRIMARY KEY,
        parent_thread_id TEXT NOT NULL,
        target_environment_id TEXT NOT NULL,
        state TEXT NOT NULL,
        remote_stop_state TEXT NOT NULL,
        payload_json TEXT NOT NULL
      )`;
      yield* sql`CREATE INDEX IF NOT EXISTS peer_delegation_pending
      ON peer_delegation_intents (state, remote_stop_state) WHERE state <> 'registered'`;
      yield* sql`CREATE INDEX IF NOT EXISTS peer_delegation_child
      ON peer_delegation_intents (parent_thread_id, target_environment_id,
        json_extract(payload_json, '$.remoteChild.threadId')) WHERE state = 'registered'`;
      yield* sql`CREATE TABLE IF NOT EXISTS peer_delegation_tracking (
        task_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL
      )`;
    }).pipe(Effect.catch(storageError)),
  );

  const find = Effect.fn("RemoteDelegationState.find")(function* (operationId: string) {
    yield* setup;
    const rows = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM peer_delegation_intents WHERE operation_id = ${operationId}
    `.pipe(Effect.catch(storageError));
    return rows[0] === undefined
      ? undefined
      : yield* decodeIntent(rows[0].payload_json).pipe(Effect.catch(storageError));
  });

  const rootTask = Effect.fn("RemoteDelegationState.rootTask")(function* (
    parent: ThreadId,
    environment: EnvironmentId,
    child: ThreadId,
  ) {
    yield* setup;
    const rows = yield* sql<{ id: string }>`
      SELECT json_extract(payload_json, '$.taskId') AS id FROM peer_delegation_intents
      WHERE parent_thread_id = ${parent} AND target_environment_id = ${environment}
        AND state = 'registered' AND json_extract(payload_json, '$.remoteChild.threadId') = ${child}
      LIMIT 1
    `.pipe(Effect.catch(storageError));
    if (rows[0] !== undefined) return NodeId.make(rows[0].id);
  });

  const pending = Effect.gen(function* () {
    yield* setup;
    const rows = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM peer_delegation_intents
      WHERE state <> 'registered' AND remote_stop_state <> 'confirmed'
    `.pipe(Effect.catch(storageError));
    return yield* Effect.forEach(rows, (row) => decodeIntent(row.payload_json)).pipe(
      Effect.catch(storageError),
    );
  });

  const begin = Effect.fn("RemoteDelegationState.begin")(function* (launch: Launch) {
    yield* setup;
    const intent: Intent = { ...launch, state: "launching", remoteStopState: "not_requested" };
    const data = yield* encodeIntent(intent).pipe(Effect.catch(storageError));
    const rows = yield* sql<{ operation_id: string }>`
      INSERT INTO peer_delegation_intents
        (operation_id, parent_thread_id, target_environment_id, state, remote_stop_state, payload_json)
      VALUES (${intent.operationId}, ${intent.parentThreadId}, ${intent.targetEnvironmentId},
        ${intent.state}, ${intent.remoteStopState}, ${data})
      ON CONFLICT(operation_id) DO NOTHING RETURNING operation_id
    `.pipe(Effect.catch(storageError));
    if (rows.length > 0) return { fresh: true, intent };
    const previous = yield* find(launch.operationId);
    if (
      previous === undefined ||
      previous.requestDigest !== launch.requestDigest ||
      previous.parentThreadId !== launch.parentThreadId ||
      previous.targetEnvironmentId !== launch.targetEnvironmentId
    ) {
      return yield* peerFailure(
        "The request key already names a different delegation.",
        "IDEMPOTENCY_CONFLICT",
        "launch",
        "not_submitted",
        false,
        "invalid_request",
      );
    }
    return { fresh: false, intent: previous };
  });

  // Only a refusal that proves nothing was submitted may release the key.
  const release = Effect.fn("RemoteDelegationState.release")(function* (intent: Intent) {
    const data = yield* encodeIntent(intent).pipe(Effect.catch(storageError));
    yield* sql`DELETE FROM peer_delegation_intents
      WHERE operation_id = ${intent.operationId} AND state = 'launching' AND payload_json = ${data}`.pipe(
      Effect.catch(storageError),
    );
  });

  const updateIntent = Effect.fn("RemoteDelegationState.updateIntent")(function* (
    previous: Intent,
    patch: Partial<
      Pick<
        Intent,
        "state" | "remoteStopState" | "remoteChild" | "taskId" | "failure" | "launchStatus"
      >
    >,
  ) {
    const next = {
      ...previous,
      ...patch,
      // Once a receipt exists, the task projection owns the prompt.
      ...(patch.state === "registered" || patch.remoteStopState === "confirmed"
        ? { task: undefined }
        : {}),
    };
    const before = yield* encodeIntent(previous).pipe(Effect.catch(storageError));
    const data = yield* encodeIntent(next).pipe(Effect.catch(storageError));
    const rows = yield* sql<{ operation_id: string }>`
      UPDATE peer_delegation_intents
      SET state = ${next.state}, remote_stop_state = ${next.remoteStopState}, payload_json = ${data}
      WHERE operation_id = ${previous.operationId} AND payload_json = ${before}
      RETURNING operation_id
    `.pipe(Effect.catch(storageError));
    if (rows.length !== 1)
      return yield* peerFailure(
        "The delegation changed during recovery.",
        "VERSION_CONFLICT",
        "launch",
        "unknown",
        true,
      );
    return next;
  });

  const register = Effect.fn("RemoteDelegationState.register")(function* (
    intent: Intent,
    remoteChild: OrchestrationV2RemoteTaskChild,
    taskId: NodeId,
  ) {
    const runIds = remoteChild.runId === undefined ? [] : [remoteChild.runId];
    const data = yield* encodeObservation({
      connectionState: "online",
      lastKnownStatus: intent.launchStatus,
      lastSyncedAt: DateTime.formatIso(yield* DateTime.now),
      requestedModel: intent.modelSelection.model,
      requestedProviderInstanceId: intent.modelSelection.instanceId,
      activeRunIds: runIds,
      acceptedRunIds: runIds,
    }).pipe(Effect.catch(storageError));
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* updateIntent(intent, {
            state: "registered",
            taskId,
            remoteChild,
            failure: undefined,
          });
          yield* sql`INSERT INTO peer_delegation_tracking (task_id, payload_json)
        VALUES (${taskId}, ${data}) ON CONFLICT(task_id) DO NOTHING`;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: storageError }));
  });

  const observe = Effect.fn("RemoteDelegationState.observe")(function* (
    task: OrchestrationV2Subagent,
  ) {
    yield* setup;
    const rows = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM peer_delegation_tracking WHERE task_id = ${task.id}
    `.pipe(Effect.catch(storageError));
    return rows[0] === undefined
      ? initialObservation(task)
      : yield* decodeObservation(rows[0].payload_json).pipe(Effect.catch(storageError));
  });

  const update = Effect.fn("RemoteDelegationState.update")(function* (
    task: OrchestrationV2Subagent,
    patch: (current: Observation) => Partial<Observation>,
  ) {
    yield* setup;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* observe(task);
          const next = { ...current, ...patch(current) };
          const data = yield* encodeObservation(next);
          yield* sql`INSERT INTO peer_delegation_tracking (task_id, payload_json)
        VALUES (${task.id}, ${data})
        ON CONFLICT(task_id) DO UPDATE SET payload_json = excluded.payload_json`;
          return next;
        }),
      )
      .pipe(Effect.catch(storageError));
  });

  const acceptRun = (task: OrchestrationV2Subagent, sent: OrchestratorMcpThreadSendResult) =>
    update(task, (current) =>
      current.acceptedRunIds.includes(sent.runId)
        ? {}
        : {
            activeRunIds: [...current.activeRunIds, sent.runId],
            acceptedRunIds: [...current.acceptedRunIds, sent.runId],
          },
    );

  return {
    begin,
    find,
    pending,
    rootTask,
    register,
    release,
    updateIntent,
    observe,
    update,
    acceptRun,
    operationId: (namespace: string, key: string) => scopedRequestId(digest, namespace, key),
    withOperation: <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
      locks.withLock(id, effect),
    withThread: <A, E, R>(
      parent: ThreadId,
      environment: EnvironmentId,
      child: ThreadId,
      effect: Effect.Effect<A, E, R>,
    ) => locks.withLock(canonicalJsonDigest([parent, environment, child]), effect),
  };
});
export type Store = Effect.Success<typeof make>;
