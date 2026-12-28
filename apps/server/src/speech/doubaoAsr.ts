import {
  CloudSpeechError,
  type SpeechStreamText,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { speechRecognitionWords } from "./customWords.ts";
import { encodeDoubaoJson, openDoubaoTransport, readDoubaoBody } from "./doubaoTransport.ts";

type Connection = { readonly baseUrl: string; readonly apiKey: string };

function recognitionError(status?: number, type?: string, code?: string) {
  let reason: CloudSpeechError["reason"] = "unavailable";
  if (
    status === 403 ||
    status === 402 ||
    type === "authorization_error" ||
    code === "service_not_enabled" ||
    code === "permission_denied" ||
    code === "model_access_denied" ||
    code === "45000030"
  )
    reason = "service-not-enabled";
  else if (status === 401 || type === "authentication_error" || code === "invalid_api_key")
    reason = "rejected-key";
  else if (status === 429 || type === "rate_limit_error") reason = "rate-limit";
  else if (status === 408 || code === "audio_input_timeout") reason = "timeout";
  else if (code === "45000151" || code === "invalid_audio" || code === "unsupported_audio_format")
    reason = "unsupported-format";
  return new CloudSpeechError({ provider: "doubao", reason });
}

const decodeFlash = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.Struct({ text: Schema.String }),
    }),
  ),
);

const vocabulary = (options: SpeechTranscriptionOptions) =>
  speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  );

export const doubaoFlash = Effect.fn("DoubaoSpeech.flash")(function* (
  connection: Connection,
  wav: Uint8Array,
  options: SpeechTranscriptionOptions,
) {
  if (!wav.length || wav.length > 100 * 1024 * 1024)
    return yield* recognitionError(400, undefined, "invalid_audio");
  const transport = yield* openDoubaoTransport(connection.baseUrl);
  const words = vocabulary(options);
  const context = words.length
    ? yield* encodeDoubaoJson({ hotwords: words.map((word) => ({ word })) }).pipe(
        Effect.mapError(() => recognitionError()),
      )
    : undefined;
  const response = yield* transport.post(
    "/api/v3/auc/bigmodel/recognize/flash",
    {
      "X-Api-Key": connection.apiKey,
      "X-Api-Resource-Id": "volc.bigasr.auc_turbo",
      "X-Api-Request-Id": SecureRandom.uuidV4Unsafe(),
      "X-Api-Sequence": "-1",
    },
    {
      user: { uid: "t3-dictation" },
      audio: { data: Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString("base64") },
      request: {
        model_name: "bigmodel",
        enable_itn: true,
        enable_punc: true,
        enable_ddc: false,
        ...(context ? { corpus: { context } } : {}),
      },
    },
    (timeout) => recognitionError(timeout ? 408 : undefined),
  );
  const status = response.headers.get("x-api-status-code");
  if (response.status === 200 && status === "20000003") return "";
  if (response.status !== 200 || status !== "20000000")
    return yield* recognitionError(response.status, undefined, status ?? undefined);
  const result = decodeFlash(
    yield* readDoubaoBody(response.chunks, 8 * 1024 * 1024, recognitionError()),
  );
  if (Option.isNone(result)) return yield* recognitionError();
  return result.value.result.text;
}, Effect.scoped);

const decodeEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      item_id: Schema.optionalKey(Schema.String),
      partial_transcript: Schema.optionalKey(Schema.String),
      transcript: Schema.optionalKey(Schema.String),
      error: Schema.optionalKey(
        Schema.Struct({
          type: Schema.optionalKey(Schema.String),
          code: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
);

export interface DoubaoRecognition {
  readonly feed: (pcm: Uint8Array) => Effect.Effect<void, CloudSpeechError>;
  readonly finish: Effect.Effect<string, CloudSpeechError>;
  readonly updates: Stream.Stream<SpeechStreamText, CloudSpeechError>;
}

const withDeadline = <A>(effect: Effect.Effect<A, CloudSpeechError>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.fail(recognitionError(408)),
    }),
  );

