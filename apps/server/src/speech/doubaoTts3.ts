import {
  DOUBAO_TTS_MODEL,
  doubaoVoiceSettings,
  SpeechSynthesisError,
  type ServerSettingsError,
  type SpeechSynthesisRequest,
  type SpeechSynthesisWord,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { SpeechSynthesisPart } from "./CloudSpeech.ts";
import { doubaoAlignment } from "./doubaoAlignment.ts";
import { doubaoCacheKey, type DoubaoAudioCache } from "./doubaoAudioCache.ts";
import { DoubaoJsonlParser, doubaoSynthesisFailure, type DoubaoWord } from "./doubaoJsonlParser.ts";
import { splitDoubaoText } from "./doubaoTextChunker.ts";
import { openDoubaoTransport, readDoubaoBody, type DoubaoTransport } from "./doubaoTransport.ts";
import { MAX_SYNTHESIS_BYTES, streamingMp3Encoder } from "./synthesisAudio.ts";
import { MP3_ENCODER_DELAY_SAMPLES } from "./synthesisTimings.ts";

const RATE = 24_000;
type Voice = ReturnType<typeof doubaoVoiceSettings>;
export type DoubaoTtsConnection = {
  readonly baseUrl: string;
  readonly headers: Record<string, string>;
};
type Input = {
  readonly request: SpeechSynthesisRequest;
  readonly cache: DoubaoAudioCache;
  readonly connection: Effect.Effect<
    DoubaoTtsConnection,
    SpeechSynthesisError | ServerSettingsError
  >;
  readonly beforeSegment?: ((segment: number) => Effect.Effect<void>) | undefined;
};

function requestForVoice(voice: Voice, text: string, sessionId: string) {
  const output = { format: "pcm", sample_rate: RATE };
  if (voice.modelId !== DOUBAO_TTS_MODEL) {
    return {
      path: "/api/v3/tts/unidirectional",
      headers: {
        "X-Api-Resource-Id": voice.modelId,
        "X-Api-Request-Id": SecureRandom.uuidV4Unsafe(),
      },
      body: {
        req_params: {
          text,
          speaker: voice.voiceId,
          audio_params: {
            ...output,
            speech_rate: Math.round((voice.speed - 1) * 100),
            enable_subtitle: true,
          },
          additions: JSON.stringify({
            section_id: sessionId,
            max_length_to_filter_parenthesis: 0,
            silence_duration: 0,
          }),
        },
      },
    };
  }
  const tone = voice.pronunciationDictionary.tone.filter((rule) =>
    text.includes(rule.split("/")[0]!),
  );
  return {
    path: "/api/v3/text-to-speech/" + encodeURIComponent(voice.voiceId) + "/streaming",
    headers: { "X-Request-Id": SecureRandom.uuidV4Unsafe() },
    body: {
      text,
      model_id: voice.modelId,
      language_code: voice.languageCode,
      output_format: output,
      voice_settings: {
        speed: voice.speed,
        volume: 1,
        pitch: 0,
        instructions: voice.instructions,
        fidelity_boost: voice.fidelityBoost,
      },
      enable_subtitle: true,
      ...(tone.length ? { pronunciation_dictionary: { tone } } : {}),
      session_id: sessionId,
      text_normalization: true,
      enable_markdown_filter: false,
      enable_inline_tag: voice.enableInlineTag,
      max_length_to_filter_parenthesis: 0,
      silence_duration: 0,
    },
  };
}

const unavailable = (timeout: boolean) =>
  new SpeechSynthesisError({ provider: "doubao", reason: timeout ? "timeout" : "unavailable" });
const isSynthesisError = Schema.is(SpeechSynthesisError);
const invalid = (cause?: unknown) =>
  isSynthesisError(cause)
    ? cause
    : new SpeechSynthesisError({ provider: "doubao", reason: "incomplete-audio" });

const fetchSegment = Effect.fn("DoubaoSpeech.synthesizeSegment")(function* (
  transport: DoubaoTransport,
  connection: DoubaoTtsConnection,
  voice: Voice,
  text: string,
  sessionId: string,
) {
  const request = requestForVoice(voice, text, sessionId);
  const response = yield* transport.post(
    request.path,
    { ...connection.headers, ...request.headers },
    request.body,
    unavailable,
  );
  if (response.status !== 200) {
    const body = yield* readDoubaoBody(
      response.chunks,
      64 * 1024,
      doubaoSynthesisFailure(response.status),
    );
    return yield* doubaoSynthesisFailure(response.status, body);
  }
  const parser = new DoubaoJsonlParser(voice.modelId !== DOUBAO_TTS_MODEL);
  return response.chunks.pipe(
    Stream.mapEffect((bytes) => Effect.try({ try: () => parser.push(bytes), catch: invalid })),
    Stream.takeUntil(() => parser.done),
    Stream.concat(Stream.fromEffect(Effect.try({ try: () => parser.finish(), catch: invalid }))),
    Stream.flatMap((events) => Stream.fromIterable(events)),
  );
});

const start = Effect.fn("DoubaoSpeech.synthesize")(function* (input: Input) {
  const voice = doubaoVoiceSettings(input.request);
  if (![DOUBAO_TTS_MODEL, "seed-tts-2.0", "seed-icl-2.0"].includes(voice.modelId))
    return yield* new SpeechSynthesisError({ provider: "doubao", reason: "model-unavailable" });
  if (
    (voice.modelId === "seed-icl-2.0" && !input.request.voice.trim()) ||
    voice.voiceId === "." ||
    voice.voiceId === ".."
  )
    return yield* new SpeechSynthesisError({ provider: "doubao", reason: "invalid-voice" });
  const spans = yield* Effect.try({
    try: () =>
      splitDoubaoText(input.request.text).flatMap((span) => {
        const text = span.text.trim();
        const start = span.start + span.text.length - span.text.trimStart().length;
        return text ? [{ text, start, end: start + text.length }] : [];
      }),
    catch: invalid,
  });
  if (!spans.length)
    return yield* new SpeechSynthesisError({ provider: "doubao", reason: "invalid-settings" });
  const initial = yield* input.connection;
  const account = Object.values(initial.headers);
  const transport = yield* openDoubaoTransport(initial.baseUrl);
  const sessionId = input.request.doubaoSessionId ?? SecureRandom.uuidV4Unsafe();
  const encoder = yield* Effect.tryPromise({
    try: () => streamingMp3Encoder(RATE, 1, 96),
    catch: () => unavailable(false),
  });
  let samples = 0;
  let encoded = 0;
  const remaining = spans.filter((span) => span.end > (input.request.from ?? 0));
  const pieces = remaining.length ? remaining : spans;
  const segmentStream = Effect.fn("DoubaoSpeech.segment")(function* (
    span: (typeof spans)[number],
    index: number,
  ) {
    if (input.beforeSegment) yield* input.beforeSegment(index);
    const key = doubaoCacheKey(voice, span.text, account);
    if (voice.enableAudioCache) yield* input.cache.reserve(key);
    // A queued request may have outlived an address change, a key rotation or a vault lock.
    const current = yield* input.connection;
    if (
      initial.baseUrl !== current.baseUrl ||
      Object.keys(initial.headers).some((name) => initial.headers[name] !== current.headers[name])
    )
      return yield* new SpeechSynthesisError({ provider: "doubao", reason: "key-changed" });
    const offset = (samples + MP3_ENCODER_DELAY_SAMPLES) / RATE;
    const encode = (bytes: Uint8Array) => {
      const { pcm, mp3 } = encoder.push(bytes);
      const parts: SpeechSynthesisPart[] = [];
      if (pcm.length) {
        parts.push({
          pcm,
          rate: RATE,
          startSeconds: samples / RATE,
          span: { start: span.start, end: span.end },
          alignmentMode: "provider",
        });
        samples += pcm.length;
      }
      encoded += mp3.length;
      if (encoded > MAX_SYNTHESIS_BYTES) throw invalid();
      if (mp3.length) parts.push(mp3);
      return parts;
    };
    const timed = (words: ReadonlyArray<SpeechSynthesisWord>): SpeechSynthesisPart => ({
      words: words.map((word, position) => ({
        ...(input.beforeSegment && position === 0 ? { segment: index } : {}),
        start: span.start + word.start,
        end: span.start + word.end,
        startSeconds: word.startSeconds + offset,
        endSeconds: word.endSeconds + offset,
      })),
    });
    const cached = voice.enableAudioCache ? input.cache.get(key) : undefined;
    if (cached) {
      const parts = yield* Effect.try({ try: () => encode(cached.pcm), catch: invalid });
      return Stream.fromIterable([...parts, timed(cached.words)]);
    }
    const chunks = yield* fetchSegment(transport, current, voice, span.text, sessionId);
    const pcm: Uint8Array[] = [];
    const events: (readonly DoubaoWord[])[] = [];
    let bytes = 0;
    return chunks.pipe(
      Stream.mapEffect((chunk) =>
        Effect.try({
          try: () => {
            if (chunk.event === "alignment") {
              events.push(chunk.words);
              return [];
            }
            bytes += chunk.audio.length;
            if (voice.enableAudioCache) pcm.push(chunk.audio);
            return encode(chunk.audio);
          },
          catch: invalid,
        }),
      ),
      Stream.flatMap((parts) => Stream.fromIterable(parts)),
      Stream.concat(
        Stream.fromEffect(
          Effect.try({
            try: () => {
              if (bytes % 2) throw invalid();
              const words = doubaoAlignment(
                span.text,
                events,
                bytes / (2 * RATE),
                voice.enableInlineTag,
              );
              if (!words.length)
                words.push({
                  start: 0,
                  end: span.text.length,
                  startSeconds: 0,
                  endSeconds: bytes / (2 * RATE),
                });
              if (voice.enableAudioCache)
                input.cache.put(key, { pcm: Buffer.concat(pcm, bytes), words });
              return timed(words);
            },
            catch: invalid,
          }),
        ),
      ),
    );
  });
  return Stream.fromIterable(pieces.entries()).pipe(
    Stream.flatMap(([index, span]) => Stream.unwrap(segmentStream(span, index))),
    Stream.concat(Stream.fromEffect(Effect.try({ try: () => encoder.flush(), catch: invalid }))),
    Stream.filter((part) => !(part instanceof Uint8Array) || part.byteLength > 0),
  );
});

export function doubaoTts3(input: Input) {
  return Stream.unwrap(start(input));
}
