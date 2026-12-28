import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { it } from "@effect/vitest";
import {
  CloudSpeechError,
  DEFAULT_DOUBAO_NARRATION,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  DOUBAO_TTS_MODEL,
  DOUBAO_TTS_VOICE,
  SecretProviderId,
  SpeechSynthesisError,
  doubaoBindingId,
  type SpeechSynthesisRequest,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The upstream fixture serves HTTP and WebSocket upgrades on the same ephemeral port.
import * as NodeHttp from "node:http";
import { expect } from "vite-plus/test";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import { makeLocalSpeechSynthesis } from "./speechTestLayers.ts";
import * as SpeechAligner from "./SpeechAligner.ts";
import * as SpeechSynthesisStreams from "./synthesisStreams.ts";
import { MP3_ENCODER_DELAY_SAMPLES } from "./synthesisTimings.ts";

const token = () => SecureRandom.uuidV4Unsafe();
const encodeSynthesisError = Schema.encodeEffect(SpeechSynthesisError);
const encodeAsrError = Schema.encodeEffect(CloudSpeechError);
const services = (read: () => string = token) =>
  CloudSpeech.layer.pipe(
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(
      Layer.succeed(SecretResolver.SecretResolver, {
        read: () => Effect.sync(() => [read()]),
        label: () => Effect.succeed("test"),
        invalidate: () => Effect.void,
      }),
    ),
    Layer.provide(NodeServices.layer),
  );

type Recorded = {
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: {
    text: string;
    session_id: string;
    audio?: { data: string };
    req_params?: { text: string };
  };
};

const upstream = Effect.fn("test.doubao.upstream")(function* (
  respond: (record: Recorded, response: NodeHttp.ServerResponse, count: number) => void,
) {
  const calls: Recorded[] = [];
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeHttp.createServer((request, response) => {
        const bytes: Buffer[] = [];
        request.on("data", (chunk: Buffer) => bytes.push(chunk));
        request.on("end", () => {
          const record = {
            path: request.url!,
            headers: request.headers,
            body: JSON.parse(Buffer.concat(bytes).toString("utf8")) as Recorded["body"],
          };
          calls.push(record);
          respond(record, response, calls.length);
        });
      }),
    ),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
  );
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No speech test port");
  const baseUrl = "http://127.0.0.1:" + address.port;
  const settings = yield* ServerSettings.ServerSettingsService;
  const saved = yield* settings.updateSettings({
    doubaoSpeech: { ttsBaseUrl: baseUrl, asrBaseUrl: baseUrl },
  });
  const bindingId = doubaoBindingId(saved.doubaoSpeech);
  const cloud = yield* CloudSpeech.CloudSpeech;
  const key = token();
  yield* cloud.setKey("doubao", Redacted.make(key));
  return { calls, server, cloud, key, bindingId, settings };
});

const audio = Buffer.alloc(9600, 16).toString("base64");
const respondWithAudio = ({ body }: Recorded, response: NodeHttp.ServerResponse) => {
  const words = [{ word: body.text.replace(/[。！]/gu, ""), startTime: 0.01, endTime: 0.19 }];
  const lines = [
    { event: "ready" },
    { event: "audio", audio },
    { event: "alignment", words },
    { event: "final", is_final: true, reason: "TTS_STREAM_FINAL_REASON_CLOSED" },
  ];
  const bytes = Buffer.from(lines.map((item) => JSON.stringify(item)).join("\n"));
  response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  response.write(bytes.subarray(0, 42));
  response.end(bytes.subarray(42));
};
const request = (bindingId: string): SpeechSynthesisRequest => ({
  text: "云舟。\n重新开始！",
  model: "",
  voice: "",
  speed: 1,
  language: "zh-CN",
  doubao: { ...DEFAULT_DOUBAO_NARRATION, bindingId },
});

