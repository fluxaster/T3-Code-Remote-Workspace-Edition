import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  DEFAULT_DOUBAO_ENDPOINTS,
  DEFAULT_READ_ALOUD_SETTINGS,
  DOUBAO_TTS_MODEL,
  DOUBAO_TTS_VOICE,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  READ_ALOUD_SPEEDS,
  SecretProviderId,
  SpeechSynthesisPlayback,
  SpeechSynthesisRequest,
  EnvironmentId,
  type EnvironmentSpeechModel,
} from "@t3tools/contracts";
import { encodeSpeechPcmRequest, speechPcm16ToFloat32 } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as RpcHttp from "../rpc/http.ts";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import { createEnvironmentReadAloud } from "../readAloud.ts";
import { doubaoConfiguration, selectDoubaoSpeech, parseDoubaoDictionary } from "./doubao.ts";
import {
  downloadSpeechSynthesisModel,
  finishOpenRouterSignIn,
  getCloudSpeechKeys,
  installEnvironmentSpeechModel,
  isSpeechModelBusyError,
  requireCloudSpeechKey,
  speechModelDownloadErrorDetail,
  startSpeechSynthesis,
  transcribeEnvironmentPcm,
} from "./environment.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PREPARED: PreparedConnection = {
  environmentId: ENVIRONMENT_ID,
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.test",
  socketUrl: "wss://remote.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "token" },
  target: new BearerConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: "Remote environment",
    connectionId: "connection-1",
  }),
};

const model = (
  state: EnvironmentSpeechModel["state"],
  active: boolean,
): EnvironmentSpeechModel => ({
  id: "voxtral-mini",
  name: "Voxtral Mini",
  description: "",
  size: 1,
  languages: ["en"],
  accuracy: 1,
  speed: 1,
  recommended: false,
  supportsStreaming: false,
  supportsLanguageDetection: false,
  supportsTranslation: false,
  active,
  state,
});

describe("installEnvironmentSpeechModel", () => {
  it.effect.each([
    {
      name: "selects the model once its download finishes",
      downloaded: model("installed", false),
      selects: true,
    },
  ])("$name", ({ downloaded, selects }) =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const client = HttpClient.make((request) => {
        const path = new URL(request.url).pathname;
        paths.push(path);
        const answer = path.endsWith("/select") ? model("installed", true) : downloaded;
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ models: [answer] })),
        );
      });

      const { models } = yield* installEnvironmentSpeechModel(PREPARED, downloaded.id).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );

      expect(paths).toEqual([
        "/api/voice/models/download",
        ...(selects ? ["/api/voice/models/select"] : []),
      ]);
      expect(models[0]?.active).toBe(selects || downloaded.active);
    }),
  );
});

const SPEECH_TARGET = new PrimaryConnectionTarget({
  environmentId: "environment-speech" as never,
  label: "Speech",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const SPEECH_PREPARED: PreparedConnection = {
  environmentId: SPEECH_TARGET.environmentId,
  label: SPEECH_TARGET.label,
  httpBaseUrl: SPEECH_TARGET.httpBaseUrl,
  socketUrl: SPEECH_TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: SPEECH_TARGET,
};

const start = (response: Response) =>
  startSpeechSynthesis(SPEECH_PREPARED, "local", {
    text: "Hello",
    model: "",
    voice: "",
    speed: 1,
    language: "en",
  }).pipe(Effect.provide(RpcHttp.layerRemoteHttpClient(() => Promise.resolve(response))));

describe("startSpeechSynthesis", () => {
  it.effect("returns the environment's stream URL and token for the started synthesis", () =>
    Effect.gen(function* () {
      expect(yield* start(Response.json({ token: "stream-token" }))).toEqual({
        url: "https://environment.example.test/api/voice/synthesis/audio?token=stream-token",
        token: "stream-token",
      });
    }),
  );

  it.effect("fails with the environment's speech error instead of a fetch failure", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        start(
          Response.json(
            { _tag: "SpeechSynthesisError", provider: "local", reason: "missing-model" },
            { status: 422 },
          ),
        ),
      );
      expect(error._tag).toBe("SpeechSynthesisError");
      expect(error.message).toBe("Download a local speech model in Settings → Voice.");
    }),
  );
});

