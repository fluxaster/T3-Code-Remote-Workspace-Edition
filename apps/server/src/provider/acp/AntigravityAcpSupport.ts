import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type AntigravityAuthMethod,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ProviderSendTurnInput,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
} from "../antigravityAuthSupport.ts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  unknownRecord,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import { GENERIC_MIME_TYPES } from "@t3tools/shared/image";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import packageJson from "../../../package.json" with { type: "json" };
import { TOOL_CALL, TOOL_SEARCH } from "../../mcp/McpToolExposure.ts";
import { resolveMediaMimeType } from "../../orchestration-v2/MediaDeliveryPlanner.ts";
import {
  REMOTE_ACP_FRAME_BYTES,
  attachmentLink,
  escapedJsonBytes,
  type AcpAttachmentReference,
} from "../../remote/remoteAcpFrame.ts";
import { ANTIGRAVITY_PLUGIN_MANIFEST_PATHS } from "../Drivers/AntigravitySkills.ts";
import {
  antigravityModelOptions,
  antigravityServesT3Code,
  antigravitySessionMode,
  antigravityThinkingConfig,
  compareAntigravityVersions,
  legacyAntigravityFamily,
  OPEN_MODEL_ACCESS_RELEASE,
  parseAntigravityVersion,
} from "./AntigravityConfig.ts";
export {
  antigravityModelOptions,
  antigravityServesT3Code,
  antigravitySessionMode,
  antigravityThinkingConfig,
  legacyAntigravityFamily,
  OPEN_MODEL_ACCESS_RELEASE,
};
import { normalizeAntigravitySessionUpdate } from "./AntigravityProtocol.ts";

export interface AntigravityAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  | "authMethodId"
  | "authenticateEagerly"
  | "cancelBehavior"
  | "clientCapabilities"
  | "clientInfo"
  | "onStderr"
  | "resumeMethod"
  | "sessionMeta"
  | "transformSessionUpdate"
  | "transformStdout"