it.live(
  "streams the native Doubao catalog, serial requests, timings and cache through CloudSpeech",
  () => {
    const key = token();
    return Effect.gen(function* () {
      const { calls, cloud, bindingId } = yield* upstream(respondWithAudio);
      yield* cloud.setKey("doubao", {
        provider: SecretProviderId.make("mock"),
        reference: "op://Mock/Speech/key",
      });
      expect(yield* cloud.configured()).toMatchObject({ doubao: true, doubaoBindingId: bindingId });
      const catalog = yield* cloud.synthesisModels("doubao");
      expect(catalog.defaultModel).toBe(DOUBAO_TTS_MODEL);
      expect(catalog.models[0]?.voices[0]).toBe(DOUBAO_TTS_VOICE);
      expect(calls).toHaveLength(0);
      const read = (patch: Partial<SpeechSynthesisRequest> = {}) =>
        cloud.stream("doubao", { ...request(bindingId), ...patch }).pipe(Stream.runCollect);
      const result = yield* read();
      const words = result.flatMap((part) => ("words" in part ? part.words : []));
      expect(result.some((part) => part instanceof Uint8Array && part.length > 0)).toBe(true);
      expect(calls).toHaveLength(2);
      const first = calls[0]!;
      expect(first.path).toBe("/api/v3/text-to-speech/" + DOUBAO_TTS_VOICE + "/streaming");
      expect(first.headers["x-api-key"]).toBe(key);
      expect(first.headers["x-api-resource-id"]).toBeUndefined();
      expect(first.headers.authorization).toBeUndefined();
      expect(first.headers["x-request-id"]).toMatch(/^[a-f0-9-]{36}$/);
      expect(first.headers["x-request-id"]).not.toBe(calls[1]!.headers["x-request-id"]);
      expect(first.body).toMatchObject({
        text: "云舟。",
        language_code: "zh",
        model_id: DOUBAO_TTS_MODEL,
        enable_subtitle: true,
        voice_settings: { speed: 1, fidelity_boost: true },
        enable_inline_tag: true,
        output_format: { format: "pcm", sample_rate: 24000 },
      });
      expect(first.body.session_id).toMatch(/^[a-f0-9-]{36}$/);
      expect(first.body.session_id).toBe(calls[1]!.body.session_id);
      expect(words.map((word) => request(bindingId).text.slice(word.start, word.end))).toEqual([
        "云",
        "舟",
        "重",
        "新",
        "开",
        "始",
      ]);
      expect(words[2]!.startSeconds).toBeCloseTo(0.21 + MP3_ENCODER_DELAY_SAMPLES / 24000, 5);
      for (const [index, word] of words.entries()) {
        expect(word.endSeconds).toBeGreaterThan(word.startSeconds);
        if (index > 0)
          expect(word.startSeconds).toBeGreaterThanOrEqual(words[index - 1]!.endSeconds);
      }
      const replay = yield* read();
      expect(replay.flatMap((part) => ("words" in part ? part.words : []))).toEqual(words);
      yield* read({ text: "重新开始！" });
      expect(calls).toHaveLength(2);
      const single = { text: "重新开始！", speed: 0.95 };
      yield* read(single);
      expect(calls).toHaveLength(3);
      const changed = {
        ...DEFAULT_DOUBAO_NARRATION,
        bindingId,
        pronunciationDictionary: { tone: ["重新/(chong2)(xin1)"] },
      };
      yield* read({ ...single, doubao: changed });
      expect(calls).toHaveLength(4);
      expect(calls[3]!.body).toMatchObject({
        pronunciation_dictionary: changed.pronunciationDictionary,
      });
      yield* read({ ...single, doubao: { ...changed, enableAudioCache: false } });
      expect(calls).toHaveLength(5);
      yield* read({ text: "Hello.", language: "en-US", voice: "clone/one + two" });
      expect(calls[5]!.path).toContain("clone%2Fone%20%2B%20two/streaming");
      expect(calls[5]!.body).toMatchObject({ language_code: "en" });
    }).pipe(Effect.scoped, Effect.provide(services(() => key)));
  },
);

