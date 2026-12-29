import * as Schema from "effect/Schema";
import type { RemoteAgyProxyHandleLike } from "./remoteWorkspaceRuntime.ts";

// The client-only package entry does not export the codec's uncompressed frame limit.
export const REMOTE_ACP_FRAME_BYTES = 16 * 1024 * 1024;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const escapedJsonBytes = (value: unknown) =>
  Buffer.byteLength(encodeJson(encodeJson(value)), "utf8") - 2;

const Reference = Schema.Struct({
  name: Schema.String,
  mimeType: Schema.String,
  uri: Schema.String,
  size: Schema.Number,
  path: Schema.String,
  environment: Schema.Literals(["workspace", "local"]),
});
export type AcpAttachmentReference = typeof Reference.Type;
const isReference = Schema.is(Reference);

export function attachmentLink(file: AcpAttachmentReference, reason: string) {
  const { name, mimeType, uri, size, path, environment } = file;
  return {
    type: "resource_link" as const,
    uri,
    name,
    mimeType,
    size,
    description: `Delivered as a resource link in the ${environment} environment at ${path} (${reason}).`,
    _meta: { t3: { delivery: "resource_link", environment, path, reason } },
  };
}

// The adapter adds context after the files were planned. Recheck the actual nested
// envelope before sending, without re-encoding large Base64 strings on ordinary turns.
export function fitRemoteAcpPrompt(
  line: string,
  message: Record<string, unknown>,
  lease: Pick<RemoteAgyProxyHandleLike, "leaseId" | "leaseGeneration">,
) {
  const params = message.params;
  const envelope = {
    type: "agy.stdio.in",
    leaseId: lease.leaseId,
    leaseGeneration: lease.leaseGeneration,
  };
  const limit =
    REMOTE_ACP_FRAME_BYTES - 1 - Buffer.byteLength(encodeJson({ ...envelope, line: "" }));
  if (line.length * 3 <= limit) return line;
  let bytes = Buffer.byteLength(encodeJson(line)) - 2;
  if (
    bytes <= limit ||
    !params ||
    typeof params !== "object" ||
    !("prompt" in params) ||
    !Array.isArray(params.prompt)
  ) {
    return line;
  }
  const blocks: unknown[] = params.prompt;
  const replacements = blocks.flatMap((block, index) => {
    const meta = (block as { _meta?: { t3?: unknown } } | null)?._meta?.t3;
    if (!isReference(meta) || !("delivery" in meta) || meta.delivery !== "native_inline") return [];
    const link = attachmentLink(meta, "frame budget");
    const savings = escapedJsonBytes(block) - escapedJsonBytes(link);
    return savings > 0 ? [{ index, link, savings }] : [];
  });
  replacements.sort((a, b) => b.savings - a.savings || a.link.uri.localeCompare(b.link.uri));
  const prompt = blocks.slice();
  for (const { index, link, savings } of replacements) {
    prompt[index] = link;
    bytes -= savings;
    if (bytes <= limit) break;
  }
  if (bytes > limit)
    throw new RangeError("ACP prompt exceeds the remote frame budget after linking attachments.");
  return encodeJson({ ...message, params: { ...params, prompt } });
}