> {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly onAuthorizationUrl?: (url: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Serve `fs/read_text_file` from T3 instead of the agent's native reader. */
  readonly clientFileReads?: boolean;
  readonly clientCapabilities?: AcpSessionRuntime.AcpSessionRuntimeOptions["clientCapabilities"];
  /** Conversational sessions only; helpers and probes leave the system prompt untouched. */
  readonly sessionSystemPromptAppend?: string;
  /** Client MCP servers whose tools the model sees directly instead of via `call_mcp_tool`. */
  readonly eagerMcpServers?: ReadonlyArray<string>;
  readonly authMethod?: AntigravityAuthMethod;
  /** Servers the profile's own config already loads; agy keeps a session copy as `<name>_<hash>`. */
  readonly profileMcpNames?: ReadonlyArray<string>;
}

// `agy acp` 1.5.0 steers a running turn with the next prompt; the 1.4 harness queues it.
const PROMPT_STEERING_RELEASE = [1, 5, 0] as const;
// `agy` 1.5.26 lazy-loads client MCP servers via `call_mcp_tool` unless `_meta` names them eager.
const EAGER_MCP_SERVERS_RELEASE = [1, 5, 26] as const;
export const antigravitySteersWithPrompt = (
  initializeResult: EffectAcpSchema.InitializeResponse,
) => {
  const parsed = parseAntigravityVersion(initializeResult.agentInfo?.version);
  return parsed !== undefined && compareAntigravityVersions(parsed, PROMPT_STEERING_RELEASE) >= 0;
};

export const antigravityAppendsSystemPrompt = (
  initializeResult: EffectAcpSchema.InitializeResponse,
) => {
  const extension = initializeResult.agentCapabilities?._meta?.antigravity;
  return (
    Predicate.isObject(extension) &&
    Predicate.isObject(extension.systemPrompt) &&
    extension.systemPrompt.append === true
  );
};

export function antigravitySessionMeta(
  initializeResult: EffectAcpSchema.InitializeResponse,
  systemPromptAppend?: string,
  eagerMcpServers: ReadonlyArray<string> = [],
): EffectAcpSchema.NewSessionRequest["_meta"] | undefined {
  const version = parseAntigravityVersion(initializeResult.agentInfo?.version);
  const antigravity = {
    ...(systemPromptAppend !== undefined && antigravityAppendsSystemPrompt(initializeResult)
      ? { systemPrompt: { append: systemPromptAppend } }
      : {}),
    ...(eagerMcpServers.length > 0 &&
    version !== undefined &&
    compareAntigravityVersions(version, EAGER_MCP_SERVERS_RELEASE) >= 0
      ? { eagerMcpServers: [...eagerMcpServers] }
      : {}),
  };
  return Object.keys(antigravity).length > 0 ? { antigravity } : undefined;
}

// agy 1.5.29 dropped `oauth-business`; its Google sign-in now offers Gemini Enterprise itself.
export const antigravityAuthMethodId = (
  authMethod: AntigravityAuthMethod,
  initializeResult: EffectAcpSchema.InitializeResponse,
) =>
  authMethod === "oauth-business" &&
  initializeResult.authMethods !== undefined &&
  !initializeResult.authMethods.some((method) => method.id === authMethod)
    ? "oauth-personal"
    : authMethod;

export const makeAntigravityAcpRuntime = Effect.fn("makeAntigravityAcpRuntime")(function* (
  input: AntigravityAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  SecureRandom.SecureRandom | Scope.Scope
> {
  const profileMcpNames = new Set(input.profileMcpNames);
  const withoutProfileMcp = <Options extends AcpSessionRuntime.AcpSessionActivationOptions>(
    options: Options,
  ): Options => {
    const filter = (servers: ReadonlyArray<EffectAcpSchema.McpServer> | undefined) =>
      servers?.filter((server) => !("name" in server && profileMcpNames.has(String(server.name))));
    return {
      ...options,
      ...(options.mcpServers === undefined ? {} : { mcpServers: filter(options.mcpServers) }),
      ...(options.acpMcpServers === undefined
        ? {}
        : { acpMcpServers: filter(options.acpMcpServers) }),
      ...(options.httpMcpServers === undefined
        ? {}
        : { httpMcpServers: filter(options.httpMcpServers) }),
    };
  };
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...withoutProfileMcp(input),
      authMethodId: (initializeResult) =>
        antigravityAuthMethodId(input.authMethod ?? "oauth-personal", initializeResult),
      authenticateEagerly: true,
      resumeMethod: "resume",
      cancelBehavior: "wait-for-prompt",
      // agy 1.5.22 advertises no mcpCapabilities but accepts the user's HTTP MCP servers.
      acceptsUnadvertisedHttpMcp: true,
      clientInfo: { name: "t3-code", title: "T3 Code", version: packageJson.version },
      sessionMeta: (initializeResult) =>
        antigravitySessionMeta(
          initializeResult,
          input.sessionSystemPromptAppend,
          input.eagerMcpServers,
        ),
      clientCapabilities: {
        ...input.clientCapabilities,
        // Advertising writes swaps the agent's diff edits for whole-file client_edit_file.
        fs: {
          readTextFile: input.clientFileReads === true,
          writeTextFile: false,
        },
        terminal: false,
      },
      transformStdout: makeAntigravityStdoutTransform(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      onStderr: makeAntigravityStderrHandler(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      transformSessionUpdate: normalizeAntigravitySessionUpdate,
    }).pipe(
      Layer.provide(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
      ),
    ),
  );
  const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
    Effect.provide(context),
  );
  // The adapter passes only negotiated prompt capabilities to the attachment builder.
  // Annotate our copy per session so a local CLI keeps its full decoded-media budget.
  const start = () =>
    runtime.start().pipe(
      Effect.map((started) => {
        const init = started.initializeResult;
        const capabilities = init.agentCapabilities;
        const promptCapabilities: AntigravityPromptCapabilities = {
          ...capabilities?.promptCapabilities,
          transport: input.spawn.command === "remote-agy" ? "remote" : "local",
        };
        return {
          ...started,
          initializeResult: {
            ...init,
            agentCapabilities: { ...capabilities, promptCapabilities },
          },
        };
      }),
    );
  if (profileMcpNames.size === 0) return { ...runtime, start };
  return {
    ...runtime,
    start,
    newSession: (options) => runtime.newSession(options && withoutProfileMcp(options)),
    loadSession: (sessionId, options) =>
      runtime.loadSession(sessionId, options && withoutProfileMcp(options)),
    resumeSession: (sessionId, options) =>
      runtime.resumeSession(sessionId, options && withoutProfileMcp(options)),
    forkSession: (sessionId, options, meta) =>
      runtime.forkSession(sessionId, options && withoutProfileMcp(options), meta),
  };
});