it.live("uses application credentials only when legacy TTS or ICL is explicitly selected", () =>
  Effect.gen(function* () {
    const { cloud, bindingId, settings, calls } = yield* upstream((_record, response) => {
      response.end(
        JSON.stringify({ code: 0, data: audio }) + "\n" + JSON.stringify({ code: 20000000 }),
      );
    });
    const accessToken = token();
    yield* settings.updateSettings({
      cloudSpeechCredentials: { doubaoAppId: "mock-application", doubaoAccessToken: accessToken },
    });
    for (const model of ["seed-tts-2.0", "seed-icl-2.0"]) {
      yield* cloud
        .stream("doubao", { ...request(bindingId), text: "你好", model, voice: "mock-clone" })
        .pipe(Stream.runDrain);
      const call = calls.at(-1)!;
      expect(call.path).toBe("/api/v3/tts/unidirectional");
      expect(call.headers["x-api-resource-id"]).toBe(model);
      expect(call.headers["x-api-access-key"]).toBe(accessToken);
      expect(call.headers["x-api-key"]).toBeUndefined();
      expect(call.body.req_params?.text).toBe("你好");
    }
  }).pipe(Effect.scoped, Effect.provide(services())),
);

it.live("uploads a complete WAV to Flash and separates ASR permissions from TTS", () =>
  Effect.gen(function* () {
    const { calls, cloud, bindingId, key } = yield* upstream((record, response, count) => {
      if (count === 1) {
        response.writeHead(200, { "X-Api-Status-Code": "20000000" });
        response.end(JSON.stringify({ result: { text: "你好" } }));
      } else if (count === 2) {
        response.writeHead(403);
        response.end(record.headers["x-api-key"]);
      } else respondWithAudio(record, response);
    });
    const flash = cloud.transcribe(
      "doubao",
      new Uint8Array(1600),
      {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechHints: ["T3 Code"],
        doubaoBindingId: bindingId,
      },
      undefined,
      "pcm16",
    );
    expect(yield* flash).toBe("你好");
    expect(calls[0]!.path).toBe("/api/v3/auc/bigmodel/recognize/flash");
    expect(calls[0]!.headers["x-api-resource-id"]).toBe("volc.bigasr.auc_turbo");
    expect(calls[0]!.headers["x-api-sequence"]).toBe("-1");
    expect(calls[0]!.headers["x-api-key"]).toBe(key);
    expect(calls[0]!.body).toMatchObject({
      request: { corpus: { context: JSON.stringify({ hotwords: [{ word: "T3 Code" }] }) } },
    });
    const wav = Buffer.from(calls[0]!.body.audio!.data, "base64");
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(16_000);
    const error = yield* Effect.flip(flash);
    expect(error).toMatchObject({ reason: "service-not-enabled" });
    expect(error.message).toContain("Volcengine");
    expect(JSON.stringify(error)).not.toContain(key);
    yield* cloud.stream("doubao", { ...request(bindingId), text: "好" }).pipe(Stream.runDrain);
    expect(calls).toHaveLength(3);
  }).pipe(Effect.scoped, Effect.provide(services())),
);

it.live("keeps HTTP failures and encoded causes free of upstream credential echoes", () =>
  Effect.gen(function* () {
    const { cloud, bindingId, key } = yield* upstream((record, response) => {
      response.writeHead(401);
      response.end(
        JSON.stringify({
          error: { code: "invalid_api_key", message: record.headers["x-api-key"] },
        }),
      );
    });
    const failure = yield* cloud
      .stream("doubao", request(bindingId))
      .pipe(Stream.runDrain, Effect.flip);
    expect(failure).toMatchObject({ reason: "rejected-key" });
    expect(String(failure)).not.toContain(key);
    expect(JSON.stringify(failure)).not.toContain(key);
    const reported = yield* encodeSynthesisError(
      new SpeechSynthesisError({
        provider: "doubao",
        reason: "unavailable",
        cause: new Error(key),
      }),
    );
    expect(reported).not.toHaveProperty("cause");
    const asr = yield* encodeAsrError(
      new CloudSpeechError({
        provider: "doubao",
        reason: "unavailable",
        cause: new Error(key),
      }),
    );
    expect(asr).not.toHaveProperty("cause");
  }).pipe(Effect.scoped, Effect.provide(services())),
);

const realtimeServer = Effect.fn("test.doubao.realtimeServer")(function* (server: NodeHttp.Server) {
  return yield* Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocketServer({ server })),
    (ws) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const connection of ws.clients) connection.terminate();
            ws.close(() => resolve());
          }),
      ),
  );
});

