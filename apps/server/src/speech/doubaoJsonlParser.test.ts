import { describe, expect, it } from "vite-plus/test";
import { SpeechSynthesisError } from "@t3tools/contracts";
import { DoubaoJsonlParser } from "./doubaoJsonlParser.ts";
import { splitDoubaoText } from "./doubaoTextChunker.ts";
import { doubaoAlignment } from "./doubaoAlignment.ts";
import { DoubaoAudioCache } from "./doubaoAudioCache.ts";
import { isDoubaoDirectHost } from "./doubaoTransport.ts";

const closed = { event: "final", is_final: true, reason: "TTS_STREAM_FINAL_REASON_CLOSED" };
const alignment = { event: "alignment", words: [{ word: "你好", startTime: 0.1, endTime: 0.5 }] };
const audio = { event: "audio", audio: "AQI=" };
const encoded = (...items: readonly unknown[]) =>
  Buffer.from(items.map((item) => JSON.stringify(item)).join("\r\n"));
const parse = (...chunks: readonly Uint8Array[]) => {
  const parser = new DoubaoJsonlParser();
  return [...chunks.flatMap((chunk) => parser.push(chunk)), ...parser.finish()];
};

describe("Doubao JSONL", () => {
  it("preserves split UTF-8, independent base64 padding and a final line without a newline", () => {
    const bytes = encoded({ event: "ready" }, audio, alignment, audio, closed);
    const decoded = { event: "audio", audio: Buffer.from([1, 2]) };
    const expected = [decoded, alignment, decoded];
    for (let offset = 0; offset <= bytes.length; offset++)
      expect(parse(bytes.subarray(0, offset), bytes.subarray(offset))).toEqual(expected);
    expect(parse(...Array.from(bytes, (byte) => Uint8Array.of(byte)))).toEqual(expected);
  });

  it("requires valid audio and an explicit successful close, even after a playable prefix", () => {
    for (const bad of [
      encoded(audio),
      encoded(closed),
      encoded(audio, { ...closed, is_final: false }),
      encoded(audio, { ...closed, reason: "TTS_STREAM_FINAL_REASON_FLUSHED" }),
      encoded({ ...audio, audio: "**" }, closed),
      encoded(audio, closed, audio),
      encoded({ event: "audio", audio: "" }, closed),
      Buffer.from('{"event":}'),
      Buffer.from('{"event":"audio"'),
      Buffer.from([0xff]),
    ])
      expect(() => parse(bad)).toThrow(SpeechSynthesisError);
  });

  it("maps business errors without retaining the upstream response", () => {
    const marker = "mock-echo-marker";
    const failure = () =>
      parse(
        encoded(audio, {
          event: "error",
          error: {
            code: "insufficient_credits",
            message: marker,
          },
        }),
      );
    expect(failure).toThrow(expect.objectContaining({ reason: "insufficient-credits" }));
    expect(failure).not.toThrow(marker);
  });
});

it("round-trips long scripts, keeping emotion tags, numbers and grapheme clusters intact", () => {
  expect(
    splitDoubaoText("12 e\u0301clair", 4)
      .map(({ text }) => text)
      .join(""),
  ).toBe("12 e\u0301clair");
  expect(splitDoubaoText("12 e\u0301clair", 4).some(({ text }) => text.startsWith("\u0301"))).toBe(
    false,
  );
  const pattern = "第一段[happy]增长了3.14%。\r\n[inhales deeply]重新开始👩‍💻，第二段。";
  const script = pattern.repeat(90) + "字".repeat(1400) + "[laughs]结束。";
  const spans = splitDoubaoText(script, 61);
  expect(spans.map(({ text }) => text).join("")).toBe(script);
  for (const span of spans) {
    expect(script.slice(span.start, span.end)).toBe(span.text);
    expect(Buffer.byteLength(span.text)).toBeLessThanOrEqual(61);
    expect(span.text.replace(/\[[^\]]+\]/gu, "")).not.toMatch(/[[\]]/u);
    expect(span.text.replaceAll("👩‍💻", "")).not.toMatch(/[👩💻]/u);
  }
  for (const word of ["[happy]", "3.14%", "[inhales deeply]", "👩‍💻"])
    expect(spans.filter((span) => span.text.includes(word))).toHaveLength(90);
});

it("maps expanded numbers and offsets after inline tags to the original UTF-16 text", () => {
  const input = "[happy]增长了3.14%，重新开始。";
  const units = Array.from("增长了百分之三点一四重新开始", (word, index) => ({
    word,
    startTime: index * 0.1,
    endTime: (index + 1) * 0.1,
  }));
  const words = doubaoAlignment(input, [units], 2, true);
  expect(words.map(({ start, end }) => input.slice(start, end))).toEqual([
    "增",
    "长",
    "了",
    "3.14%",
    "重",
    "新",
    "开",
    "始",
  ]);
  expect(words[4]?.startSeconds).toBeCloseTo(1);
  expect(doubaoAlignment("你好", [alignment.words], 1, true)).toEqual([
    { start: 0, end: 1, startSeconds: 0.1, endSeconds: expect.closeTo(0.3) },
    { start: 1, end: 2, startSeconds: expect.closeTo(0.3), endSeconds: 0.5 },
  ]);
});

it("evicts by recency and by total bytes, including alignment storage", () => {
  const cache = new DoubaoAudioCache(2, 1024);
  const clip = { pcm: new Uint8Array(100), words: [] };
  cache.put("a", clip);
  cache.put("b", clip);
  expect(cache.get("a")).toEqual(clip);
  cache.put("c", clip);
  expect(cache.get("b")).toBeUndefined();
  cache.put("large", { pcm: new Uint8Array(800), words: [] });
  expect(cache.get("c")).toBeUndefined();
  cache.put("huge", { pcm: new Uint8Array(1200), words: [] });
  expect(cache.get("huge")).toBeUndefined();
  expect(cache.get("large")).toBeDefined();
});

it("uses direct connections only on the expected DNS boundaries and loopback", () => {
  for (const host of [
    "voice.cn-beijing.volces.com",
    "openspeech.bytedance.com",
    "api.volcengine.com",
    "127.0.0.1",
  ])
    expect(isDoubaoDirectHost(host)).toBe(true);
  for (const host of ["notvolces.com", "volcengine.com.example.org", "bytedance.com.test"])
    expect(isDoubaoDirectHost(host)).toBe(false);
});