export function antigravityPermissionMode(runtimeMode: RuntimeMode): string {
  switch (runtimeMode) {
    case "full-access":
      return "yolo";
    case "auto-accept-edits":
      return "auto_edit";
    case "auto":
      return "auto";
    case "approval-required":
      return "default";
  }
}

/**
 * The agy CLI rejects `yolo` and `auto_edit`, and sessions without native Auto reject `auto`.
 * Those stay in `default`, where it asks before acting and T3 answers from the live runtime
 * policy, so permission changes apply on the next turn without a restart.
 */
// Only calls that name T3's server: before agy 1.5.8 "Running <tool>" names no server, so another
// MCP server's tool of the same name would pass.
const ANTIGRAVITY_T3_MCP_TITLE = /^Run mcp_t3-code_(?<tool>[A-Za-z0-9_]+)\??$/;

// call_mcp_tool is the one call whose rawInput names a server and tool; in every other call
// rawInput is the tool's own arguments.
const ANTIGRAVITY_PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/;

const isAntigravityT3McpTool = (
  tool: string,
  toolArgs: Record<string, unknown> | undefined,
): boolean => {
  if (T3_MCP_TOOL_NAMES.has(tool) || tool === TOOL_SEARCH) return true;
  if (tool !== TOOL_CALL) return false;
  const target = typeof toolArgs?.name === "string" ? toolArgs.name.trim() : "";
  return (
    target.length > 0 &&
    target !== TOOL_CALL &&
    target !== TOOL_SEARCH &&
    T3_MCP_TOOL_NAMES.has(target)
  );
};

function isAntigravityT3McpRequest(request: EffectAcpSchema.RequestPermissionRequest): boolean {
  const title = request.toolCall.title?.trim() ?? "";
  const rawInput = unknownRecord(request.toolCall.rawInput);
  const proxiedTool = ANTIGRAVITY_PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  if (proxiedTool !== undefined) {
    return (
      rawInput?.ServerName === "t3-code" &&
      rawInput.ToolName === proxiedTool &&
      isAntigravityT3McpTool(proxiedTool, unknownRecord(rawInput.Arguments))
    );
  }
  if (typeof rawInput?.CommandLine === "string") return false;
  const tool = ANTIGRAVITY_T3_MCP_TITLE.exec(title)?.groups?.tool;
  return tool !== undefined && isAntigravityT3McpTool(tool, rawInput);
}

export function antigravityPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
) {
  const disposition = acpPermissionDisposition(policy, request);
  if (disposition === "deny") return "deny";
  // T3 authorizes its own MCP server, so Auto and Auto-accept edits run it unasked, as Claude does.
  if (
    (policy.runtimeMode === "auto" || policy.runtimeMode === "auto-accept-edits") &&
    (policy.approvalPolicy === undefined || policy.approvalPolicy === "never") &&
    isAntigravityT3McpRequest(request)
  ) {
    return "allow";
  }
  // agy's Auto has already reviewed what it sends; the user decides unless the sandbox forbids it.
  return policy.runtimeMode === "auto" ? "ask" : disposition;
}

/** The runtime mode an Antigravity session mode grants; the inverse of `antigravityPermissionMode`. */
export function antigravityRuntimeModeForSessionMode(modeId: string): RuntimeMode | undefined {
  switch (modeId) {
    case "yolo":
      return "full-access";
    case "auto_edit":
      return "auto-accept-edits";
    case "auto":
      return "auto";
    case "default":
      return "approval-required";
    default:
      return undefined;
  }
}

function resolveAntigravityModel(input: {
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly model: string | null | undefined;
  readonly defaultModel?: string | undefined;
}): string | undefined {
  if (input.model && input.model !== ANTIGRAVITY_DEFAULT_MODEL) return input.model;
  if (!input.defaultModel) return undefined;
  const listed = antigravityModelOptions(input.configOptions).map((option) => option.value);
  // A 1.3 ID also sets a thinking level, so the alias selects the family the picker shows.
  return listed.includes(input.defaultModel)
    ? input.defaultModel
    : legacyAntigravityFamily(listed, input.defaultModel);
}

