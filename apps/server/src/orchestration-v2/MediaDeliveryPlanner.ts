import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  ProviderDriverKind,
  CODEX_DRIVER_KIND,
  type ChatAttachment,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { GENERIC_MIME_TYPES, imageMimeTypeFromBytes } from "@t3tools/shared/image";
import {
  audioMimeTypeFromExtension,
  mediaMimeTypeFromExtension,
} from "@t3tools/shared/mediaPreview";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { attachmentFileExtension, resolveAttachmentPath } from "../attachmentStore.ts";
import { codexAudioExtensions, makeCodexAudioBatch } from "../provider/CodexAudio.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import {
  planClaudeSkillDispatch,
  type ClaudeSkillTarget,
} from "../provider/Drivers/ClaudeSkillDispatch.ts";

const MiB = 1024 * 1024;
const MAX_PDF_BYTES = 20 * MiB;
// The proxy checks the uncompressed frame (16 MiB). Codex also checks the sum of image URL lengths.
const REMOTE_RAW_BYTES = 11 * MiB;
const REMOTE_FRAME_BYTES = 15 * MiB;
const CODEX_REMOTE_URL_BYTES = 10 * MiB;
const ENVELOPE_BYTES = 4096;
const MEDIA_BLOCK_OVERHEAD = 128;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const base64Bytes = (bytes: number) => 4 * Math.ceil(bytes / 3);
const imagePrefix = (mimeType: string) => `data:${mimeType};base64,`;
const declaredMimeType = (attachment: Pick<ChatAttachment, "mimeType">) =>
  attachment.mimeType.split(";", 1)[0]!.trim().toLowerCase();

type ImageMime = (typeof PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES)[number];
const isImage = (mime: string): mime is ImageMime => isProviderSendTurnSupportedImageMimeType(mime);

export function resolveMediaMimeType(
  attachment: Pick<ChatAttachment, "mimeType" | "name">,
  header: Uint8Array,
): string {
  const declared = declaredMimeType(attachment);
  const image = imageMimeTypeFromBytes(header);
  if (declared.startsWith("image/")) {
    return image ?? (declared === "image/jpg" ? "image/jpeg" : declared);
  }
  if (declared && !GENERIC_MIME_TYPES.has(declared)) return declared;
  if (image) return image;

  const signature = Buffer.from(header.subarray(0, 12)).toString("latin1");
  if (signature.startsWith("%PDF-")) return "application/pdf";
  if (signature.startsWith("RIFF") && signature.slice(8, 12) === "WAVE") return "audio/wav";
  if (
    signature.startsWith("ID3") ||
    // MPEG audio sync, Layer III, and a non-reserved version.
    (header[0] === 0xff && (header[1]! & 0xe6) === 0xe2 && (header[1]! & 0x18) !== 0x08)
  ) {
    return "audio/mpeg";
  }
  if (signature.slice(4, 8) === "ftyp")
    return signature.slice(8, 11) === "M4A" ? "audio/mp4" : "video/mp4";
  if (signature.startsWith("\x1a\x45\xdf\xa3")) return "video/webm";
  const extension = attachmentFileExtension(attachment.name);
  if (extension === ".pdf") return "application/pdf";
  return audioMimeTypeFromExtension(extension) ?? mediaMimeTypeFromExtension(extension) ?? declared;
}