it.live(
  "keeps partial transcripts independent of sends and waits for the tail after session.close",
  () =>
    Effect.gen(function* () {
      const { server, cloud, bindingId, key } = yield* upstream(respondWithAudio);
      const ws = yield* realtimeServer(server);
      const sent: { type: string; audio?: string }[] = [];
      let handshake: NodeHttp.IncomingMessage | undefined;
      const closed = Promise.withResolvers<void>();
      ws.on("connection", (socket, req) => {
        handshake = req;
        socket.on("close", () => closed.resolve());
        const reply = (type: string, fields?: Record<string, string>) =>
          socket.send(JSON.stringify({ type, ...fields }));
        socket.on("message", (raw) => {
          const event = JSON.parse(raw.toString()) as (typeof sent)[number];
          sent.push(event);
          if (event.type === "session.create") reply("session.created");
          if (event.type === "input_audio_buffer.append" && sent.length === 2) {
            for (const partial_transcript of ["重", "重新"])
              reply("conversation.item.input_audio_transcription.partial", {
                item_id: "a",
                partial_transcript,
              });
          }
          if (event.type === "session.close") {
            reply("conversation.item.input_audio_transcription.completed", {
              item_id: "a",
              transcript: "重新",
            });
            reply("conversation.item.input_audio_transcription.completed", {
              item_id: "b",
              transcript: "开始。",
            });
            reply("session.closed");
          }
        });
      });
      const session = yield* cloud.startRealtime({
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechHints: ["T3 Code"],
        doubaoBindingId: bindingId,
      });
      expect(handshake?.url).toBe("/api/v3/speech-to-text/realtime");
      expect(handshake?.headers["x-api-key"]).toBe(key);
      expect(handshake?.headers["x-api-resource-id"]).toBeUndefined();
      const updates = yield* Effect.forkChild(
        session.updates.pipe(Stream.take(2), Stream.runCollect),
      );
      yield* session.feed(new Uint8Array(2560));
      expect(yield* Fiber.join(updates)).toEqual([
        { committed: "", tentative: "重" },
        { committed: "", tentative: "重新" },
      ]);
      expect(yield* session.finish).toBe("重新开始。");
      yield* Effect.promise(() => closed.promise);
      expect(sent.map(({ type }) => type)).toEqual([
        "session.create",
        "input_audio_buffer.append",
        "input_audio_buffer.append",
        "session.close",
      ]);
      expect(sent[0]).toMatchObject({
        session: {
          audio: {
            input: {
              format: { type: "pcm", rate: 16000 },
              transcription: { model: "seed-asr-realtime-2.0", keywords: ["T3 Code"] },
            },
          },
        },
      });
      expect(Buffer.from(sent[1]!.audio!, "base64")).toHaveLength(1280);
    }).pipe(Effect.scoped, Effect.provide(services())),
);

it.live("closes a cancelled recognition and sanitizes an ASR activation error", () =>
  Effect.gen(function* () {
    const { server, cloud, bindingId, key } = yield* upstream(respondWithAudio);
    const ws = yield* realtimeServer(server);
    const closed = Promise.withResolvers<void>();
    let connections = 0;
    ws.on("connection", (socket) => {
      const first = ++connections === 1;
      if (first) socket.once("close", () => closed.resolve());
      socket.once("message", () =>
        socket.send(
          JSON.stringify(
            first
              ? { type: "session.created" }
              : { type: "session.failed", error: { type: "authorization_error", message: key } },
          ),
        ),
      );
    });
    const start = cloud.startRealtime({
      ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      doubaoBindingId: bindingId,
    });
    yield* Effect.scoped(start);
    yield* Effect.promise(() => closed.promise);
    const failure = yield* Effect.flip(Effect.scoped(start));
    expect(failure).toMatchObject({ reason: "service-not-enabled" });
    expect(JSON.stringify(failure)).not.toContain(key);
  }).pipe(Effect.scoped, Effect.provide(services())),
);

const players = SpeechSynthesisStreams.layer.pipe(
  Layer.provideMerge(services()),
  Layer.provide(SpeechAligner.layer),
  Layer.provide(
    makeLocalSpeechSynthesis({ wordTiming: Effect.die("Provider timings reached the aligner") }),
  ),
  Layer.provide(NodeCrypto.layerSecureRandom),
);