/** Never replace a saved selection with the default returned by a cold resume. */
export const applyAntigravityAcpModelSelection = Effect.fn("applyAntigravityAcpModelSelection")(
  function* <E>(input: {
    readonly runtime: Pick<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      "getConfigOptions" | "setModel" | "setConfigOption"
    >;
    readonly model: string | null | undefined;
    readonly defaultModel?: string | undefined;
    readonly mapError: (cause: EffectAcpErrors.AcpError) => E;
  }): Effect.fn.Return<string | undefined, E> {
    const configOptions = yield* input.runtime.getConfigOptions;
    const modelConfig = configOptions.find((option) => option.id === "model");
    const current = modelConfig?.type === "select" ? modelConfig.currentValue : undefined;
    const resolved = resolveAntigravityModel({
      configOptions,
      model: input.model,
      defaultModel: input.defaultModel,
    });
    // Only the runtime knows whether a matching cached value was confirmed.
    if (resolved === undefined) return current;
    const listed = antigravityModelOptions(configOptions).map((option) => option.value);
    const legacyFamily = listed.includes(resolved)
      ? undefined
      : legacyAntigravityFamily(listed, resolved);
    if (legacyFamily !== undefined) {
      yield* input.runtime
        .setConfigOption("model", resolved, { allowUnlistedValue: true })
        .pipe(Effect.mapError(input.mapError));
      return legacyFamily;
    }
    if (!listed.includes(resolved)) {
      return yield* Effect.fail(
        input.mapError(
          EffectAcpErrors.AcpRequestError.invalidParams(
            `Antigravity model '${resolved}' is unavailable for this Google account. Select an available model.`,
          ),
        ),
      );
    }
    yield* input.runtime.setModel(resolved).pipe(Effect.mapError(input.mapError));
    return resolved;
  },
);

const IMAGE_MIME_TYPES = new Set(["image/bmp", "image/jpeg", "image/png", "image/webp"]);
const AUDIO_MIME_TYPES = new Set([
  "audio/aac",
  "audio/flac",
  "audio/mp3",
  "audio/mpeg",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/webm",
]);
const ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/typescript",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/x-sh",
]);
const TEXT_FILE_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".mdx",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".html",
  ".css",
  ".scss",
  ".less",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".graphql",
  ".svelte",
  ".vue",
  ".log",
  ".diff",
  ".patch",
  ".ini",
  ".conf",
]);
const ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES = 1024 * 1024;
const ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES = 30 * 1024 * 1024;
// The uncompressed agy.stdio.in frame holds an escaped JSON-RPC line. Leave room
// for the lease, request ID, runtime instructions and app context added after planning.
const REMOTE_PROMPT_BYTES = REMOTE_ACP_FRAME_BYTES - 64 * 1024;

type AntigravityPromptCapabilities = NonNullable<
  EffectAcpSchema.AgentCapabilities["promptCapabilities"]
> & { readonly transport?: "local" | "remote" };
type Attachment = NonNullable<ProviderSendTurnInput["attachments"]>[number];
type PromptBlock = EffectAcpSchema.ContentBlock;
type InlineKind = "image" | "audio" | "text";
interface PromptAttachment {
  readonly id: string;
  readonly filePath: string;
  readonly reference: AcpAttachmentReference;
}

const readAttachment = Effect.fn("Antigravity.readAttachment")(function* (
  filePath: string,
  name: string,
  bytesToRead: number,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stream(filePath, { bytesToRead }).pipe(
    Stream.runCollect,
    Effect.map((chunks) => Buffer.concat(chunks)),
    Effect.mapError(() =>
      EffectAcpErrors.AcpRequestError.invalidParams(`Could not read attachment '${name}'.`),
    ),
  );
});

function inlineLimit(kind: InlineKind) {
  switch (kind) {
    case "image":
      return PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
    case "audio":
      return ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES;
    case "text":
      return ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES;
  }
}

function textResource(file: AcpAttachmentReference, bytes: Buffer): PromptBlock | undefined {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? "UTF-16LE"
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? "UTF-16BE"
        : "UTF-8";
  const decoded = Option.liftThrowable((data: Uint8Array) =>
    new TextDecoder(encoding, { fatal: true }).decode(data),
  )(bytes);
  if (Option.isNone(decoded) || decoded.value.includes("\0")) return undefined;
  return {
    type: "resource",
    resource: { uri: file.uri, mimeType: file.mimeType, text: decoded.value },
  };
}