// Never decode streams just to enforce a provider limit. Only accept an explicit,
// uncompressed page tree whose /Count agrees with the visible page objects.
export const estimateClaudePdfPages = (bytes: Buffer): number | null => {
  if (bytes.length > MAX_PDF_BYTES || bytes.subarray(0, 5).toString() !== "%PDF-") return null;
  if (!bytes.subarray(-1024).includes("%%EOF")) return null;
  let pages = 0;
  let count = 0;
  let catalog = false;
  let pageTree = false;
  let previous = "";
  const delimiter = (byte: number) =>
    byte <= 32 || "()<>[]{}/%".includes(String.fromCharCode(byte));
  for (let i = 0; i < bytes.length;) {
    const byte = bytes[i]!;
    if (byte === 37) {
      while (i < bytes.length && bytes[i] !== 10 && bytes[i] !== 13) i++;
      continue;
    }
    if (byte <= 32) {
      i++;
      continue;
    }
    if (previous === "/Type" && byte !== 47) return null;
    if (previous === "/Kids") {
      if (byte !== 91) return null;
      previous = "";
    }
    if (byte === 40) {
      let depth = 1;
      for (i++; i < bytes.length && depth > 0; i++) {
        if (bytes[i] === 92) i++;
        else if (bytes[i] === 40) depth++;
        else if (bytes[i] === 41) depth--;
      }
      if (depth !== 0) return null;
      previous = "";
      continue;
    }
    if (byte === 60 && bytes[i + 1] !== 60) {
      i = bytes.indexOf(62, i + 1);
      if (i < 0) return null;
      i++;
      previous = "";
      continue;
    }
    if (byte === 60 && bytes[i + 1] === 60) {
      i += 2;
      previous = "";
      continue;
    }
    if (delimiter(byte) && byte !== 47) {
      i++;
      continue;
    }
    const start = i++;
    while (i < bytes.length && !delimiter(bytes[i]!)) i++;
    if (i - start > 64) return null;
    const token = bytes.toString("latin1", start, i);
    if (token.includes("#") || ["/ObjStm", "/XRef", "/Encrypt", "/Prev"].includes(token))
      return null;
    if (token === "stream") {
      i = bytes.indexOf("endstream", i);
      if (i < 0) return null;
      i += 9;
      previous = "";
      continue;
    }
    if (previous === "/Type") {
      if (token === "/Page") pages++;
      if (token === "/Catalog") catalog = true;
      if (token === "/Pages") pageTree = true;
    }
    if (previous === "/Count") {
      if (!/^[1-9]\d{0,8}$/.test(token)) return null;
      let next = i;
      while (next < bytes.length) {
        if (bytes[next]! <= 32) next++;
        else if (bytes[next] === 37) {
          while (next < bytes.length && bytes[next] !== 10 && bytes[next] !== 13) next++;
        } else break;
      }
      // A second scalar is an indirect reference, not a direct page count.
      if (next < bytes.length && !delimiter(bytes[next]!)) return null;
      count = Math.max(count, Number(token));
    }
    previous = token;
  }
  return catalog && pageTree && pages > 0 && count === pages ? pages : null;
};

interface Storage {
  readonly fileSystem: FileSystem.FileSystem;
  readonly attachmentsDir: string;
  readonly remote: boolean;
}

interface ClaudeReservation {
  readonly budget: { readonly remainingBytes: number; readonly remainingPages: number };
  readonly reserve: (bytes: number, pages?: number) => void;
}

type ClaudeInput = Storage & {
  readonly pdfReservation: ClaudeReservation;
  readonly skills?: ReadonlyMap<string, ClaudeSkillTarget>;
  readonly skillMentionsFrom?: number;
  readonly contextBlocks?: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
};

type Request = Storage & {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
} & (
    | { readonly provider: "codex"; readonly supportsAudio?: Effect.Effect<boolean> }
    | (ClaudeInput & { readonly provider: "claude" })
  );

type NativeMedia =
  | { type: "image"; mimeType: ImageMime; data: string }
  | { type: "document"; mimeType: "application/pdf"; data: string }
  | { type: "localAudio"; path: string };

type MediaDelivery =
  | { strategy: "unavailable"; diagnostic: { code: "ARTIFACT_NOT_FOUND"; attachmentId: string } }
  | { strategy: "workspace_reference"; path: string; mimeType: string }
  | { strategy: "native_inline"; media: NativeMedia };

const referencePath = (path: string, remote: boolean) =>
  remote
    ? `@attachments/${path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)}`
    : path;

const inspectAttachment = Effect.fn("MediaDeliveryPlanner.inspect")(
  function* (input: Storage, attachment: ChatAttachment) {
    const path = resolveAttachmentPath({ attachmentsDir: input.attachmentsDir, attachment });
    if (path === null) return;
    const file = yield* input.fileSystem.open(path);
    const info = yield* file.stat;
    if (info.type !== "File") return;
    const size = Number(info.size);
    const generic = GENERIC_MIME_TYPES.has(declaredMimeType(attachment));
    const header =
      generic || attachment.type === "image"
        ? Option.getOrUndefined(yield* file.readAlloc(32, { position: 0n }))
        : undefined;
    const mimeType = resolveMediaMimeType(attachment, header ?? new Uint8Array());
    return { file, size, mimeType, path, reference: referencePath(path, input.remote) };
  },
  Effect.catchIf(
    (error) => error.reason._tag === "NotFound",
    () => Effect.undefined,
  ),
);

type Artifact = NonNullable<Effect.Success<ReturnType<typeof inspectAttachment>>>;

// A positional prefix probe must not eat the first bytes of the image or document.
const readMedia = Effect.fn("MediaDeliveryPlanner.read")(function* ({ file, size }: Artifact) {
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const read = yield* file.read(bytes.subarray(offset), { position: BigInt(offset) });
    if (read === 0) return;
    offset += read;
  }
  return Number((yield* file.stat).size) === size ? bytes : undefined;
});

