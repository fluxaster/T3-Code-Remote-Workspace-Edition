import { CLOUD_SPEECH_PROVIDER_NAMES, type CloudSpeechProvider } from "@t3tools/contracts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** The Chinese read-aloud disclosure places the environment between two Han phrases. */
export function readAloudEnvironmentLabel(label: string, locale: string) {
  if (!/^zh(?:-|$)/i.test(locale)) return label;
  return label
    .replace(/^[\p{Script=Latin}\p{Number}]/u, " $&")
    .replace(/[\p{Script=Latin}\p{Number}]$/u, "$& ");
}

/** @public */
export function cloudSpeechDisclosure(
  provider: CloudSpeechProvider,
  environment: string,
  resolve: M = mSource,
  realtime = false,
) {
  if (provider === "doubao" && realtime)
    return resolve(
      msg`While you speak, ${{ environment }} sends your audio and vocabulary hints, including project names, to Doubao Speech.`,
    );
  return provider === "openrouter"
    ? resolve(
        msg`After you stop, ${{ environment }} sends the recording to OpenRouter. OpenRouter chooses who runs your model. T3 requests zero data retention; your OpenRouter account may allow safety retention.`,
      )
    : resolve(
        msg`After you stop, ${{ environment }} sends your recording and vocabulary hints, including project names, to ${{ provider: CLOUD_SPEECH_PROVIDER_NAMES[provider] }}.`,
      );
}