it.live(
  "prefetches just one segment and cancels an in-flight request without starting another",
  () =>
    Effect.gen(function* () {
      const third = Promise.withResolvers<void>();
      const interrupted = Promise.withResolvers<void>();
      const { calls, bindingId } = yield* upstream((record, response, count) => {
        if (count !== 3) return respondWithAudio(record, response);
        response.once("close", () => interrupted.resolve());
        third.resolve();
      });
      const streams = yield* SpeechSynthesisStreams.SpeechSynthesisStreams;
      const token = yield* streams.start(
        "doubao",
        { ...request(bindingId), text: "甲。乙。丙。丁。", paced: true },
        "reader",
      );
      const first = yield* streams.timings(token, 0);
      const second =
        first.words.length >= 2 ? first : yield* streams.timings(token, first.words.length);
      expect(second.words.at(-1)).toMatchObject({ segment: 1, start: 2 });
      expect(calls).toHaveLength(2);
      yield* streams.playback({ token, action: "cancel" }, "other");
      expect(yield* streams.read(token)).toBeDefined();
      yield* streams.playback({ token, action: "advance", segment: 1 }, "reader");
      yield* Effect.promise(() => third.promise);
      yield* streams.playback({ token, action: "cancel" }, "reader");
      yield* Effect.promise(() => interrupted.promise);
      yield* streams.playback({ token, action: "advance", segment: 2 }, "reader");
      yield* streams.playback({ token, action: "cancel" }, "reader");
      expect(yield* streams.read(token)).toBeUndefined();
      expect(calls).toHaveLength(3);
    }).pipe(Effect.scoped, Effect.provide(players)),
);