function makeFrameBudget(
  input: Request,
  textBlocks: ReadonlyArray<{ type: "text"; text: string }>,
) {
  let remainingRaw = REMOTE_RAW_BYTES;
  let remainingUrls = CODEX_REMOTE_URL_BYTES;
  // Claude sends a JSON line inside a JSON frame. Include both layers of escaping for user text.
  const content =
    input.provider === "claude" ? [...(input.contextBlocks ?? []), ...textBlocks] : textBlocks;
  const json = encodeJson(content);
  let remainingFrame =
    REMOTE_FRAME_BYTES -
    ENVELOPE_BYTES -
    Buffer.byteLength(input.provider === "claude" && input.remote ? encodeJson(json) : json);
  if (input.provider === "claude") input.pdfReservation.reserve(Buffer.byteLength(json));
  return (artifact: Artifact) => {
    const encoded = base64Bytes(artifact.size);
    const retained = encoded + MEDIA_BLOCK_OVERHEAD;
    const url = input.provider === "codex" ? encoded + imagePrefix(artifact.mimeType).length : 0;
    const fits = () =>
      (!input.remote ||
        (artifact.size <= remainingRaw && retained <= remainingFrame && url <= remainingUrls)) &&
      (input.provider === "codex" || retained <= input.pdfReservation.budget.remainingBytes);
    return {
      fits,
      reserve(pages: number) {
        // A simultaneous steer may have spent some of the live session reservation while we read.
        if (!fits()) return false;
        if (input.provider === "claude") {
          if (pages > 0 && pages > input.pdfReservation.budget.remainingPages) return false;
          input.pdfReservation.reserve(retained, pages);
        }
        remainingRaw -= artifact.size;
        remainingUrls -= url;
        remainingFrame -= retained;
        return true;
      },
    };
  };
}

export const planMediaDelivery = Effect.fn("MediaDeliveryPlanner.plan")(
  function* (input: Request) {
    const artifacts = yield* Effect.forEach(input.attachments, (attachment) =>
      inspectAttachment(input, attachment),
    );
    const paths = new Map<ChatAttachment, string>();
    const localPaths = new Map<string, string>();
    const items: MediaDelivery[] = [];
    for (const [index, attachment] of input.attachments.entries()) {
      const artifact = artifacts[index];
      if (!artifact) {
        const diagnostic = { code: "ARTIFACT_NOT_FOUND", attachmentId: attachment.id } as const;
        items.push({ strategy: "unavailable", diagnostic });
        yield* Effect.logWarning("orchestration-v2.media-unavailable", diagnostic);
        continue;
      }
      paths.set(attachment, artifact.reference);
      localPaths.set(artifact.reference, artifact.path);
      items.push({
        strategy: "workspace_reference",
        path: artifact.reference,
        mimeType: artifact.mimeType,
      });
    }
    const text = yield* providerMessageTextWithAttachmentPaths({
      text: input.text,
      attachments: input.attachments,
      resolveAttachmentPath: (attachment) => paths.get(attachment) ?? null,
      resolveExtractedTextPath: (path) =>
        DocumentText.resolveExtractedTextPath(localPaths.get(path)!).pipe(
          Effect.provideService(FileSystem.FileSystem, input.fileSystem),
          Effect.map((sidecar) => sidecar && referencePath(sidecar, input.remote)),
        ),
    });
    const dispatch =
      input.provider === "claude" && input.skills !== undefined
        ? planClaudeSkillDispatch(text, input.skills, input.skillMentionsFrom)
        : undefined;
    const leading = dispatch?.leadingText;
    const trailing = dispatch?.commandText ?? text;
    const budget = makeFrameBudget(
      input,
      [leading, trailing].flatMap((value) =>
        value ? [{ type: "text" as const, text: value }] : [],
      ),
    );

    // Images have priority over PDFs. Replace in place so native blocks retain attachment order.
    const documents: number[] = [];
    const audio = makeCodexAudioBatch();
    let supportsAudio: boolean | undefined;
    for (const [index, attachment] of input.attachments.entries()) {
      const artifact = artifacts[index];
      if (!artifact || artifact.size === 0) continue;
      if (
        attachment.type === "file" &&
        "source" in attachment &&
        attachment.source?._tag === "pasted-text"
      )
        continue;
      const { mimeType } = artifact;
      if (isImage(mimeType)) {
        const slot = budget(artifact);
        if (artifact.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES || !slot.fits()) continue;
        const bytes = yield* readMedia(artifact);
        if (bytes && slot.reserve(0)) {
          items[index] = {
            strategy: "native_inline",
            media: { type: "image", mimeType, data: bytes.toString("base64") },
          };
        }
      } else if (input.provider === "claude") {
        if (mimeType === "application/pdf" && artifact.size <= MAX_PDF_BYTES) documents.push(index);
      } else if (
        !input.remote &&
        input.supportsAudio &&
        !audio.overBudget &&
        attachment.type === "file"
      ) {
        const extension = attachmentFileExtension(attachment.name);
        if (!codexAudioExtensions.has(extension)) continue;
        supportsAudio ??= yield* input.supportsAudio;
        if (supportsAudio && (yield* audio.add(artifact.file, extension))) {
          items[index] = {
            strategy: "native_inline",
            media: { type: "localAudio", path: artifact.path },
          };
        }
      }
    }
    if (input.provider === "claude") {
      for (const index of documents) {
        const artifact = artifacts[index]!;
        const slot = budget(artifact);
        if (input.pdfReservation.budget.remainingPages <= 0 || !slot.fits()) continue;
        const bytes = yield* readMedia(artifact);
        if (!bytes) continue;
        const pages = estimateClaudePdfPages(bytes);
        if (pages === null || !slot.reserve(pages)) continue;
        items[index] = {
          strategy: "native_inline",
          media: { type: "document", mimeType: "application/pdf", data: bytes.toString("base64") },
        };
      }
    } else if (audio.overBudget) {
      // Codex audio limits are all-or-nothing, independent of images in the same turn.
      for (const [index, item] of items.entries()) {
        if (item.strategy === "native_inline" && item.media.type === "localAudio") {
          items[index] = {
            strategy: "workspace_reference",
            path: item.media.path,
            mimeType: artifacts[index]!.mimeType,
          };
        }
      }
    }
    return { items, leading, trailing };
  },
  Effect.scoped,
  (effect, input) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver:
              input.provider === "codex"
                ? CODEX_DRIVER_KIND
                : ProviderDriverKind.make("claudeAgent"),
            detail: "Failed to read a saved attachment.",
            reason: "attachment_unreadable",
            cause,
          }),
      ),
    ),
);

