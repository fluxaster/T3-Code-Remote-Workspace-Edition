import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { canonicalJsonDigest } from "./canonicalDigest.ts";

export const DOUBAO_TTS_MODEL = "doubao-seed-tts-3.0";
export const DOUBAO_TTS_VOICE = "multi_male_m191_v3_uranus_bigtts";
export const DOUBAO_LEGACY_VOICE = "zh_male_m191_uranus_bigtts";
export const DOUBAO_TTS_BASE_URL = "https://voice.cn-beijing.volces.com";
export const DOUBAO_ASR_BASE_URL = "https://openspeech.bytedance.com";
export const DOUBAO_ASR_DISABLED_MESSAGE =
  "Doubao ASR is not enabled on this API key. Enable Speech Recognition 2.0 in Volcengine console.";

export const DoubaoRecognitionMode = Schema.Literals(["realtime", "flash"]);
export type DoubaoRecognitionMode = typeof DoubaoRecognitionMode.Type;

export const DoubaoBaseUrl = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((value) => {
    if (!/^https?:\/\//i.test(value) || /[?#\\\s]/u.test(value)) return false;
    try {
      const url = new URL(value);
      if (url.username || url.password || !url.hostname) return false;
      return (
        url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      );
    } catch {
      return false;
    }
  }),
);

export const DoubaoSpeechEndpoints = Schema.Struct({
  ttsBaseUrl: DoubaoBaseUrl.pipe(Schema.withDecodingDefault(Effect.succeed(DOUBAO_TTS_BASE_URL))),
  asrBaseUrl: DoubaoBaseUrl.pipe(Schema.withDecodingDefault(Effect.succeed(DOUBAO_ASR_BASE_URL))),
});
export type DoubaoSpeechEndpoints = typeof DoubaoSpeechEndpoints.Type;
export const DEFAULT_DOUBAO_ENDPOINTS: DoubaoSpeechEndpoints = {
  ttsBaseUrl: DOUBAO_TTS_BASE_URL,
  asrBaseUrl: DOUBAO_ASR_BASE_URL,
};

export function doubaoBaseUrl(value: string) {
  if (value === DOUBAO_TTS_BASE_URL || value === DOUBAO_ASR_BASE_URL) return value;
  return new URL(value).href.replace(/\/+$/, "");
}

/** Consent is for a particular pair of destinations, including a custom gateway's path. */
export function doubaoBindingId(endpoints: DoubaoSpeechEndpoints) {
  return canonicalJsonDigest([
    doubaoBaseUrl(endpoints.ttsBaseUrl),
    doubaoBaseUrl(endpoints.asrBaseUrl),
  ]);
}
export const DEFAULT_DOUBAO_BINDING = doubaoBindingId(DEFAULT_DOUBAO_ENDPOINTS);
export const DoubaoBindingId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/));

export const DoubaoDictionary = Schema.Struct({
  tone: Schema.Array(
    Schema.String.check(
      Schema.isMaxLength(256),
      Schema.isPattern(/^[^/\r\n]+\/[^/\r\n]+$/u),
      Schema.makeFilter((entry) => entry.split("/").every((part) => part.trim().length > 0)),
    ),
  ).check(
    Schema.isMaxLength(256),
    Schema.makeFilter(
      (rules) => new Set(rules.map((rule) => rule.split("/")[0]!.trim())).size === rules.length,
    ),
  ),
});

const enabled = Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true)));
export const DoubaoNarration = Schema.Struct({
  fidelityBoost: enabled,
  instructions: Schema.Array(Schema.String.check(Schema.isMaxLength(2000)))
    .check(Schema.isMaxLength(8))
    .pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  pronunciationDictionary: DoubaoDictionary.pipe(
    Schema.withDecodingDefault(Effect.succeed({ tone: [] })),
  ),
  enableInlineTag: enabled,
  enableAudioCache: enabled,
  bindingId: DoubaoBindingId.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DOUBAO_BINDING)),
  ),
});
export type DoubaoNarration = typeof DoubaoNarration.Type;
export const DEFAULT_DOUBAO_NARRATION = Schema.decodeSync(DoubaoNarration)({});

export function doubaoLanguageCode(language: string) {
  const code = language.trim().replaceAll("_", "-");
  if (!code || code === "auto" || /^zh(?:-(?:cn|hans|hant|tw|hk))*$/i.test(code)) return "zh";
  if (/^en(?:-[a-z]{2})?$/i.test(code)) return "en";
  return code;
}

/** Read Aloud owns voice, language and speed for every provider. */
export function doubaoVoiceSettings(input: {
  readonly voice: string;
  readonly language: string;
  readonly speed: number;
  readonly model: string;
  readonly doubao?: DoubaoNarration;
}) {
  const modelId = input.model || DOUBAO_TTS_MODEL;
  return {
    ...(input.doubao ?? DEFAULT_DOUBAO_NARRATION),
    modelId,
    voiceId:
      input.voice.trim() || (modelId === "seed-tts-2.0" ? DOUBAO_LEGACY_VOICE : DOUBAO_TTS_VOICE),
    languageCode: doubaoLanguageCode(input.language),
    speed: input.speed,
  };
}
