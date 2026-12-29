import type { ChatAttachment, CollaborationArtifacts } from "@t3tools/contracts";
import { extractMarkdownLinkHrefs } from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { graphemeCutIndex } from "@t3tools/shared/String";
import { toolOutputMedia } from "@t3tools/shared/toolOutput";

const MAX_CONCLUSION_CHARS = 600;
export const CROSS_THREAD_REPLY_SUMMARY_LIMIT = 1200;

interface ReplyMedia {
  readonly attachments?: readonly Pick<ChatAttachment, "id" | "name">[] | undefined;
  readonly artifacts?: CollaborationArtifacts | undefined;
}

export function hasReplyMedia(message: ReplyMedia): boolean {
  return Boolean(message.attachments?.length || message.artifacts?.length);
}

const trailingPunctuation = /[，。；！？.,;:!?\]}]/u;
const transientUrl = /^(?:javascript|data|blob):/i;

function bareReference(token: string) {
  let extraClosing = 0;
  for (const character of token) {
    if (character === "(") extraClosing -= 1;
    if (character === ")") extraClosing += 1;
  }
  let end = token.length;
  while (end > 0) {
    const last = token[end - 1]!;
    if (last === ")" && extraClosing > 0) extraClosing -= 1;
    else if (!trailingPunctuation.test(last)) break;
    end -= 1;
  }
  return token.slice(0, end);
}

function retainedReferences(text: string, body: string, media: ReplyMedia) {
  const references = new Set<string>();
  if (text !== body) {
    const destinations = new Set<string>();
    for (const href of extractMarkdownLinkHrefs(text)) {
      destinations.add(bareReference(href));
      if (!transientUrl.test(href) && !body.includes(href)) references.add(href);
    }
    for (const match of text.matchAll(
      /(?:blob:|data:|javascript:|https?:\/\/|sandbox:|attachment:|file:\/\/|t3:\/\/)[^\s<>"'`，。；！？]+/giu,
    )) {
      if (transientUrl.test(match[0])) continue;
      const url = bareReference(match[0]);
      if (!body.includes(url) && !destinations.has(url)) references.add(url);
    }
    for (const match of text.matchAll(
      /`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'|[^\s`"'<>，。；！？]+/gu,
    )) {
      if (!match[0].includes(".") || match[0].includes("](")) continue;
      const path = (match[1] ?? match[2] ?? match[3] ?? bareReference(match[0])).trim();
      if (/^(?:[A-Za-z][\w+.-]+:|!?\[)/u.test(path)) continue;
      if (mediaKindFromPath(path) && !destinations.has(path) && !body.includes(path))
        references.add(path);
    }
  }
  for (const file of media.attachments ?? []) references.add(`${file.name} (${file.id})`);
  for (const artifact of media.artifacts ?? []) {
    references.add(`${artifact.name} (${artifact.artifactId})`);
  }
  return [...references];
}

export function resolveCrossThreadReplyBody(
  text: string,
  options: ReplyMedia & { readonly includeFullText?: boolean; readonly maxChars?: number } = {},
) {
  const normalized = text.trim();
  const maxChars = options.maxChars ?? CROSS_THREAD_REPLY_SUMMARY_LIMIT;
  const points = Array.from(normalized);
  const isTruncated = points.length > maxChars && !options.includeFullText;
  const body = isTruncated ? truncatePoints(points, maxChars) : normalized;
  const references = retainedReferences(normalized, body, options);
  const list = references.map((reference) => `- ${reference}`).join("\n");
  return {
    bodyText: [body, list].filter(Boolean).join("\n\n"),
    isTruncated,
    fullLength: points.length,
  };
}

interface ConclusionItem extends ReplyMedia {
  readonly id?: string | undefined;
  readonly type: string;
  readonly status: string;
  readonly text?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly viewedImagePath?: string | undefined;
  readonly output?: unknown;
}

export function extractLatestAssistantConclusion(
  items: readonly (ConclusionItem | { readonly item: ConclusionItem })[],
  maxChars = MAX_CONCLUSION_CHARS,
): string | null {
  let runId: string | undefined;
  let body: string | undefined;
  const media = new Set<string>();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const entry = items[index]!;
    const item = "item" in entry ? entry.item : entry;
    if (item.type === "user_message") break;
    // A partial history can lack the intervening prompt or a run id. An
    // earlier message then has no established link to this media-only result.
    if (
      item.type === "assistant_message" &&
      media.size &&
      body === undefined &&
      (runId === undefined || item.runId == null)
    )
      break;
    if (item.runId != null) {
      if (runId !== undefined && item.runId !== runId) break;
      runId = item.runId;
    }
    if (item.status !== "completed") continue;
    if (item.type === "assistant_message" && body === undefined) {
      body = resolveCrossThreadReplyBody(item.text ?? "", { maxChars }).bodyText;
    }
    if (
      item.type === "assistant_message" ||
      item.type === "dynamic_tool" ||
      item.type === "subagent"
    ) {
      for (const reference of retainedReferences("", "", item)) media.add(reference);
      if (item.viewedImagePath) media.add(item.viewedImagePath);
    }
    if (item.type === "dynamic_tool" && item.output != null) {
      for (const block of toolOutputMedia(item.output).mediaIndex) {
        const uri = block.uri && !transientUrl.test(block.uri) ? block.uri : undefined;
        const id =
          block.artifactId ??
          block.attachmentId ??
          block.id ??
          (item.id ? `${item.id}#${block.blockIndex}` : undefined);
        const label = block.name ?? block.title ?? block.mimeType ?? block.kind;
        media.add(uri ?? (id ? `${label} (${id})` : label));
      }
    }
  }
  const list = [...media]
    .filter((reference) => !body?.includes(reference))
    .map((reference) => `- ${reference}`)
    .join("\n");
  return [body, list].filter(Boolean).join("\n\n") || null;
}

export function truncateCrossThreadText(text: string, maxChars = MAX_CONCLUSION_CHARS): string {
  const normalized = text.trim();
  const points = Array.from(normalized);
  return points.length > maxChars ? truncatePoints(points, maxChars) : normalized;
}

function truncatePoints(points: readonly string[], maxChars: number) {
  const prefix = points.slice(0, graphemeCutIndex(points, maxChars));
  const lastBreak = Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf(" "));
  const cut = lastBreak > Math.floor(maxChars * 0.6) ? prefix.slice(0, lastBreak) : prefix;
  return `${cut.join("").trimEnd()}…`;
}
