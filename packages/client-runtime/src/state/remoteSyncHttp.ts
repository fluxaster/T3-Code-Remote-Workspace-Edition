import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import type { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { createEnvironmentCommand } from "./runtime.ts";

export interface RemoteSyncHttpRequestInput {
  readonly pathname: string;
  readonly method?: "GET" | "POST" | undefined;
  readonly query?: Readonly<Record<string, string | undefined>> | undefined;
  readonly body?: Record<string, unknown> | undefined;
  readonly fallbackHttpBaseUrl?: string | undefined;
  readonly fallbackBearerToken?: string | undefined;
}

export class RemoteSyncHttpError extends Schema.TaggedError<RemoteSyncHttpError>()(
  "RemoteSyncHttpError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export function buildRemoteSyncUrl(
  baseUrl: string,
  pathname: string,
  query?: Readonly<Record<string, string | undefined>>,
): string {
  const url = new URL(pathname, baseUrl);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (typeof value === "string" && value.length > 0) {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

const executeRemoteSyncRequestOnEnvironment = Effect.fn(
  "clientRuntime.state.executeRemoteSyncRequest",
)(function* (
  input: RemoteSyncHttpRequestInput,
): Effect.fn.Return<
  Record<string, unknown>,
  RemoteSyncHttpError,
  HttpClient.HttpClient | EnvironmentSupervisor.EnvironmentSupervisor
> {
  const method = input.method ?? "GET";
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const preparedOpt = yield* SubscriptionRef.get(supervisor.prepared);
  const prepared = Option.isSome(preparedOpt) ? preparedOpt.value : null;
  let httpBaseUrl = prepared?.httpBaseUrl ?? input.fallbackHttpBaseUrl ?? null;
  if (!httpBaseUrl) {
    return yield* new RemoteSyncHttpError({
      detail: "Target environment HTTP connection is unavailable.",
    });
  }

  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuth = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  const baseHttpClient = yield* HttpClient.HttpClient;

  let rejectedAccessToken: string | undefined;
  for (;;) {
    let authorization = prepared?.httpAuthorization ?? null;
    if (authorization?._tag === "Dpop") {
      if (Option.isNone(remoteAuth) || Option.isNone(signer)) {
        return yield* new RemoteSyncHttpError({
          detail: "No DPoP authorization service is available for this environment.",
        });
      }
      const direct = authorization.directConnection;
      if (direct !== undefined) {
        authorization = yield* remoteAuth.value
          .authorizeDirectDpopHttp(direct, rejectedAccessToken)
          .pipe(
            Effect.mapError(
              (err) =>
                new RemoteSyncHttpError({
                  detail:
                    err instanceof Error ? err.message : "Could not authorize environment request.",
                }),
            ),
          );
      } else {
        const current = yield* remoteAuth.value
          .authorizeDpopHttp({
            expectedEnvironmentId: prepared!.environmentId,
            ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new RemoteSyncHttpError({
                  detail:
                    err instanceof Error ? err.message : "Could not authorize environment request.",
                }),
            ),
          );
        if (prepared?.target._tag === "RelayConnectionTarget") {
          httpBaseUrl = current.httpBaseUrl;
        }
        authorization = current.httpAuthorization;
      }
    }

    const requestUrl = buildRemoteSyncUrl(httpBaseUrl, input.pathname, input.query);
    const headers: Record<string, string> = {};
    if (authorization?._tag === "Dpop") {
      if (Option.isNone(signer)) {
        return yield* new RemoteSyncHttpError({
          detail: "No DPoP signer is available for this environment.",
        });
      }
      const proof = yield* signer.value
        .createProof({ method, url: requestUrl, accessToken: authorization.accessToken })
        .pipe(
          Effect.mapError(
            (err) =>
              new RemoteSyncHttpError({
                detail: err instanceof Error ? err.message : "Could not sign DPoP request proof.",
              }),
          ),
        );
      headers.authorization = `DPoP ${authorization.accessToken}`;
      headers.dpop = proof;
    } else if (authorization?._tag === "Bearer") {
      headers.authorization = `Bearer ${authorization.token}`;
    } else if (input.fallbackBearerToken) {
      headers.authorization = `Bearer ${input.fallbackBearerToken}`;
    }

    let req =
      method === "POST" ? HttpClientRequest.post(requestUrl) : HttpClientRequest.get(requestUrl);
    req = HttpClientRequest.setHeaders(req, headers);
    if (input.body !== undefined) {
      req = HttpClientRequest.bodyJsonUnsafe(req, input.body);
    }

    const response = yield* baseHttpClient.execute(req).pipe(
      Effect.mapError(
        (err) =>
          new RemoteSyncHttpError({
            detail: err instanceof Error ? err.message : "Remote sync HTTP request failed.",
          }),
      ),
    );

    if (
      response.status === 401 &&
      authorization?._tag === "Dpop" &&
      rejectedAccessToken === undefined
    ) {
      rejectedAccessToken = authorization.accessToken;
      continue;
    }

    const parsedJson = yield* response.json.pipe(
      Effect.mapError((error) => new RemoteSyncHttpError({ detail: error.message })),
    );
    const data =
      parsedJson !== null && typeof parsedJson === "object" && !Array.isArray(parsedJson)
        ? (parsedJson as Record<string, unknown> & { ok?: boolean; error?: string })
        : {};
    if (response.status < 200 || response.status >= 300 || data.ok === false) {
      return yield* new RemoteSyncHttpError({
        detail:
          typeof data.error === "string" && data.error.trim().length > 0
            ? data.error
            : `HTTP ${response.status}`,
      });
    }
    return data;
  }
});

/** Runs an authenticated `/api/remote-sync/*` request (Bearer, DPoP direct/relay, or primary fallback). */
export function createRemoteSyncHttpCommand<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return createEnvironmentCommand(runtime, {
    label: "environment-data:remote-sync:http",
    execute: (input: RemoteSyncHttpRequestInput) => executeRemoteSyncRequestOnEnvironment(input),
  });
}