export const buildAntigravityPrompt = Effect.fn("buildAntigravityPrompt")(function* (input: {
  readonly input: ProviderSendTurnInput["input"];
  readonly attachments: ProviderSendTurnInput["attachments"];
  readonly resolveAttachmentPath: (attachment: Attachment) => string | null;
  readonly promptCapabilities: AntigravityPromptCapabilities | undefined;
}): Effect.fn.Return<
  ReadonlyArray<PromptBlock>,
  EffectAcpErrors.AcpError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const caps = input.promptCapabilities;
  const text = input.input?.trim();
  const leading: PromptBlock[] = text ? [{ type: "text", text }] : [];
  const planned: Array<PromptBlock | undefined> = [];
  const candidates: Array<{ file: PromptAttachment; index: number; kind: InlineKind }> = [];

  // Inspect all uploads first. Only a short signature is needed to classify a generic upload.
  for (const attachment of input.attachments ?? []) {
    const filePath = input.resolveAttachmentPath(attachment);
    if (!filePath) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Invalid attachment '${attachment.name}'.`,
      );
    }
    const unreadable = () =>
      EffectAcpErrors.AcpRequestError.invalidParams(
        `Could not read attachment '${attachment.name}'.`,
      );
    const info = yield* fileSystem.stat(filePath).pipe(Effect.mapError(unreadable));
    if (info.type !== "File") return yield* unreadable();
    if (
      attachment.type === "file" &&
      "source" in attachment &&
      attachment.source?._tag === "pasted-text"
    )
      continue;
    const size = Number(info.size);
    const declared = attachment.mimeType.split(";", 1)[0]!.trim().toLowerCase();
    const extension = path.extname(attachment.name).toLowerCase();
    const generic = !declared || GENERIC_MIME_TYPES.has(declared);
    const needsSignature =
      (generic && (caps !== undefined || !TEXT_FILE_EXTENSIONS.has(extension))) ||
      (caps?.image === true &&
        declared.startsWith("image/") &&
        size <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
    const header =
      needsSignature && size > 0
        ? yield* readAttachment(filePath, attachment.name, Math.min(32, size))
        : new Uint8Array();
    const mimeType = resolveMediaMimeType(attachment, header);
    const kind: InlineKind | undefined = IMAGE_MIME_TYPES.has(mimeType)
      ? "image"
      : AUDIO_MIME_TYPES.has(mimeType)
        ? "audio"
        : mimeType.startsWith("text/") ||
            TEXT_MIME_TYPES.has(mimeType) ||
            (generic && mimeType === declared && TEXT_FILE_EXTENSIONS.has(extension))
          ? "text"
          : undefined;
    const remote = caps?.transport === "remote";
    const reference: AcpAttachmentReference = {
      name: attachment.name,
      environment: remote ? "workspace" : "local",
      path: remote ? `@attachments/${path.basename(filePath)}` : filePath,
      uri: remote
        ? `workspace:/@attachments/${encodeURIComponent(path.basename(filePath))}`
        : (yield* path.toFileUrl(filePath).pipe(Effect.mapError(unreadable))).href,
      size,
      mimeType,
    };
    const index = planned.length;
    if (mimeType.startsWith("video/")) {
      planned.push(attachmentLink(reference, "video"));
    } else if (mimeType === "application/pdf") {
      planned.push(attachmentLink(reference, "PDF"));
    } else if (kind && (kind === "text" ? caps?.embeddedContext : caps?.[kind])) {
      if (size > inlineLimit(kind)) {
        planned.push(attachmentLink(reference, "file size limit"));
      } else {
        planned.push(attachmentLink(reference, "inline budget"));
        candidates.push({ file: { id: attachment.id, filePath, reference }, index, kind });
      }
    } else if (!text || caps?.transport === "remote") {
      planned.push(attachmentLink(reference, "workspace file"));
    }
  }

  // Start with every reference accounted for. Prefer small native media, then text,
  // breaking ties by upload ID; replacements stay in the original attachment slots.
  const initial = [...leading, ...planned.filter((block) => block !== undefined)];
  let frameRemaining =
    caps?.transport === "local" ? Infinity : REMOTE_PROMPT_BYTES - escapedJsonBytes(initial);
  let mediaRemaining = ANTIGRAVITY_MAX_INLINE_MEDIA_BYTES;
  let totalRemaining = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  candidates.sort(
    (left, right) =>
      Number(left.kind === "text") - Number(right.kind === "text") ||
      left.file.reference.size - right.file.reference.size ||
      left.file.id.localeCompare(right.file.id),
  );
  for (const { file, index, kind } of candidates) {
    const { reference, filePath } = file;
    const { size, mimeType, name } = reference;
    if (size > totalRemaining || (kind !== "text" && size > mediaRemaining)) continue;
    const allowance = frameRemaining + escapedJsonBytes(planned[index]);
    const metadata =
      reference.environment === "workspace"
        ? { _meta: { t3: { delivery: "native_inline", ...reference } } }
        : {};
    const binaryBytes =
      kind === "text"
        ? 0
        : escapedJsonBytes({ type: kind, data: "", mimeType, ...metadata }) +
          4 * Math.ceil(size / 3);
    if (binaryBytes > allowance) continue;
    const bytes = yield* readAttachment(filePath, name, size + 1);
    if (bytes.length !== size) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Attachment '${name}' changed while being read.`,
      );
    }
    const block =
      kind === "text"
        ? textResource(reference, bytes)
        : ({ type: kind, data: bytes.toString("base64"), mimeType } as const);
    if (!block) {
      if (reference.environment === "workspace" || !text) {
        planned[index] = attachmentLink(reference, "text encoding");
      } else {
        planned[index] = undefined;
      }
      continue;
    }
    const inline = { ...block, ...metadata };
    const wireBytes = kind === "text" ? escapedJsonBytes(inline) : binaryBytes;
    if (wireBytes > allowance) continue;
    planned[index] = inline;
    frameRemaining = allowance - wireBytes;
    totalRemaining -= size;
    if (kind !== "text") mediaRemaining -= size;
  }
  const blocks = [...leading, ...planned.filter((block) => block !== undefined)];
  if (blocks.length === 0) {
    return yield* EffectAcpErrors.AcpRequestError.invalidParams(
      "A turn requires text or supported attachments.",
    );
  }
  return blocks;
});

