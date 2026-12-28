import { SpeechSynthesisError } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { MAX_SYNTHESIS_BYTES } from "./synthesisAudio.ts";

const time = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Word = Schema.Struct({
  word: Schema.String,
  startTime: time,
  endTime: time,
});
export type DoubaoWord = typeof Word.Type;
const UpstreamError = Schema.Struct({
  code: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  type: Schema.optionalKey(Schema.String),
});
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ event: Schema.Literal("ready") }),
      Schema.Struct({ event: Schema.Literal("audio"), audio: Schema.String }),
      Schema.Struct({ event: Schema.Literal("alignment"), words: Schema.Array(Word) }),
      Schema.Struct({
        event: Schema.Literal("final"),
        is_final: Schema.Literal(true),
        reason: Schema.Literal("TTS_STREAM_FINAL_REASON_CLOSED"),
      }),
      Schema.Struct({ event: Schema.Literal("error"), error: UpstreamError }),
    ]),
  ),
);
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: UpstreamError })),
);
const decodeLegacy = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Int,
      data: Schema.optionalKey(Schema.NullOr(Schema.String)),
      sentence: Schema.optionalKey(Schema.NullOr(Schema.Struct({ words: Schema.Array(Word) }))),
    }),
  ),
);

function legacyEvents(line: string) {
  const parsed = decodeLegacy(line);
  if (Option.isNone(parsed)) incomplete();
  const { code, data, sentence } = parsed.value;
  if (code !== 0 && code !== 20_000_000) throw upstreamFailure(0, code);
  return [
    ...(data ? [{ event: "audio" as const, audio: data }] : []),
    ...(sentence ? [{ event: "alignment" as const, words: sentence.words }] : []),
    ...(code === 20_000_000 ? [{ event: "final" as const }] : []),
  ];
}

export function doubaoSynthesisFailure(status: number, body?: string) {
  const error = body ? Option.getOrUndefined(decodeError(body))?.error : undefined;
  return upstreamFailure(status, error?.code ?? error?.type);
}

function upstreamFailure(status: number, code?: string | number) {
  let reason: SpeechSynthesisError["reason"] = "unavailable";
  if (code === "invalid_voice_id" || code === "voice_not_found" || code === "voice_access_denied")
    reason = "invalid-voice";
  else if (
    code === "unsupported_model" ||
    code === "model_access_denied" ||
    code === "model_not_found"
  )
    reason = "model-unavailable";
  else if (
    status === 401 ||
    status === 403 ||
    code === "invalid_api_key" ||
    code === "missing_api_key"
  )
    reason = "rejected-key";
  else if (status === 402 || code === "insufficient_credits" || code === "payment_required")
    reason = "insufficient-credits";
  else if (status === 429 || code === "rate_limit_exceeded" || code === "concurrent_limit_exceeded")
    reason = "rate-limit";
  else if (status === 400 || code === "invalid_voice_settings" || code === "invalid_parameters")
    reason = "invalid-settings";
  return new SpeechSynthesisError({ provider: "doubao", reason });
}

export type DoubaoChunk =
  | { readonly event: "audio"; readonly audio: Uint8Array }
  | { readonly event: "alignment"; readonly words: ReadonlyArray<DoubaoWord> };

function incomplete(): never {
  throw new SpeechSynthesisError({ provider: "doubao", reason: "incomplete-audio" });
}

const MAX_LINE_LENGTH = 8 * 1024 * 1024;

/** Only validated audio and timings escape this boundary. Never attach a raw line to errors. */
export class DoubaoJsonlParser {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private pending = "";
  private closed = false;
  private bytes = 0;
  private words = 0;
  private readonly legacy: boolean;

  constructor(legacy = false) {
    this.legacy = legacy;
  }

  get done() {
    return this.closed;
  }

  push(bytes: Uint8Array): DoubaoChunk[] {
    return this.consume(bytes);
  }

  finish(): DoubaoChunk[] {
    const chunks = this.consume();
    if (!this.closed || !this.bytes) incomplete();
    return chunks;
  }

  private consume(bytes?: Uint8Array) {
    let decoded: string;
    try {
      decoded = this.decoder.decode(bytes, { stream: bytes !== undefined });
    } catch {
      return incomplete();
    }
    const lines = (this.pending + decoded).split("\n");
    this.pending = bytes === undefined ? "" : lines.pop()!;
    if (this.pending.length > MAX_LINE_LENGTH) incomplete();
    const chunks: DoubaoChunk[] = [];
    for (const line of lines) {
      if (line.length > MAX_LINE_LENGTH) incomplete();
      if (!line.trim()) continue;
      if (this.closed) incomplete();
      const events = this.legacy
        ? legacyEvents(line)
        : [Option.getOrThrowWith(decode(line), incomplete)];
      for (const event of events) {
        switch (event.event) {
          case "ready":
            break;
          case "audio": {
            if (!event.audio || event.audio.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(event.audio))
              incomplete();
            const audio = Buffer.from(event.audio, "base64");
            this.bytes += audio.byteLength;
            if (
              !audio.length ||
              this.bytes > MAX_SYNTHESIS_BYTES ||
              audio.toString("base64") !== event.audio
            )
              incomplete();
            chunks.push({ event: "audio", audio });
            break;
          }
          case "alignment":
            this.words += event.words.length;
            if (this.words > 16_384 || event.words.some((word) => word.endTime < word.startTime))
              incomplete();
            chunks.push(event);
            break;
          case "error":
            throw upstreamFailure(0, event.error.code ?? event.error.type);
          case "final":
            this.closed = true;
            break;
        }
      }
    }
    return chunks;
  }
}