describe("isSpeechModelBusyError", () => {
  it.effect.each([
    { reason: "speech_busy", busy: true },
    { reason: "invalid_command", busy: false },
  ])("is $busy when a model download is refused with $reason", ({ reason, busy }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        downloadSpeechSynthesisModel(SPEECH_PREPARED, "kokoro").pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentRequestInvalidError",
                    code: "invalid_request",
                    reason,
                    traceId: "trace-1",
                  },
                  { status: 400 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(isSpeechModelBusyError(error)).toBe(busy);
    }),
  );
});

describe("transcribeEnvironmentPcm", () => {
  const s16le = new Uint8Array(new Int16Array([16384, -32768]).buffer);
  it.effect.each([
    { name: "uploads 16-bit PCM as recorded to a server that reads it", voicePcm16: true },
    { name: "widens 16-bit PCM to Float32 for an older server", voicePcm16: false },
  ])("$name", ({ voicePcm16 }) =>
    Effect.gen(function* () {
      let body: ArrayBuffer | undefined;
      yield* transcribeEnvironmentPcm(
        {
          ...SPEECH_PREPARED,
          descriptor: {
            environmentId: SPEECH_PREPARED.environmentId,
            label: "Speech",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: { repositoryIdentity: true, voicePcm16 },
          },
        },
        { s16le },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        () => true,
      ).pipe(
        Effect.provide(
          RpcHttp.layerRemoteHttpClient(async (input, init) => {
            body = await new Request(input, init).arrayBuffer();
            return Response.json({ text: "hello" });
          }),
        ),
      );
      expect(new Uint8Array(body!)).toEqual(
        encodeSpeechPcmRequest(
          voicePcm16 ? { s16le } : speechPcm16ToFloat32(s16le),
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        ),
      );
    }),
  );
});

describe("finishOpenRouterSignIn", () => {
  it.effect("fails with the environment's sign-in error instead of a fetch failure", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        finishOpenRouterSignIn(SPEECH_PREPARED, "state", "code").pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  { _tag: "OpenRouterSignInError", reason: "rejected" },
                  { status: 422 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(error._tag).toBe("OpenRouterSignInError");
      expect(error.message).toBe("OpenRouter didn’t accept this sign-in. Sign in again.");
    }),
  );
});

describe("requireCloudSpeechKey", () => {
  it.effect("asks the server to warm the OpenRouter catalog only when starting OpenRouter", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const httpLayer = RpcHttp.layerRemoteHttpClient((input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        urls.push(`${url.pathname}${url.search}`);
        return Promise.resolve(
          Response.json({ openai: true, xai: false, openrouter: true, elevenlabs: false }),
        );
      });

      yield* getCloudSpeechKeys(SPEECH_PREPARED).pipe(Effect.provide(httpLayer));
      yield* requireCloudSpeechKey(SPEECH_PREPARED, "openai").pipe(Effect.provide(httpLayer));
      yield* requireCloudSpeechKey(SPEECH_PREPARED, "openrouter").pipe(Effect.provide(httpLayer));

      expect(urls).toEqual([
        "/api/voice/cloud/keys",
        "/api/voice/cloud/keys",
        "/api/voice/cloud/keys?warm=openrouter",
      ]);
    }),
  );
});

describe("speechModelDownloadErrorDetail", () => {
  it.effect("reads the server-supplied detail from an EnvironmentInternalError", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        downloadSpeechSynthesisModel(SPEECH_PREPARED, "kokoro-82m").pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentInternalError",
                    code: "internal_error",
                    reason: "internal_error",
                    detail: "The model download server answered with HTTP 503.",
                    traceId: "trace-1",
                  },
                  { status: 500 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(speechModelDownloadErrorDetail(error)).toBe(
        "The model download server answered with HTTP 503.",
      );
      expect(error.message).toBe("The model download server answered with HTTP 503.");
    }),
  );
});

const decodePlayback = Schema.decodeUnknownSync(SpeechSynthesisPlayback);
const decodeSynthesis = Schema.decodeUnknownSync(SpeechSynthesisRequest);

