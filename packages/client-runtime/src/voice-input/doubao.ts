import {
  CLOUD_SPEECH_LABELS,
  CloudSpeechApiKey,
  DoubaoSpeechEndpoints,
  doubaoBindingId,
  doubaoBaseUrl,
  type DoubaoConfigurationChange,
  type SettingsSecretValue,
  DEFAULT_DOUBAO_BINDING,
  DEFAULT_DOUBAO_NARRATION,
  DOUBAO_TTS_MODEL,
  DOUBAO_TTS_VOICE,
  DoubaoDictionary,
  type CloudSpeechError,
  type CloudSpeechProvider,
  type ReadAloudSettings,
  type SpeechSynthesisError,
  type VoiceTranscriptionDestination,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Redacted from "effect/Redacted";
import { msg, type M } from "gt-i18n";

export type DoubaoDestination = Extract<VoiceTranscriptionDestination, { provider: "doubao" }>;
export type DoubaoCredentialDraft = Partial<
  Record<"apiKey" | "appId" | "accessToken", SettingsSecretValue | null>
>;

const validKey = Schema.is(CloudSpeechApiKey);
const validEndpoints = Schema.is(DoubaoSpeechEndpoints);

export function doubaoConfiguration(
  original: DoubaoSpeechEndpoints,
  endpoints: DoubaoSpeechEndpoints,
  credentials: DoubaoCredentialDraft,
) {
  if (!validEndpoints(endpoints)) return undefined;
  for (const value of Object.values(credentials))
    if (typeof value === "string" && !validKey(value.trim())) return undefined;
  const changed = (field: keyof DoubaoSpeechEndpoints) =>
    doubaoBaseUrl(original[field]) !== doubaoBaseUrl(endpoints[field]);
  const secret = (value: SettingsSecretValue | null) =>
    typeof value === "string" ? Redacted.make(value.trim()) : value;
  const { apiKey, appId, accessToken } = credentials;
  const payload: DoubaoConfigurationChange = {
    bindingId: doubaoBindingId(original),
    ...(changed("ttsBaseUrl") ? { ttsBaseUrl: endpoints.ttsBaseUrl } : {}),
    ...(changed("asrBaseUrl") ? { asrBaseUrl: endpoints.asrBaseUrl } : {}),
    ...(apiKey !== undefined ? { apiKey: secret(apiKey) } : {}),
    ...(appId !== undefined ? { appId: secret(appId) } : {}),
    ...(accessToken !== undefined ? { accessToken: secret(accessToken) } : {}),
  };
  const bindingId = doubaoBindingId(endpoints);
  return {
    bindingId,
    moved: bindingId !== payload.bindingId,
    payload,
    changed: Object.keys(payload).length > 1,
  };
}

export function speechProviderLabel(provider: CloudSpeechProvider, resolve: M) {
  return provider === "doubao" ? resolve(msg("Doubao Speech")) : CLOUD_SPEECH_LABELS[provider];
}

export function doubaoErrorCopy(
  reason: CloudSpeechError["reason"] | SpeechSynthesisError["reason"],
) {
  switch (reason) {
    case "service-not-enabled":
      return msg(
        "Doubao ASR is not enabled on this API key. Enable Speech Recognition 2.0 in Volcengine console.",
      );
    case "timeout":
      return msg("The speech service timed out. Try again.");
    case "incomplete-audio":
      return msg("The speech stream ended early. Try again.");
    case "invalid-voice":
      return msg("The selected voice is unavailable. Choose another voice in Voice settings.");
    case "insufficient-credits":
      return msg("Check your Doubao Speech balance in the Volcengine console.");
    case "invalid-settings":
      return msg(
        "The speech service rejected these settings. Check the voice, language and pronunciation dictionary.",
      );
    default:
      return undefined;
  }
}

export function selectDoubaoSpeech(current: ReadAloudSettings, bindingId = DEFAULT_DOUBAO_BINDING) {
  return {
    provider: "doubao",
    voice: DOUBAO_TTS_VOICE,
    model: DOUBAO_TTS_MODEL,
    speed: 1,
    language: "zh",
    doubao: { ...(current.doubao ?? DEFAULT_DOUBAO_NARRATION), bindingId },
  } as const;
}

const validDictionary = Schema.is(DoubaoDictionary);

export function parseDoubaoDictionary(value: string) {
  const tone = value
    .split(/\r?\n/u)
    .map((line) =>
      line
        .split("/")
        .map((part) => part.trim())
        .join("/"),
    )
    .filter(Boolean);
  const dictionary = { tone };
  return validDictionary(dictionary) ? dictionary : undefined;
}

export function doubaoSpeakingStyles(resolve: M) {
  return [
    {
      label: resolve(msg("Pitch presentation")),
      instructions: resolve(
        msg(
          "Share your experience as if speaking to a live audience. Vary your tone naturally, breathe lightly, articulate key figures and slow down at turning points. Deliver the main conclusion with conviction.",
        ),
      ),
    },
    {
      label: resolve(msg("Product demo")),
      instructions: resolve(
        msg(
          "Walk the listener through each step in a friendly voice. Speak clearly and pause briefly before each result.",
        ),
      ),
    },
    {
      label: resolve(msg("Formal report")),
      instructions: resolve(
        msg(
          "Use a steady, measured tone. Enunciate names, figures and units. Pause between sections and emphasize the main findings.",
        ),
      ),
    },
    {
      label: resolve(msg("Natural narrative")),
      instructions: resolve(
        msg(
          "Tell the story conversationally, with gentle changes of pace and short, natural pauses between thoughts.",
        ),
      ),
    },
  ];
}

export function doubaoRecognitionModes(resolve: M) {
  return [
    { id: "realtime", label: resolve(msg("Real-time transcription")) },
    { id: "flash", label: resolve(msg("Transcribe after recording")) },
  ] as const;
}