export const openDoubaoAsr = Effect.fn("DoubaoSpeech.openRealtime")(function* (
  connection: Connection,
  options: SpeechTranscriptionOptions,
) {
  const transport = yield* openDoubaoTransport(connection.baseUrl);
  const opened = yield* Deferred.make<void, CloudSpeechError>();
  const complete = yield* Deferred.make<string, CloudSpeechError>();
  const incoming = yield* Queue.bounded<string, CloudSpeechError>(128);
  const updates = yield* Queue.sliding<SpeechStreamText, CloudSpeechError | Cause.Done>(4);
  const fail = (error: CloudSpeechError) => {
    Deferred.doneUnsafe(opened, Effect.fail(error));
    Queue.failCauseUnsafe(incoming, Cause.fail(error));
  };
  let rejectedStatus: number | undefined;
  const socket = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        transport.connect(
          "/api/v3/speech-to-text/realtime",
          { "X-Api-Key": connection.apiKey },
          (status) => {
            rejectedStatus = status;
          },
        ),
      catch: () => recognitionError(),
    }),
    (client) =>
      Effect.sync(() => {
        client.onopen = client.onerror = client.onmessage = client.onclose = null;
        client.close();
        Queue.shutdownUnsafe(incoming);
        Queue.shutdownUnsafe(updates);
      }),
  );
  socket.onopen = () => Deferred.doneUnsafe(opened, Effect.void);
  socket.onerror = () => fail(recognitionError(rejectedStatus));
  socket.onclose = (event) =>
    fail(recognitionError(rejectedStatus ?? (event.code === 1008 ? 403 : undefined)));
  socket.onmessage = ({ data }) => {
    if (typeof data !== "string" || data.length > 256_000 || !Queue.offerUnsafe(incoming, data))
      fail(recognitionError());
  };
  const send = (type: string, fields?: Record<string, unknown>) =>
    encodeDoubaoJson({ type, event_id: SecureRandom.uuidV4Unsafe(), ...fields }).pipe(
      Effect.mapError(() => recognitionError()),
      Effect.flatMap((frame) =>
        Effect.try({
          try: () => {
            if (socket.readyState !== socket.OPEN || socket.bufferedAmount > 512 * 1024)
              throw recognitionError();
            socket.send(frame);
          },
          catch: () => recognitionError(),
        }),
      ),
    );
  const read = Effect.fnUntraced(function* () {
    const parsed = decodeEvent(yield* Queue.take(incoming));
    if (Option.isNone(parsed)) return yield* recognitionError();
    const event = parsed.value;
    if (event.type === "error" || event.type === "session.failed")
      return yield* recognitionError(undefined, event.error?.type, event.error?.code);
    return event;
  });
  const keywords = vocabulary(options);
  yield* withDeadline(
    Effect.gen(function* () {
      yield* Deferred.await(opened);
      yield* send("session.create", {
        session: {
          type: "transcription",
          audio: {
            input: {
              format: { type: "pcm", rate: 16_000 },
              transcription: {
                model: "seed-asr-realtime-2.0",
                delay: "high",
                ...(keywords.length ? { keywords } : {}),
              },
              turn_detection: { type: "server_vad", silence_duration_ms: 800 },
            },
          },
        },
      });
      if ((yield* read()).type !== "session.created") return yield* recognitionError();
    }),
  );
  let closing = false;
  const items = new Map<string, { text: string; done: boolean }>();
  const transcript = () => {
    let committed = "";
    let tentative = "";
    let open = false;
    for (const item of items.values()) {
      open ||= !item.done;
      if (open) tentative += item.text;
      else committed += item.text;
    }
    return { committed, tentative };
  };
  const receive = Effect.gen(function* () {
    while (true) {
      const event = yield* read();
      if (event.type === "session.closed") {
        if (!closing) return yield* recognitionError();
        const result = transcript();
        if (result.tentative) return yield* recognitionError();
        yield* Deferred.succeed(complete, result.committed);
        yield* Queue.end(updates);
        socket.close();
        return;
      }
      const id = event.item_id;
      if (event.type === "input_audio_buffer.speech_started" && id && !items.has(id))
        items.set(id, { text: "", done: false });
      const done = event.type === "conversation.item.input_audio_transcription.completed";
      if (!done && event.type !== "conversation.item.input_audio_transcription.partial") continue;
      const text = done ? event.transcript : event.partial_transcript;
      if (!id || text === undefined) return yield* recognitionError();
      if (items.get(id)?.done) continue;
      items.set(id, { text, done });
      yield* Queue.offer(updates, transcript());
    }
  });
  yield* receive.pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Deferred.fail(complete, error);
        yield* Queue.fail(updates, error);
        socket.close();
      }),
    ),
    Effect.forkScoped,
  );
  return {
    updates: Stream.fromQueue(updates),
    feed: Effect.fnUntraced(function* (pcm: Uint8Array) {
      if (closing || !pcm.length || pcm.byteLength % 2)
        return yield* recognitionError(400, undefined, "invalid_audio");
      // 40 ms of mono PCM16 at 16 kHz. One T3 frame can carry multiple appends.
      for (let offset = 0; offset < pcm.length; offset += 1280) {
        const chunk = pcm.subarray(offset, offset + 1280);
        yield* send("input_audio_buffer.append", { audio: Buffer.from(chunk).toString("base64") });
      }
    }),
    finish: Effect.gen(function* () {
      if (!closing) {
        closing = true;
        yield* send("session.close");
      }
      return yield* withDeadline(Deferred.await(complete));
    }),
  } satisfies DoubaoRecognition;
});
