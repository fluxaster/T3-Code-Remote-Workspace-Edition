import {
  createRemoteSyncHttpCommand,
  type RemoteSyncHttpRequestInput,
} from "@t3tools/client-runtime/state/remoteSyncHttp";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPreparedConnection } from "./session";

const remoteSyncHttpCommand = createRemoteSyncHttpCommand(connectionAtomRuntime);

export interface RemoteSyncHttpTarget {
  readonly environmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly httpBaseUrl: string | null;
}

export interface RemoteSyncHttpOptions {
  readonly signal?: AbortSignal;
  readonly method?: "GET" | "POST";
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly body?: Record<string, unknown>;
}

/** Calls a `/api/remote-sync/*` endpoint via the active environment's Bearer, DPoP, or primary session (R26-P1-02). */
export async function callEnvironmentRemoteSyncApi<TResponse>(
  target: RemoteSyncHttpTarget,
  pathname: string,
  opts: RemoteSyncHttpOptions = {},
): Promise<TResponse> {
  opts.signal?.throwIfAborted();
  const connection = readPreparedConnection(target.environmentId);
  const isPrimary =
    target.primaryEnvironmentId === null || target.environmentId === target.primaryEnvironmentId;
  const fallbackHttpBaseUrl =
    connection?.httpBaseUrl ??
    target.httpBaseUrl ??
    (isPrimary ? new URL(resolvePrimaryEnvironmentHttpUrl("/")).origin : undefined);
  const fallbackBearerToken =
    connection?.httpAuthorization == null && isPrimary
      ? ((await readDesktopPrimaryBearerToken()) ?? undefined)
      : undefined;

  const input: RemoteSyncHttpRequestInput = {
    pathname,
    ...(opts.method ? { method: opts.method } : {}),
    ...(opts.query ? { query: opts.query } : {}),
    ...(opts.body !== undefined ? { body: opts.body } : {}),
    ...(fallbackHttpBaseUrl ? { fallbackHttpBaseUrl } : {}),
    ...(fallbackBearerToken ? { fallbackBearerToken } : {}),
  };

  const result = await runAtomCommand(
    appAtomRegistry,
    remoteSyncHttpCommand,
    { environmentId: target.environmentId, input },
    { reportFailure: false, signal: opts.signal },
  );
  if (result._tag === "Success") {
    return result.value as TResponse;
  }
  const failure = squashAtomCommandFailure(result);
  throw failure instanceof Error ? failure : new Error(String(failure));
}