const decodeAntigravityMcpConfig = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      mcpServers: Schema.Record(
        Schema.String,
        Schema.Struct({ disabled: Schema.optional(Schema.Boolean) }),
      ),
    }),
  ),
);

const decodeAntigravityPluginPreferences = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      plugins: Schema.optional(
        Schema.Record(Schema.String, Schema.Struct({ enabled: Schema.optional(Schema.Boolean) })),
      ),
    }),
  ),
);

const decodeAntigravityPluginManifest = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ disabled: Schema.optional(Schema.Boolean) })),
);

// agy skips a plugin without a manifest, with one that does not parse, or with
// `"disabled": true` unless config.json enables it.
const isAntigravityPluginLoaded = Effect.fn("isAntigravityPluginLoaded")(function* (
  pluginDirectory: string,
  enabled: boolean | undefined,
) {
  if (enabled === false) return false;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const segments of ANTIGRAVITY_PLUGIN_MANIFEST_PATHS) {
    const raw = yield* fs
      .readFileString(path.join(pluginDirectory, ...segments))
      .pipe(Effect.option);
    if (Option.isNone(raw)) continue;
    const manifest = yield* decodeAntigravityPluginManifest(raw.value.replace(/^\uFEFF/, "")).pipe(
      Effect.option,
    );
    return Option.isSome(manifest) && (manifest.value.disabled !== true || enabled === true);
  }
  return false;
});

const readEnabledMcpNames = Effect.fn("readEnabledMcpNames")(function* (configFile: string) {
  const fs = yield* FileSystem.FileSystem;
  const config = yield* fs
    .readFileString(configFile)
    .pipe(Effect.flatMap(decodeAntigravityMcpConfig), Effect.option);
  if (Option.isNone(config)) return [];
  return Object.entries(config.value.mcpServers)
    .filter(([, server]) => server.disabled !== true)
    .map(([name]) => name);
});