export const makeCodexInputPlanner = (
  storage: Storage,
  models: Effect.Effect<ReadonlyArray<ServerProviderModel>> | undefined,
) =>
  Effect.fn("MediaDeliveryPlanner.codex")(function* (
    message: Pick<ProviderAdapter.ProviderAdapterTurnMessage, "text" | "attachments">,
    model: string,
  ) {
    // The composer accepts any currency sigil. Codex parses only $name.
    const text = message.text.replace(SKILL_MENTION_PATTERN, "$1$$$2");
    const result: CodexSchema.V2TurnStartParams__UserInput[] = [];
    if (!message.attachments.length) {
      if (!text)
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CODEX_DRIVER_KIND,
          detail: "Turn requires non-empty text or attachments.",
        });
      return [{ type: "text" as const, text }];
    }
    const plan = yield* planMediaDelivery({
      ...storage,
      provider: "codex",
      text,
      attachments: message.attachments,
      ...(models
        ? {
            supportsAudio: Effect.map(models, (catalog) =>
              catalog.some((candidate) => candidate.slug === model && candidate.supportsAudioInput),
            ),
          }
        : {}),
    });
    if (plan.trailing) result.push({ type: "text", text: plan.trailing });
    for (const item of plan.items) {
      if (item.strategy !== "native_inline") continue;
      const media = item.media;
      if (media.type === "localAudio") result.push(media);
      if (media.type === "image")
        result.push({ type: "image", url: imagePrefix(media.mimeType) + media.data });
    }
    return result;
  });

export const planClaudeContent = Effect.fn("MediaDeliveryPlanner.claude")(function* (
  input: ClaudeInput & {
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
  },
) {
  const plan = yield* planMediaDelivery({ ...input, provider: "claude" });
  const content: Exclude<SDKUserMessage["message"]["content"], string> = [
    ...(input.contextBlocks ?? []),
  ];
  if (plan.leading) content.push({ type: "text", text: plan.leading });
  for (const item of plan.items) {
    if (item.strategy !== "native_inline") continue;
    const media = item.media;
    if (media.type === "image")
      content.push({
        type: "image",
        source: { type: "base64", media_type: media.mimeType, data: media.data },
      });
    if (media.type === "document")
      content.push({
        type: "document",
        source: { type: "base64", media_type: media.mimeType, data: media.data },
      });
  }
  // A skill expands only when its command is the last text block.
  if (plan.trailing) content.push({ type: "text", text: plan.trailing });
  return content;
});
