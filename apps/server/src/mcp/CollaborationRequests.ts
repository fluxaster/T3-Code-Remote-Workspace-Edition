import {
  canonicalJsonDigest,
  collaborationAttachmentFields,
  type EnvironmentId,
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { failure } from "./CollaborationErrorMapper.ts";
import { firstLineTitle } from "./firstLineTitle.ts";
import {
  hasArtifacts,
  type ArtifactInput,
  type make as makeArtifacts,
} from "./TaskArtifactBridge.ts";
import { TaskResult } from "./TaskResultDelivery.ts";

export const conflict = () =>
  failure(
    "invalid_request",
    "This clientRequestId already identifies a different request. Use a new id for new work.",
    "IDEMPOTENCY_CONFLICT",
    { stage: "request" },
  );

export const afterSubmission = (error: OrchestratorMcpFailure) =>
  error.commitState === "not_submitted"
    ? new OrchestratorMcpFailure({ ...error, commitState: "accepted" })
    : error;

const unavailable = () =>
  failure(
    "orchestration_error",
    "Could not verify the request receipt.",
    "HISTORY_PERSISTENCE_DEGRADED",
    { stage: "request", commitState: "unknown", retryable: true },
  );
const unconfirmed = () =>
  failure(
    "orchestration_error",
    "Could not confirm the operation receipt. Retry with the same clientRequestId.",
    "DELIVERY_UNCONFIRMED",
    { stage: "receipt", commitState: "unknown", retryable: true },
  );

function normalizeDelegate(input: OrchestratorMcpDelegateTaskInput) {
  const { target, timeoutMs: _timeout, ...request } = input;
  return {
    ...request,
    title: firstLineTitle(input.title),
    role: input.role ?? "general",
    mode: input.mode ?? "async",
    isolation: input.isolation ?? "shared",
    interactionMode: input.interactionMode ?? "inherit",
    runtimeMode: input.runtimeMode ?? "inherit",
    target: { ...target, options: target?.options?.toSorted((a, b) => a.id.localeCompare(b.id)) },
  };
}

function normalizeSend(input: OrchestratorMcpThreadSendInput) {
  return { ...input, mode: input.mode ?? "auto", freshContext: input.freshContext ?? false };
}

const stagedFiles = Schema.fromJsonString(Schema.Struct(collaborationAttachmentFields));
const encodeFiles = Schema.encodeEffect(stagedFiles);
const decodeFiles = Schema.decodeEffect(stagedFiles);

export const make = Effect.fn("CollaborationRequests.make")(function* (
  bridge: Effect.Success<typeof makeArtifacts>,
) {
  const sql = yield* SqlClient.SqlClient;
  const locks = yield* KeyedLock.make<string>();
  const setup = yield* Effect.cached(
    sql`CREATE TABLE IF NOT EXISTS mcp_collaboration_requests (
      request_key TEXT PRIMARY KEY, request_digest TEXT NOT NULL, staged TEXT, receipt TEXT
    )`.pipe(Effect.mapError(unavailable)),
  );

  // Keep the fingerprint before submission. A crash here replays the same orchestration command.
  function operation<
    Input extends ArtifactInput & { readonly clientRequestId?: string | undefined },
    Output,
  >(name: string, normalize: (input: Input) => unknown, codec: Schema.Codec<Output, string>) {
    const encode = Schema.encodeEffect(codec);
    const decode = Schema.decodeEffect(codec);
    return Effect.fn("CollaborationRequests.execute")(function* <R>(
      scope: McpInvocationScope,
      input: Input,
      action: (prepared: Input) => Effect.Effect<Output, OrchestratorMcpFailure, R>,
      destination?: EnvironmentId,
    ) {
      const peer = hasArtifacts(input) ? destination : undefined;
      const discard = (staged: ArtifactInput) =>
        peer === undefined
          ? Effect.void
          : bridge.discard(scope, peer, staged.attachments?.map((file) => file.id) ?? []);
      if (!input.clientRequestId) {
        if (peer === undefined) return yield* action(input);
        const staged = yield* bridge.stage(scope, peer, input);
        return yield* action({ ...input, ...staged }).pipe(Effect.tap(() => discard(staged)));
      }
      const key = canonicalJsonDigest([
        scope.environmentId,
        scope.requestNamespace,
        name,
        input.clientRequestId,
      ]);
      const digest = canonicalJsonDigest(normalize(input));
      yield* setup;
      return yield* locks.withLock(
        key,
        Effect.gen(function* () {
          const inserted =
            yield* sql`INSERT INTO mcp_collaboration_requests(request_key, request_digest)
          VALUES (${key}, ${digest}) ON CONFLICT(request_key) DO NOTHING RETURNING request_key`.pipe(
              Effect.mapError(unavailable),
            );
          const [row] = yield* sql<{
            request_digest: string;
            staged: string | null;
            receipt: string | null;
          }>`
          SELECT request_digest, staged, receipt FROM mcp_collaboration_requests WHERE request_key = ${key}
        `.pipe(Effect.mapError(unavailable));
          if (!row) return yield* unavailable();
          if (row.request_digest !== digest) return yield* conflict();
          if (row.receipt !== null)
            return yield* decode(row.receipt).pipe(Effect.mapError(unavailable));
          // The receiver fingerprints the staged ids. Preserve those ids until the receipt is durable.
          let staged: ArtifactInput | undefined;
          const submit = Effect.gen(function* () {
            if (peer !== undefined) {
              if (row.staged !== null) {
                staged = yield* decodeFiles(row.staged).pipe(Effect.mapError(unavailable));
              } else {
                staged = yield* bridge.stage(scope, peer, input);
                const payload = yield* encodeFiles(staged).pipe(Effect.mapError(unavailable));
                yield* sql`UPDATE mcp_collaboration_requests SET staged = ${payload}
              WHERE request_key = ${key} AND request_digest = ${digest}`.pipe(
                  Effect.mapError(unavailable),
                );
              }
            }
            return yield* action(staged ? { ...input, ...staged } : input);
          });
          const result = yield* submit.pipe(
            Effect.tapError((error) => {
              // A retry's preflight cannot rule out submission by an earlier attempt.
              if (!inserted.length || error.commitState !== "not_submitted") return Effect.void;
              return sql`DELETE FROM mcp_collaboration_requests
              WHERE request_key = ${key} AND request_digest = ${digest} AND receipt IS NULL`.pipe(
                Effect.mapError(unavailable),
                Effect.andThen(staged ? discard(staged) : Effect.void),
                Effect.uninterruptible,
              );
            }),
          );
          const receipt = yield* encode(result).pipe(Effect.mapError(unconfirmed));
          yield* sql`UPDATE mcp_collaboration_requests SET receipt = ${receipt}, staged = NULL
          WHERE request_key = ${key} AND request_digest = ${digest} AND receipt IS NULL`.pipe(
            Effect.mapError(unconfirmed),
            Effect.uninterruptible,
          );
          if (staged) yield* discard(staged);
          return result;
        }),
      );
    });
  }
  return {
    delegate: operation("delegate", normalizeDelegate, Schema.fromJsonString(TaskResult)),
    send: operation("send", normalizeSend, Schema.fromJsonString(OrchestratorMcpThreadSendResult)),
  };
});