describe("Doubao speech settings and playback", () => {
  it("keeps the reading defaults, pronunciation edits and sensitive deltas on their own paths", () => {
    const selection = selectDoubaoSpeech(DEFAULT_READ_ALOUD_SETTINGS);
    expect(selection).toMatchObject({
      provider: "doubao",
      voice: DOUBAO_TTS_VOICE,
      model: DOUBAO_TTS_MODEL,
      language: "zh",
      speed: 1,
      doubao: { fidelityBoost: true, enableInlineTag: true, enableAudioCache: true },
    });
    expect(READ_ALOUD_SPEEDS).toEqual(expect.arrayContaining([0.9, 0.95, 1, 1.05, 1.1]));
    expect(
      parseDoubaoDictionary(" 重新 / (chong2)(xin1)\r\n\n合肥168中学/合肥一六八中学 "),
    ).toEqual({
      tone: ["重新/(chong2)(xin1)", "合肥168中学/合肥一六八中学"],
    });
    for (const bad of ["重新", "词/读法/重复", "字/   ", "词/一\n词/二"])
      expect(parseDoubaoDictionary(bad)).toBeUndefined();
    const initial = DEFAULT_DOUBAO_ENDPOINTS;
    const patch = doubaoConfiguration(
      initial,
      { ...initial, asrBaseUrl: "https://speech.example.test" },
      {
        apiKey: "test-value-only",
      },
    )!;
    expect(patch.moved).toBe(true);
    expect(patch.payload.bindingId).not.toBe(patch.bindingId);
    expect(Object.keys(patch.payload).toSorted()).toEqual(["apiKey", "asrBaseUrl", "bindingId"]);
    expect(JSON.stringify(patch)).not.toContain("test-value-only");
    const reference = {
      provider: SecretProviderId.make("work"),
      reference: "op://Work/Voice/pass",
    };
    expect(doubaoConfiguration(initial, initial, { apiKey: reference })?.payload.apiKey).toEqual(
      reference,
    );
    expect(doubaoConfiguration(initial, initial, { apiKey: reference.reference })).toBeUndefined();
    for (const ttsBaseUrl of [
      "http://speech.example.test",
      "https://user@voice.example.test",
      "https://voice.example.test?token=sample",
    ])
      expect(doubaoConfiguration(initial, { ...initial, ttsBaseUrl }, {})).toBeUndefined();
  });

  it.live("uses one synthesis session per reading and cancels each open media token on stop", () =>
    Effect.gen(function* () {
      const sessions: string[] = [];
      const cancelled: string[] = [];
      const stopped = Promise.withResolvers<void>();
      const http = RpcHttp.layerRemoteHttpClient(async (input, init) => {
        const request = new Request(input, init);
        if (request.method === "GET")
          return Response.json({
            ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
            defaultModel: DOUBAO_TTS_MODEL,
          });
        const payload: unknown = await request.json();
        if (new URL(request.url).pathname.endsWith("/playback")) {
          const event = decodePlayback(payload);
          expect(event.action).toBe("cancel");
          cancelled.push(event.token);
          if (cancelled.length === 2) stopped.resolve();
          return new Response(null, { status: 204 });
        }
        const synthesis = decodeSynthesis(payload);
        expect(synthesis.paced).toBe(true);
        expect(synthesis.doubaoSessionId).toMatch(/^[a-f0-9-]{36}$/);
        sessions.push(synthesis.doubaoSessionId!);
        return Response.json({ token: "audio-" + sessions.length });
      });
      const pending = yield* Queue.unbounded<Effect.Effect<void, never, HttpClient.HttpClient>>();
      yield* Queue.take(pending).pipe(
        Effect.flatten,
        Effect.forever,
        Effect.provide(http),
        Effect.forkScoped,
      );
      const reader = createEnvironmentReadAloud({
        connection: () => SPEECH_PREPARED,
        run: (effect) =>
          new Promise((resolve, reject) => {
            Queue.offerUnsafe(
              pending,
              Effect.match(effect, { onSuccess: resolve, onFailure: reject }),
            );
          }),
      });
      const settings = {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        ...selectDoubaoSpeech(DEFAULT_READ_ALOUD_SETTINGS),
        environmentId: SPEECH_PREPARED.environmentId,
      };
      const begin = (text: string, signal: AbortSignal) =>
        Effect.promise(() => reader.start(text, settings, signal, undefined));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* Effect.abortSignal;
          const player = yield* begin("第一段。", first);
          yield* Effect.promise(() => player.monitor(Promise.resolve()));
          yield* begin("第二段。", first);
          yield* begin("新任务。", yield* Effect.abortSignal);
        }),
      );
      yield* Effect.promise(() => stopped.promise);
      expect(sessions[0]).toBe(sessions[1]);
      expect(sessions[2]).not.toBe(sessions[0]);
      expect(cancelled.toSorted()).toEqual(["audio-2", "audio-3"]);
    }),
  );
});
