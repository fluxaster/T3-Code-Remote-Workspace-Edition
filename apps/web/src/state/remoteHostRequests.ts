import { callEnvironmentRemoteSyncApi, type RemoteSyncHttpTarget } from "./remoteSyncHttp";

type Resource = "snapshots" | "accounts" | "shared-catalog";

export async function runRemoteHostAction(
  busy: (value: boolean) => void,
  operation: () => Promise<void>,
  onError?: (error: unknown) => void,
) {
  busy(true);
  try {
    await operation();
  } catch (error) {
    if (!onError) throw error;
    onError(error);
  } finally {
    busy(false);
  }
}

export function createRemoteHostReads() {
  const current = new Map<Resource, AbortController>();
  function cancel(resource: Resource) {
    const pending = current.get(resource);
    current.delete(resource);
    pending?.abort();
  }
  async function read<Response>(
    target: RemoteSyncHttpTarget,
    instanceId: string,
    resource: Resource,
    busy: (value: boolean) => void,
    apply: (response: Response) => void,
    fail: (error: unknown) => void,
  ) {
    cancel(resource);
    const request = new AbortController();
    current.set(resource, request);
    busy(true);
    try {
      const response = await callEnvironmentRemoteSyncApi<Response>(
        target,
        `/api/remote-sync/${resource}`,
        {
          query: { instanceId },
          signal: request.signal,
        },
      );
      if (current.get(resource) === request) apply(response);
    } catch (error) {
      if (current.get(resource) === request) fail(error);
    } finally {
      if (current.get(resource) === request) {
        current.delete(resource);
        busy(false);
      }
    }
  }
  function cancelAll() {
    for (const resource of current.keys()) cancel(resource);
  }
  return { read, cancel, cancelAll };
}
