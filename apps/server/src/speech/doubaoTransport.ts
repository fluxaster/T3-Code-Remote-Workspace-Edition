import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { loadUndici } from "../outboundHttp.ts";

export const encodeDoubaoJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export function isDoubaoDirectHost(host: string) {
  return (
    /(?:^|\.)(?:volces\.com|volcengine\.com|bytedance\.com)$/i.test(host) ||
    ["localhost", "127.0.0.1", "[::1]"].includes(host)
  );
}

/** A read-aloud job reuses one pool across segments. Never replace the process dispatcher. */
export const openDoubaoTransport = Effect.fn("DoubaoSpeech.openTransport")(function* (
  baseUrl: string,
) {
  const undici = loadUndici();
  const direct = isDoubaoDirectHost(new URL(baseUrl).hostname);
  const dispatcher = direct
    ? yield* Effect.acquireRelease(
        Effect.sync(() => new undici.Agent({ allowH2: false, connect: { timeout: 8000 } })),
        (agent) => Effect.promise(() => agent.destroy()),
      )
    : undici.getGlobalDispatcher();
  return {
    connect: (
      path: string,
      headers: Record<string, string>,
      rejected: (status: number) => void,
    ) => {
      const url = new URL(baseUrl + path);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      // WebSocket error events hide non-101 statuses. Observe this handshake only, without reading the body.
      const handshake = dispatcher.compose(
        (dispatch) => (options, handler) =>
          dispatch(options, {
            onRequestStart: (...args) => handler.onRequestStart?.(...args),
            onRequestUpgrade: (...args) => handler.onRequestUpgrade?.(...args),
            onResponseStart: (...args) => {
              if (args[1] >= 300) rejected(args[1]);
              handler.onResponseStart?.(...args);
            },
            onResponseData: (...args) => handler.onResponseData?.(...args),
            onResponseEnd: (...args) => handler.onResponseEnd?.(...args),
            onResponseError: (...args) => handler.onResponseError?.(...args),
          }),
      );
      return new undici.WebSocket(url, { headers, dispatcher: handshake });
    },
    post: Effect.fn("DoubaoSpeech.post")(function* <E>(
      path: string,
      headers: Record<string, string>,
      body: unknown,
      failure: (timeout: boolean) => E,
    ) {
      const controller = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (control) => Effect.sync(() => control.abort()),
      );
      const encoded = yield* encodeDoubaoJson(body).pipe(Effect.mapError(() => failure(false)));
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          undici.fetch(baseUrl + path, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...headers },
            body: encoded,
            redirect: "error",
            dispatcher,
            signal: AbortSignal.any([controller.signal, signal]),
          }),
        catch: () => failure(false),
      }).pipe(
        Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.fail(failure(true)) }),
      );
      const responseBody = response.body;
      const chunks = responseBody
        ? Stream.fromReadableStream({
            evaluate: () => responseBody as ReadableStream<Uint8Array>,
            onError: () => failure(false),
          }).pipe(
            Stream.timeoutOrElse({
              duration: "30 seconds",
              orElse: () => Stream.fail(failure(true)),
            }),
          )
        : Stream.empty;
      return { status: response.status, headers: response.headers, chunks };
    }),
  };
});

export type DoubaoTransport = Effect.Success<ReturnType<typeof openDoubaoTransport>>;

export const readDoubaoBody = Effect.fn("DoubaoSpeech.readBody")(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
  limit: number,
  failure: E,
) {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  yield* Stream.runForEach(stream, (chunk) => {
    bytes += chunk.length;
    if (bytes > limit) return Effect.fail(failure);
    chunks.push(chunk);
    return Effect.void;
  });
  return Buffer.concat(chunks, bytes).toString("utf8");
});
