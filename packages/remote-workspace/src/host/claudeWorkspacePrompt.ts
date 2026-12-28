import type { ClientCapabilities, WorkspaceRootDescriptor } from "../protocol/types.ts";

export function buildRemoteWorkspacePrompt(opts: {
  clientCaps: ClientCapabilities;
  roots: readonly WorkspaceRootDescriptor[];
}): string {
  const primary = opts.roots.find((root) => root.id === ".") ?? opts.roots[0];
  const project = primary?.clientDisplayPath || primary?.displayName || ".";
  const { platform, arch, defaultShell } = opts.clientCaps;
  return `OS=${platform}/${arch}  defaultShell=${defaultShell}  projectDir=${project}`;
}

function instructionBody(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .trim()
    .replace(/^#\s+(?:CLAUDE|AGENTS)\.md\n/i, "")
    .trim();
}

/** Prefer explicit CLI text when a complete project instruction block also occurs there. */
export function mergeClaudePrompt(
  environment: string,
  project: string | undefined,
  explicit: readonly string[],
): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const value of explicit) {
    const key = instructionBody(value);
    if (key && !seen.has(key)) {
      parts.push(value);
      seen.add(key);
    }
  }
  const instructions = project?.trim().slice(0, 12_000);
  if (instructions) {
    const body = instructionBody(instructions);
    const present = parts.some((part) =>
      ("\n" + instructionBody(part) + "\n").includes("\n" + body + "\n"),
    );
    if (body && !present) parts.unshift(instructions);
  }
  if (environment && !seen.has(instructionBody(environment))) parts.unshift(environment);
  return parts.join("\n\n");
}
