import * as fs from "node:fs";
import type {
  ClientCapabilities,
  FilesystemScope,
  RuntimeMode,
  WorkspaceRootDescriptor,
} from "../protocol/types.ts";
import { MAX_TASK_WAIT_MS } from "../protocol/taskQuery.ts";

const MAX_HOST_INSTRUCTIONS_BYTES = 64 * 1024;

export function normalizedInstructions(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

// Only project discovery adds a source heading. The file itself may start with one too.
function splitProjectInstructions(text: string) {
  const normalized = normalizedInstructions(text);
  const title = normalized.match(/^# (?:CLAUDE|AGENTS|GEMINI)\.md(?=\n)/i)?.[0] ?? "";
  return { title, body: normalized.slice(title.length).trim() };
}

export function instructionBody(text: string): string {
  return splitProjectInstructions(text).body;
}

/** Compare the complete input before applying the prompt budget. Auto-discovered
 * files may already carry an explicit client truncation marker. */
export function projectInstructionBlock(project: string, seen: ReadonlySet<string>): string {
  const { title, body } = splitProjectInstructions(project);
  if (!body || seen.has(body) || (title && seen.has(normalizedInstructions(project)))) return "";
  const suffix = "\n... [truncated; use workspace_read_file to inspect full instructions]";
  if (body.endsWith(suffix)) {
    const prefix = body.slice(0, -suffix.length);
    for (const prior of seen) {
      if (prefix && prior.startsWith(prefix)) return "";
    }
  }
  return project
    .trim()
    .slice(0, 12_000)
    .replace(/[\uD800-\uDBFF]$/, "");
}

/**
 * Reads an optional host-side global Markdown instruction file for chat sessions.
 * Returns undefined when unset, missing, empty, or unreadable (warns without failing startup).
 */
export function readHostInstructionsFile(
  filePath: string | undefined,
  tag: string,
): string | undefined {
  const src = filePath?.trim();
  if (!src) return undefined;
  try {
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) return undefined;
    const raw = fs.readFileSync(src, "utf8").trim();
    if (!raw) return undefined;
    const buf = Buffer.from(raw, "utf8");
    if (buf.byteLength <= MAX_HOST_INSTRUCTIONS_BYTES) return raw;
    let end = MAX_HOST_INSTRUCTIONS_BYTES;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
    return buf.subarray(0, end).toString("utf8").trimEnd();
  } catch (err) {
    console.warn(
      `[${tag}] failed to load host instructions (${src}): ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

/**
 * Formats platform-appropriate path guidance for Remote Workspace system instructions,
 * keeping dynamic policy checks delegated to `workspace_info`.
 */
export function buildPlatformWorkspaceGuidance(input: {
  platform: string;
  arch: string;
  defaultShell: string;
  shells: ReadonlyArray<string>;
  primaryPath: string;
  runtimeMode: string;
  filesystemScope?: string;
}): { envLine: string; pathGuidance: string } {
  const examplePaths =
    input.platform === "win32"
      ? "C:\\... or D:\\..."
      : input.platform === "darwin"
        ? "/Users/..."
        : "/home/... or /opt/...";
  const scope = input.filesystemScope ?? "follow-runtime-mode";
  const pathGuidance =
    scope === "workspace-only"
      ? `File access is limited to ${input.primaryPath} (check \`workspace_info\` for current scope).`
      : input.runtimeMode === "full-access"
        ? `Use relative paths in ${input.primaryPath} or ${input.platform} absolute paths (e.g. ${examplePaths}); check \`workspace_info\` for current scope.`
        : `Use relative paths in ${input.primaryPath}; paths outside require approval (check \`workspace_info\` for current scope).`;
  const envLine = `Environment: OS=${input.platform}/${input.arch}, defaultShell=${input.defaultShell}, shells=[${input.shells.join(", ")}], projectDir=${input.primaryPath}.`;
  return { envLine, pathGuidance };
}

interface WorkspacePromptOptions {
  clientCaps: ClientCapabilities;
  roots: readonly WorkspaceRootDescriptor[];
  runtimeMode: RuntimeMode;
  filesystemScope?: FilesystemScope;
  hostInstructions?: string;
  projectInstructions?: string;
}

/** Tool parameters live in MCP. Keep only environment, routing and coordination rules here. */
export function workspacePrompt(
  channel: "codex-proxy" | "codex-runner" | "agy-proxy",
  options: WorkspacePromptOptions,
): string {
  const { clientCaps, roots, runtimeMode, filesystemScope } = options;
  const primary = roots.find((root) => root.id === ".") ?? roots[0];
  const { envLine, pathGuidance } = buildPlatformWorkspaceGuidance({
    platform: clientCaps.platform,
    arch: clientCaps.arch,
    defaultShell: clientCaps.defaultShell,
    shells: clientCaps.shells,
    primaryPath: primary?.clientDisplayPath || primary?.displayName || ".",
    runtimeMode,
    ...(filesystemScope ? { filesystemScope } : {}),
  });
  const lines = [envLine];
  if (channel === "codex-runner") {
    const names = roots.map(
      (root) => `${root.id} (${root.displayName}${root.readOnly ? ", read-only" : ""})`,
    );
    lines.push(`Use relative paths (e.g. 'src/app.ts' or '.'). Roots: ${names.join(", ")}.`);
  } else {
    lines.push(pathGuidance);
  }
  lines.push(
    "Use the `workspace` tools for files, images, search, Git and shell. Parallelize independent reads. Serialize writes to the same file and pass expectedVersion when available.",
    clientCaps.supportsTaskQueryWait === true
      ? `Use read-only workspace_task_query with waitMs up to ${MAX_TASK_WAIT_MS} (${MAX_TASK_WAIT_MS / 1000}s) for background completion (status) or new output (output/tail). Skip shell sleep loops.`
      : "Use read-only workspace_task_query for immediate status or output. Read new logs with output from nextOffsetBytes. Skip shell sleep loops.",
  );
  if (channel === "codex-proxy") {
    lines.push(
      "Save sediment:// media with workspace_save_media using sedimentUri and destination path. Never pass signed download URLs.",
    );
  }
  const host = options.hostInstructions?.trim();
  if (host) lines.push(host);
  const project = projectInstructionBlock(
    options.projectInstructions ?? "",
    new Set(host ? [instructionBody(host)] : []),
  );
  if (project) lines.push(`Project instructions:\n${project}`);
  return lines.join("\n");
}
