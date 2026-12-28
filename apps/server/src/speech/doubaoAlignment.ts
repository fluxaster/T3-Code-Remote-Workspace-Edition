import type { SpeechSynthesisWord } from "@t3tools/contracts";
import type { DoubaoWord } from "./doubaoJsonlParser.ts";

const readable = /[\p{L}\p{N}]/u;
const han = /\p{Script=Han}/u;
const inline = /\[[^[\]\r\n]{1,100}\]/gu;

function sourceUnits(text: string, tags: boolean) {
  const visible = tags ? text.replace(inline, (tag) => " ".repeat(tag.length)) : text;
  return [...visible.matchAll(/[\p{L}\p{N}]\p{M}*/gu)].map(({ 0: unit, index }) => ({
    key: unit.normalize("NFKC").toLowerCase(),
    start: index,
    end: index + unit.length,
  }));
}

function spokenUnits(events: ReadonlyArray<ReadonlyArray<DoubaoWord>>) {
  const units: { key: string; start: number; end: number; group: number }[] = [];
  let base = 0;
  let cursor = 0;
  let group = 0;
  for (const words of events) {
    const first = words.find(({ word }) => readable.test(word));
    // Some gateways restart the clock at a sentence boundary within a response.
    if (first && first.startTime + base < cursor - 0.05) base = cursor;
    for (const { word, startTime, endTime } of words) {
      const chars = sourceUnits(word, false);
      if (!chars.length || endTime <= startTime) continue;
      const start = Math.max(cursor, startTime + base);
      const end = endTime + base;
      if (end <= start) continue;
      const step = (end - start) / chars.length;
      group++;
      for (const [index, char] of chars.entries()) {
        if (han.test(char.key)) group++;
        units.push({
          key: char.key,
          start: start + index * step,
          end: start + (index + 1) * step,
          group,
        });
        if (han.test(char.key)) group++;
      }
      cursor = end;
    }
  }
  return units;
}

/** Exact anchors on either side keep a spoken expansion (digits or a dictionary rule)
 * on its original UTF-16 range. Segments are bounded before this comparison. */
export function doubaoAlignment(
  text: string,
  events: ReadonlyArray<ReadonlyArray<DoubaoWord>>,
  duration: number,
  tags: boolean,
): SpeechSynthesisWord[] {
  const source = sourceUnits(text, tags);
  const spoken = spokenUnits(events);
  if (!source.length || duration <= 0) return [];
  if (!spoken.length) {
    return [
      { start: source[0]!.start, end: source.at(-1)!.end, startSeconds: 0, endSeconds: duration },
    ];
  }
  const result: SpeechSynthesisWord[] = [];
  const scale = Math.min(1, duration / spoken.at(-1)!.end);
  let lastGroup = -1;
  let original = 0;
  let audio = 0;
  const append = (to: number, until: number) => {
    const first = source[original];
    const time = spoken[audio];
    const previous = result.at(-1);
    if (first && time && to > original && until > audio) {
      const last = source[to - 1]!;
      const suffix = /\p{N}/u.test(last.key) && /[%％‰]/u.test(text.charAt(last.end));
      const end = last.end + (suffix ? 1 : 0);
      const endSeconds = spoken[until - 1]!.end * scale;
      if (previous && time.group === lastGroup && previous.end === first.start) {
        result[result.length - 1] = { ...previous, end, endSeconds };
      } else {
        result.push({ start: first.start, end, startSeconds: time.start * scale, endSeconds });
      }
      lastGroup = spoken[until - 1]!.group;
    } else if (previous && until > audio) {
      result[result.length - 1] = { ...previous, endSeconds: spoken[until - 1]!.end * scale };
    }
    original = to;
    audio = until;
  };
  while (original < source.length && audio < spoken.length) {
    if (source[original]!.key === spoken[audio]!.key) {
      append(original + 1, audio + 1);
      continue;
    }
    let nextOriginal = source.length;
    let nextAudio = spoken.length;
    // Find the nearest stable pair, or the single common trailing character.
    for (let skip = 1; skip <= 128; skip++) {
      for (let left = 0; left <= skip; left++) {
        const right = skip - left;
        const src = original + left;
        const dst = audio + right;
        if (src >= source.length || dst >= spoken.length) continue;
        if (
          source[src]!.key === spoken[dst]!.key &&
          source[src + 1]?.key === spoken[dst + 1]?.key
        ) {
          nextOriginal = src;
          nextAudio = dst;
          break;
        }
      }
      if (nextOriginal !== source.length) break;
    }
    append(nextOriginal, nextAudio);
  }
  if (audio < spoken.length) append(source.length, spoken.length);
  return result;
}
