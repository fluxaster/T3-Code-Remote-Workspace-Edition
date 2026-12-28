export const MAX_TURN_RESPONSE_CHARS = 128 * 1024;
export const MAX_TURN_ITEMS = 128;

type TextPart = { text: string; truncated: boolean };

/** One assistant message may have several envelopes. Retain their order and
 * split them on exactly the same message key as the usage and step samples. */
export class MessageTranscript {
  private readonly messages = new Map<string, Map<string, TextPart>>();
  private readonly overflow = new Set<string>();
  private length = 0;
  private count = 0;

  capture(key: string, envelope: string, blocks: readonly unknown[]): void {
    const message = this.messages.get(key);
    const old = message?.get(envelope);
    const available = MAX_TURN_RESPONSE_CHARS - this.length + (old?.text.length ?? 0);
    let text = "";
    let truncated = false;
    for (const block of blocks) {
      const part = block as { type?: unknown; text?: unknown } | null;
      if (part?.type !== "text" || typeof part.text !== "string" || !part.text) continue;
      if (!old && this.count >= MAX_TURN_ITEMS) {
        this.overflow.add(key);
        return;
      }
      const remaining = available - text.length;
      text += part.text.slice(0, remaining);
      if (part.text.length > remaining) {
        truncated = true;
        break;
      }
    }
    if (!text && !truncated) return;
    const entries = message ?? new Map<string, TextPart>();
    entries.set(envelope, { text, truncated });
    this.messages.set(key, entries);
    this.length += text.length - (old?.text.length ?? 0);
    if (!old) this.count++;
  }

  transfer(key: string, target: MessageTranscript): void {
    if (this.overflow.delete(key)) target.overflow.add(key);
    const entries = this.messages.get(key);
    if (!entries) return;
    this.messages.delete(key);
    target.messages.set(key, entries);
    this.count -= entries.size;
    target.count += entries.size;
    for (const part of entries.values()) {
      this.length -= part.text.length;
      target.length += part.text.length;
    }
  }

  get text(): string {
    return [...this.messages.values()]
      .flatMap((entries) => [...entries.values()].map((part) => part.text))
      .join("\n\n");
  }

  get truncated(): boolean {
    if (this.overflow.size > 0) return true;
    for (const entries of this.messages.values()) {
      for (const part of entries.values()) if (part.truncated) return true;
    }
    return false;
  }

  clear(): void {
    this.messages.clear();
    this.overflow.clear();
    this.length = 0;
    this.count = 0;
  }
}
