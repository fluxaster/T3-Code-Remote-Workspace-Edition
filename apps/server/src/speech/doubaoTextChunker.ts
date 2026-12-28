import { SpeechSynthesisError } from "@t3tools/contracts";

const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });
const sentenceEnd = /[。！？!?…]/u;
const closing = /^[。！？!?…”’」』）)"']$/u;
const phraseEnd = /^[，、,:：;；\s]$/u;
const tag = /^\[[^[\]\r\n]{1,100}\]$/u;

export type DoubaoTextSpan = {
  readonly start: number;
  readonly end: number;
  readonly text: string;
};

/** Text offsets stay in UTF-16. The wire budget counts UTF-8 bytes, including tags. */
export function splitDoubaoText(text: string, limit = 1024): DoubaoTextSpan[] {
  const spans: DoubaoTextSpan[] = [];
  const atomic = /\[[^[\]\r\n]{1,100}\]|[A-Za-z0-9]+(?:[._:/-][A-Za-z0-9]+)*%?/uy;
  const segments = graphemes.segment(text);
  let oversizedUntil = 0;
  let start = 0;
  let end = 0;
  let bytes = 0;
  let phrase = 0;
  let boundary = false;
  let hasWords = false;
  const split = (at: number) => {
    spans.push({ start, end: at, text: text.slice(start, at) });
    start = at;
    bytes = Buffer.byteLength(text.slice(start, end));
    phrase = at;
    boundary = false;
    hasWords = bytes > 0;
  };
  for (const part of segments) {
    if (part.index < end) continue;
    atomic.lastIndex = part.index;
    const match = part.index >= oversizedUntil ? atomic.exec(text)?.[0] : undefined;
    let token = part.segment;
    if (match) {
      const last = segments.containing(part.index + match.length - 1)!;
      const until = last.index + last.segment.length;
      const candidate = text.slice(part.index, until);
      if (match.startsWith("[") || Buffer.byteLength(candidate) <= limit) token = candidate;
      else oversizedUntil = until;
    }
    const size = Buffer.byteLength(token);
    if (size > limit)
      throw new SpeechSynthesisError({ provider: "doubao", reason: "invalid-settings" });
    const whitespace = !token.trim();
    if (boundary && !whitespace && !closing.test(token)) split(end);
    if (bytes + size > limit) {
      if (
        phrase > start &&
        phrase < end &&
        Buffer.byteLength(text.slice(phrase, end)) + size <= limit
      )
        split(phrase);
      else split(end);
    }
    bytes += size;
    end = part.index + token.length;
    if (!whitespace && !tag.test(token)) hasWords = true;
    if (
      hasWords &&
      (sentenceEnd.test(token) ||
        /[\r\n]/u.test(token) ||
        (token === "." && (end === text.length || /\s/u.test(text[end]!))))
    ) {
      boundary = true;
    }
    if (hasWords && phraseEnd.test(token)) {
      phrase = end;
      if (bytes >= Math.min(limit, spans.length ? 480 : 210)) boundary = true;
    }
  }
  if (end > start) split(end);
  return spans;
}