export const readAntigravityProfileMcpNames = Effect.fn("readAntigravityProfileMcpNames")(
  function* (profileDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configDirectory = path.join(profileDirectory, "config");
    const names = yield* readEnabledMcpNames(path.join(configDirectory, "mcp_config.json"));

    const pluginsDirectory = path.join(configDirectory, "plugins");
    const plugins = yield* fs.readDirectoryEntries(pluginsDirectory).pipe(
      Effect.map(directoryCandidateNames),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    if (plugins.length === 0) return names;
    const preferences = yield* fs
      .readFileString(path.join(configDirectory, "config.json"))
      .pipe(Effect.flatMap(decodeAntigravityPluginPreferences), Effect.option);
    const pluginPreferences = Option.isSome(preferences) ? preferences.value.plugins : undefined;
    for (const plugin of plugins.toSorted()) {
      const pluginDirectory = path.join(pluginsDirectory, plugin);
      if (
        !(yield* isAntigravityPluginLoaded(pluginDirectory, pluginPreferences?.[plugin]?.enabled))
      ) {
        continue;
      }
      // agy reports a plugin's server as `<plugin>_<server>` in GetMcpServerStates.
      const pluginNames = yield* readEnabledMcpNames(path.join(pluginDirectory, "mcp_config.json"));
      names.push(...pluginNames.map((name) => `${plugin}_${name}`));
    }
    return names;
  },
);

const AntigravityMcpStates = Schema.Struct({
  states: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        spec: Schema.Struct({ serverName: Schema.String }),
        status: Schema.String,
      }),
    ),
  ),
});

const terminalProfileMcpStatuses = new Set([
  "MCP_SERVER_STATUS_READY",
  "MCP_SERVER_STATUS_ERROR",
  "MCP_SERVER_STATUS_DISABLED_BY_ADMIN",
]);

const PROFILE_MCP_EARLY_POLL_DELAYS: ReadonlyArray<Duration.Duration> = [
  Duration.millis(25),
  Duration.millis(50),
  Duration.millis(75),
  Duration.millis(100),
  Duration.millis(125),
  Duration.millis(125),
];
const PROFILE_MCP_STEADY_POLL_DELAY = Duration.millis(250);

// Poll shortly after session setup so fast servers do not sit through a 250ms tick,
// while staying aligned to 250ms/500ms boundaries before settling to the 250ms cadence.
export const antigravityProfileMcpPollSchedule = Schedule.spaced(
  PROFILE_MCP_STEADY_POLL_DELAY,
).pipe(
  Schedule.modifyDelay(({ attempt, duration }) =>
    Effect.succeed(PROFILE_MCP_EARLY_POLL_DELAYS[attempt - 1] ?? duration),
  ),
);

// agy registers profile MCP tools asynchronously. The language server in this process knows
// which servers have settled; the shared schema cache belongs to the whole profile.
export const waitForAntigravityProfileMcpServers = Effect.fn("waitForAntigravityProfileMcpServers")(
  function* (profileDirectory: string, logFile: string) {
    const fs = yield* FileSystem.FileSystem;
    const names = yield* readAntigravityProfileMcpNames(profileDirectory);
    if (names.length === 0) return;

    const log = yield* fs.readFileString(logFile).pipe(Effect.option);
    if (Option.isNone(log)) return;
    const port = Number(
      /^I.* server\.go:\d+\] Language server listening on random port at (\d+) for HTTP\r?$/m.exec(
        log.value,
      )?.[1],
    );
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return;

    const settled = HttpClient.post(
      `http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/GetMcpServerStates`,
      {
        headers: { "Connect-Protocol-Version": "1" },
        body: HttpBody.text("{}", "application/json"),
      },
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(AntigravityMcpStates)),
      Effect.map(({ states = [] }) => {
        const complete = new Set(
          states
            .filter(({ status }) => terminalProfileMcpStatuses.has(status))
            .map(({ spec }) => spec.serverName),
        );
        return names.every((name) => complete.has(name));
      }),
      Effect.orElseSucceed(() => true),
    );
    yield* settled.pipe(
      Effect.repeat({ schedule: antigravityProfileMcpPollSchedule, while: (ready) => !ready }),
      Effect.timeoutOption("10 seconds"),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(FetchHttpClient.layer),
    );
  },
);
