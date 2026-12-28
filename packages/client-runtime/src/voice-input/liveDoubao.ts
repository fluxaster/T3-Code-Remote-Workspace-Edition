import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type EnvironmentId,
  type CloudSpeechProvider,
  type VoiceTranscriptionDestination,
} from "@t3tools/contracts";
import type * as Socket from "effect/socket/Socket";
import { msg } from "gt-i18n";
import { translatableError } from "../errors/translatable.ts";
import { PcmResampler } from "./pcmResampler.ts";
import { openSpeechStream } from "./stream.ts";
import { throwIfVoiceTranscriptionAborted, type VoiceTranscriber } from "./transcription.ts";
import type { DoubaoDestination } from "./doubao.ts";

export type DoubaoConsent = Pick<DoubaoDestination, "mode" | "bindingId">;

export function cloudVoiceDestination(
  environmentId: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: string,
  doubao?: DoubaoConsent,
): Extract<VoiceTranscriptionDestination, { kind: "cloud" }> | null {
  if (provider === "openrouter")
    return model ? { kind: "cloud", provider, environmentId, model } : null;
  if (provider === "doubao") return { kind: "cloud", provider, environmentId, ...doubao };
  return { kind: "cloud", provider, environmentId };
}

export type NativePcmSource = (
  onBuffer: (samples: Float32Array, sampleRate: number) => void,
  onFailure: (error: Error) => void,
) => Promise<() => Promise<void>>;

/** The same consent, resampling, send window and finish barrier for both native players. */
export function createLiveDoubaoTranscriber(input: {
  destination: DoubaoDestination;
  canSend: () => boolean;
  url: (signal: AbortSignal) => Promise<string>;
  source: NativePcmSource;
  createSocket?: (url: string) => Socket.WebSocketLike;
}): VoiceTranscriber {
  return {
    async prepare({ signal, onPreview, onStreamError }) {
      const check = () => {
        throwIfVoiceTranscriptionAborted(signal);
        if (!input.canSend()) throw translatableError(msg("Voice consent was revoked."));
      };
      check();
      let socket: ReturnType<typeof openSpeechStream> | undefined;
      let release: (() => Promise<void>) | undefined;
      let accepting = false;
      let rate = 0;
      let resampler: PcmResampler | undefined;
      let durationMillis = 0;
      let metering = -160;
      const failed = (error: Error) => {
        if (!signal.aborted) onStreamError?.(error);
      };
      const consume = (samples: Float32Array, sampleRate: number) => {
        if (!accepting || signal.aborted || !socket) return;
        if (sampleRate !== rate) {
          if (resampler) socket.feed(resampler.flush());
          rate = sampleRate;
          resampler = new PcmResampler(rate);
        }
        let energy = 0;
        for (const sample of samples) energy += sample * sample;
        durationMillis += (1000 * samples.length) / rate;
        metering = energy > 0 ? Math.max(-160, 10 * Math.log10(energy / samples.length)) : -160;
        resampler?.pushInto(samples, (data, count) => socket?.feed(data.subarray(0, count)));
      };
      return {
        locale: "auto",
        capture: {
          uri: null,
          sample: () => ({ durationMillis, metering }),
          prepareToRecordAsync: async () => {
            const url = await input.url(signal);
            check();
            socket = openSpeechStream({
              url,
              signal,
              provider: "doubao",
              options: {
                ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
                ...(input.destination.bindingId
                  ? { doubaoBindingId: input.destination.bindingId }
                  : {}),
              },
              canSend: input.canSend,
              onText: ({ committed, tentative }) => onPreview?.(committed + tentative),
              onError: failed,
              createSocket: input.createSocket,
            });
            release = await input.source(consume, failed);
            check();
          },
          record: () => {
            accepting = true;
          },
          stop: async () => {
            const stop = release;
            release = undefined;
            if (!stop) return;
            try {
              await stop();
            } finally {
              accepting = false;
            }
            if (!signal.aborted && resampler) socket?.feed(resampler.flush());
          },
        },
        streaming: {
          finish: async () => {
            check();
            if (!socket) throw translatableError(msg("Could not connect to live transcription."));
            return socket.finish();
          },
        },
        transcribe: async () => {
          throw translatableError(msg("Could not connect to live transcription."));
        },
      };
    },
  };
}