it.live("seeks to a Chinese character using provider words and reuses sentence audio", () =>
  Effect.gen(function* () {
    const { calls, bindingId } = yield* upstream(respondWithAudio);
    const streams = yield* SpeechSynthesisStreams.SpeechSynthesisStreams;
    const initial = { ...request(bindingId), text: "重新开始！" };
    const collect = Effect.fn("test.doubao.download")(function* (input: SpeechSynthesisRequest) {
      const token = yield* streams.start("doubao", input);
      const audio = yield* streams.read(token);
      const bytes = yield* audio!.pipe(Stream.runCollect);
      const timings = yield* streams.timings(token, 0);
      return { bytes: Buffer.concat(bytes), timings };
    });
    const full = yield* collect(initial);
    const seek = yield* collect({ ...initial, from: 2 });
    expect(calls).toHaveLength(1);
    expect(seek.bytes.length).toBeLessThan(full.bytes.length);
    expect(seek.timings.words[0]).toMatchObject({ start: 2, end: 3 });
    expect(seek.timings.words[0]!.startSeconds).toBeLessThan(0.025);
    expect(seek.timings.words).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(players)),
);

it.live(
  "shares a pending clip across simultaneous readers and repeated sentences in the same task",
  () =>
    Effect.gen(function* () {
      const { cloud, bindingId, calls } = yield* upstream(respondWithAudio);
      const read = cloud
        .stream("doubao", { ...request(bindingId), text: "云舟。云舟。" })
        .pipe(Stream.runCollect);
      const results = yield* Effect.all([read, read], { concurrency: 2 });
      expect(calls).toHaveLength(1);
      for (const parts of results) {
        const words = parts.flatMap((part) => ("words" in part ? part.words : []));
        expect(words.map(({ start }) => start)).toEqual([0, 1, 3, 4]);
        expect(words[2]!.startSeconds).toBeGreaterThan(words[1]!.endSeconds);
      }
    }).pipe(Effect.scoped, Effect.provide(services())),
);

it.live("does not cache a truncated clip and stops reading on a complete terminal line", () =>
  Effect.gen(function* () {
    const closed = Promise.withResolvers<void>();
    const { cloud, bindingId, calls } = yield* upstream((_record, response, count) => {
      response.write(JSON.stringify({ event: "audio", audio }) + "\n");
      if (count === 1) {
        response.end();
        return;
      }
      response.once("close", () => closed.resolve());
      response.write(
        JSON.stringify({
          event: "final",
          is_final: true,
          reason: "TTS_STREAM_FINAL_REASON_CLOSED",
        }) + "\n",
      );
    });
    const read = cloud
      .stream("doubao", { ...request(bindingId), text: "测试" })
      .pipe(Stream.runDrain);
    expect(yield* Effect.flip(read)).toMatchObject({ reason: "incomplete-audio" });
    yield* read;
    yield* Effect.promise(() => closed.promise);
    yield* read;
    expect(calls).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(services())),
);

it.live(
  "distinguishes a forbidden realtime upgrade from a rejected key before session creation",
  () =>
    Effect.gen(function* () {
      const { server, cloud, bindingId, key } = yield* upstream(respondWithAudio);
      let count = 0;
      server.on("upgrade", (_request, socket) => {
        const status = count++ === 0 ? "403 Forbidden" : "401 Unauthorized";
        socket.end("HTTP/1.1 " + status + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      });
      for (const reason of ["service-not-enabled", "rejected-key"]) {
        const failure = yield* cloud
          .startRealtime({
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            doubaoBindingId: bindingId,
          })
          .pipe(Effect.scoped, Effect.flip);
        expect(failure).toMatchObject({ reason });
        expect(JSON.stringify(failure)).not.toContain(key);
      }
    }).pipe(Effect.scoped, Effect.provide(services())),
);

it.effect("closes a realtime connection that never confirms session creation", () =>
  Effect.gen(function* () {
    const { server, cloud, bindingId } = yield* upstream(respondWithAudio);
    const ws = yield* realtimeServer(server);
    const received = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    ws.once("connection", (socket) => {
      socket.once("message", () => received.resolve());
      socket.once("close", () => closed.resolve());
    });
    const opening = yield* cloud
      .startRealtime({
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        doubaoBindingId: bindingId,
      })
      .pipe(Effect.scoped, Effect.flip, Effect.forkChild);
    yield* Effect.promise(() => received.promise);
    yield* TestClock.adjust("16 seconds");
    expect(yield* Fiber.join(opening)).toMatchObject({ provider: "doubao", reason: "timeout" });
    yield* Effect.promise(() => closed.promise);
  }).pipe(Effect.scoped, Effect.provide(services())),
);

it.live(
  "rejects stale configuration writes and both speech routes after a destination change",
  () =>
    Effect.gen(function* () {
      const { cloud, bindingId, calls, settings } = yield* upstream(respondWithAudio);
      const before = yield* settings.getSettings;
      const rotated = token();
      yield* cloud.configureDoubao({
        bindingId,
        apiKey: Redacted.make(rotated),
        ttsBaseUrl: before.doubaoSpeech.ttsBaseUrl + "/new",
      });
      const current = yield* settings.getSettings;
      expect(current.doubaoSpeech.asrBaseUrl).toBe(before.doubaoSpeech.asrBaseUrl);
      expect(current.cloudSpeechCredentials.doubao).toBe(rotated);
      expect((yield* cloud.configured()).doubaoBindingId).not.toBe(bindingId);
      const stale = yield* Effect.flip(cloud.configureDoubao({ bindingId, apiKey: null }));
      expect(stale).toMatchObject({ reason: "key-changed" });
      expect((yield* settings.getSettings).cloudSpeechCredentials.doubao).toBe(rotated);
      const synthesis = yield* cloud
        .stream("doubao", request(bindingId))
        .pipe(Stream.runDrain, Effect.flip);
      const flash = yield* cloud
        .transcribe(
          "doubao",
          new Uint8Array(1600),
          {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            doubaoBindingId: bindingId,
          },
          undefined,
          "pcm16",
        )
        .pipe(Effect.flip);
      const realtime = yield* cloud
        .startRealtime({
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          doubaoBindingId: bindingId,
        })
        .pipe(Effect.flip);
      for (const failure of [synthesis, flash, realtime]) {
        expect(failure).toMatchObject({ reason: "key-changed" });
        expect(JSON.stringify(failure)).not.toContain(rotated);
      }
      expect(calls).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(services())),
);
