import {
  CloudSpeechError,
  DEFAULT_DOUBAO_BINDING,
  DOUBAO_ASR_BASE_URL,
  DOUBAO_LEGACY_VOICE,
  DOUBAO_TTS_BASE_URL,
  DOUBAO_TTS_MODEL,
  DOUBAO_TTS_VOICE,
  doubaoBindingId,
  type DoubaoConfigurationChange,
  type ServerSettingsPatch,
  SettingsSecretValue,
  SpeechSynthesisError,
  doubaoVoiceSettings,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisRequest,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import { doubaoSpeechConfig } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Redacted from "effect/Redacted";
import * as ServerSettings from "../serverSettings.ts";
import { makeSpeechKeyResolver } from "./cloudSpeechKey.ts";
import { doubaoFlash, openDoubaoAsr } from "./doubaoAsr.ts";
import { DoubaoAudioCache } from "./doubaoAudioCache.ts";
import { doubaoTts3, type DoubaoTtsConnection } from "./doubaoTts3.ts";

const voices = {
  [DOUBAO_TTS_VOICE]: "云舟 3.0",
  multi_female_zhixingnv_v3_uranus_bigtts: "知性女声 3.0",
  multi_male_youyoujunzi_v3_uranus_bigtts: "悠悠君子 3.0",
  multi_male_yangguangqingnian_v3_uranus_bigtts: "阳光青年 3.0",
  multi_female_wenroushunv_v3_uranus_bigtts: "温柔淑女 3.0",
  multi_male_shenyeboke_v3_uranus_bigtts: "深夜播客 3.0",
  multi_female_liuchangnv_v3_uranus_bigtts: "流畅女声 3.0",
  multi_male_taocheng_v3_uranus_bigtts: "小天 3.0",
  multi_female_tuanzi_v3_uranus_bigtts: "团子 3.0",
  multi_female_wenrouxiaoya_v3_uranus_bigtts: "温柔小雅 3.0",
  multi_female_yingyujiaoxue_v3_uranus_bigtts: "Tina老师 3.0",
  multi_male_jamie_v3_uranus_bigtts: "Jamie 3.0",
  multi_female_sarah_v3_uranus_bigtts: "Sarah 3.0",
  multi_male_kevin_v3_uranus_bigtts: "Kevin 3.0",
  multi_female_lisa_v3_uranus_bigtts: "Lisa 3.0",
  multi_male_benukaudiobook_v3_uranus_bigtts: "Tobias 3.0",
  multi_female_stokie_v3_uranus_bigtts: "Stokie 3.0",
};
export const catalog: SpeechSynthesisCatalog = {
  defaultModel: DOUBAO_TTS_MODEL,
  apiKeyProvider: "doubao",
  supportsModelSelection: true,
  supportsVoiceSelection: true,
  speedAppliedByProvider: true,
  wordTimings: "provider",
  models: [
    {
      id: DOUBAO_TTS_MODEL,
      name: "Doubao-Seed-TTS-3.0",
      recommended: true,
      voices: Object.keys(voices),
      voiceNames: voices,
      languages: ["zh", "en"],
    },
    {
      id: "seed-tts-2.0",
      name: "Doubao-Seed-TTS-2.0",
      voices: [DOUBAO_LEGACY_VOICE],
      voiceNames: { [DOUBAO_LEGACY_VOICE]: "云舟 2.0" },
    },
    { id: "seed-icl-2.0", name: "Doubao-Seed-ICL-2.0", voices: [] },
  ],
};

const sameSecret = Schema.toEquivalence(Schema.UndefinedOr(SettingsSecretValue));

function credential(value: NonNullable<DoubaoConfigurationChange["apiKey"]> | null) {
  return Redacted.isRedacted(value) ? Redacted.value(value) : (value ?? "");
}

export function configurationPatch(change: DoubaoConfigurationChange): ServerSettingsPatch {
  const { apiKey, appId, accessToken, ttsBaseUrl, asrBaseUrl } = change;
  return {
    cloudSpeechCredentials: {
      ...(apiKey !== undefined ? { doubao: credential(apiKey) } : {}),
      ...(appId !== undefined ? { doubaoAppId: credential(appId) } : {}),
      ...(accessToken !== undefined ? { doubaoAccessToken: credential(accessToken) } : {}),
    },
    ...(ttsBaseUrl !== undefined || asrBaseUrl !== undefined
      ? {
          doubaoSpeech: {
            ...(ttsBaseUrl !== undefined ? { ttsBaseUrl } : {}),
            ...(asrBaseUrl !== undefined ? { asrBaseUrl } : {}),
          },
        }
      : {}),
  };
}

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = settings.getSettings.pipe(Effect.map(doubaoSpeechConfig));
  const resolveKey = yield* makeSpeechKeyResolver;
  const cache = new DoubaoAudioCache();

  const configure = Effect.fn("DoubaoSpeech.configure")(function* (
    change: DoubaoConfigurationChange,
  ) {
    let matched = false;
    yield* settings.updateSettings(configurationPatch(change), (current) => {
      matched = doubaoBindingId(current.doubaoSpeech) === change.bindingId;
      return matched;
    });
    if (!matched) return yield* new CloudSpeechError({ provider: "doubao", reason: "key-changed" });
  });

  const recognition = Effect.fn("DoubaoSpeech.recognition")(function* (
    options: SpeechTranscriptionOptions,
  ) {
    const source = yield* config;
    const apiKey = yield* resolveKey(
      source.apiKey,
      (reason) => new CloudSpeechError({ provider: "doubao", reason }),
    );
    const current = yield* config;
    if (
      current.bindingId !== (options.doubaoBindingId ?? DEFAULT_DOUBAO_BINDING) ||
      source.bindingId !== current.bindingId ||
      !sameSecret(source.apiKey, current.apiKey)
    )
      return yield* new CloudSpeechError({ provider: "doubao", reason: "key-changed" });
    return { apiKey, baseUrl: current.asrBaseUrl };
  });
  const flash = Effect.fn("DoubaoSpeech.transcribe")(function* (
    wav: Uint8Array,
    options: SpeechTranscriptionOptions,
  ) {
    return yield* doubaoFlash(yield* recognition(options), wav, options);
  });
  const realtime = Effect.fn("DoubaoSpeech.realtime")(function* (
    options: SpeechTranscriptionOptions,
  ) {
    return yield* openDoubaoAsr(yield* recognition(options), options);
  });

  const connection = Effect.fn("DoubaoSpeech.synthesisConnection")(function* (
    request: SpeechSynthesisRequest,
  ) {
    const source = yield* config;
    const voice = doubaoVoiceSettings(request);
    const legacy = voice.modelId !== DOUBAO_TTS_MODEL;
    const failure = (reason: "missing-key" | "unreadable-key") =>
      new SpeechSynthesisError({ provider: "doubao", reason });
    const headers: DoubaoTtsConnection["headers"] =
      legacy && (source.appId || source.accessToken)
        ? {
            "X-Api-App-Id": yield* resolveKey(source.appId, failure),
            "X-Api-Access-Key": yield* resolveKey(source.accessToken, failure),
          }
        : { "X-Api-Key": yield* resolveKey(source.apiKey, failure) };
    const current = yield* config;
    if (
      voice.bindingId !== current.bindingId ||
      source.bindingId !== current.bindingId ||
      !sameSecret(source.apiKey, current.apiKey) ||
      !sameSecret(source.appId, current.appId) ||
      !sameSecret(source.accessToken, current.accessToken)
    )
      return yield* new SpeechSynthesisError({ provider: "doubao", reason: "key-changed" });
    // OpenSpeech serves the 2.0 models. A custom TTS gateway handles both versions.
    const baseUrl =
      legacy && current.ttsBaseUrl === DOUBAO_TTS_BASE_URL
        ? DOUBAO_ASR_BASE_URL
        : current.ttsBaseUrl;
    return { baseUrl, headers };
  });
  const stream = (
    request: SpeechSynthesisRequest,
    beforeSegment?: (index: number) => Effect.Effect<void>,
  ) => doubaoTts3({ request, cache, connection: connection(request), beforeSegment });
  return { flash, realtime, stream, configure };
});
