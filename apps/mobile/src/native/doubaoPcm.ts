import type { NativePcmSource } from "@t3tools/client-runtime/voice-input";
import { translatableError } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";

export const startDoubaoPcm: NativePcmSource = async (onBuffer, onFailure) => {
  const { AudioModule } = await import("expo-audio");
  const recorder = new AudioModule.AudioStream({
    sampleRate: 16_000,
    channels: 1,
    encoding: "float32",
  });
  const audio = recorder.addListener("audioStreamBuffer", ({ channels, sampleRate, data }) => {
    if (channels !== 1 || !(sampleRate > 0) || data.byteLength % 4) {
      onFailure(translatableError(msg("This recording couldn’t be read. Try recording again.")));
      return;
    }
    onBuffer(new Float32Array(data), sampleRate);
  });
  const status = recorder.addListener("audioStreamStatus", ({ isStreaming }) => {
    if (!isStreaming) onFailure(translatableError(msg("Voice recording was interrupted.")));
  });
  const stop = async () => {
    status.remove();
    try {
      recorder.stop();
    } finally {
      audio.remove();
      recorder.release();
    }
  };
  try {
    await recorder.start();
    return stop;
  } catch (cause) {
    status.remove();
    audio.remove();
    recorder.release();
    throw cause;
  }
};
