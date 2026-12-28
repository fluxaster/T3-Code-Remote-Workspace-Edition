// oxlint-disable-next-line effecttsgo/node-builtin-import -- The in-memory cache stores only opaque, fixed-size lookup keys.
import * as NodeCrypto from "node:crypto";
import type { SpeechSynthesisWord, doubaoVoiceSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

export type DoubaoClip = {
  readonly pcm: Uint8Array;
  readonly words: readonly SpeechSynthesisWord[];
};

export function doubaoCacheKey(
  settings: ReturnType<typeof doubaoVoiceSettings>,
  text: string,
  account: readonly string[],
) {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        account,
        settings.bindingId,
        settings.voiceId,
        settings.modelId,
        settings.languageCode,
        settings.speed,
        settings.fidelityBoost,
        settings.instructions,
        settings.pronunciationDictionary.tone,
        settings.enableInlineTag,
        text,
      ]),
    )
    .digest("hex");
}

/** Scoped to one server. A clip's timings and samples are evicted together. */
export class DoubaoAudioCache {
  private readonly clips = new Map<string, { clip: DoubaoClip; bytes: number }>();
  private readonly pending = new Map<string, { users: number; lock: Semaphore.Semaphore }>();
  private bytes = 0;
  private readonly maxEntries: number;
  private readonly maxBytes: number;

  constructor(maxEntries = 512, maxBytes = 96 * 1024 * 1024) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  get(key: string) {
    const hit = this.clips.get(key);
    if (!hit) return undefined;
    this.clips.delete(key);
    this.clips.set(key, hit);
    return hit.clip;
  }

  /** A second player waits for the same in-flight clip, then rechecks the LRU. */
  reserve(key: string) {
    return Effect.acquireRelease(
      Effect.sync(() => {
        const entry = this.pending.get(key) ?? { users: 0, lock: Semaphore.makeUnsafe(1) };
        entry.users++;
        this.pending.set(key, entry);
        return entry;
      }),
      (entry) =>
        Effect.sync(() => {
          if (--entry.users === 0) this.pending.delete(key);
        }),
    ).pipe(Effect.flatMap((entry) => entry.lock.takeScoped(1)));
  }

  put(key: string, clip: DoubaoClip) {
    const bytes = clip.pcm.byteLength + clip.words.length * 96 + 128;
    if (!clip.pcm.length || bytes > this.maxBytes || this.maxEntries <= 0) return;
    this.remove(key);
    this.clips.set(key, { clip, bytes });
    this.bytes += bytes;
    while (this.clips.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.clips.keys().next();
      if (oldest.done) break;
      this.remove(oldest.value);
    }
  }

  private remove(key: string) {
    const previous = this.clips.get(key);
    if (previous) {
      this.bytes -= previous.bytes;
      this.clips.delete(key);
    }
  }
}
