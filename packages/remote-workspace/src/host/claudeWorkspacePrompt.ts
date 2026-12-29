import type { ClientCapabilities, WorkspaceRootDescriptor } from "../protocol/types.ts";
import { instructionBody, projectInstructionBlock, workspaceRootFacts } from "./workspacePrompt.ts";

export function buildRemoteWorkspacePrompt(opts: {
  clientCaps: ClientCapabilities;
  roots: readonly WorkspaceRootDescriptor[];
}): string {
  const primary = opts.roots.find((root) => root.id === ".") ?? opts.roots[0];
  const project = primary?.clientDisplayPath || primary?.displayName || ".";
  const { platform, arch, defaultShell } = opts.clientCaps;
  return [
    `OS=${platform}/${arch}  defaultShell=${defaultShell}  projectDir=${project}`,
    workspaceRootFacts(opts.roots),
  ]
    .filter(Boolean)
    .join("\n");
}

/** Prefer explicit CLI text when a complete project or host instruction block also occurs there. */
export function mergeClaudePrompt(
  environment: string,
  project: string | undefined,
  explicit: readonly string[],
  hostInstructions?: string,
): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const explicitParts: string[] = [];
  for (const value of explicit) {
    const key = instructionBody(value);
    if (key && !seen.has(key)) {
      explicitParts.push(value);
      seen.add(key);
    }
  }
  const hasCompleteBody = (body: string) =>
    explicitParts.some((part) =>
      ("\n" + instructionBody(part) + "\n").includes("\n" + body + "\n"),
    );

  if (environment) {
    const envKey = instructionBody(environment);
    if (!seen.has(envKey)) {
      parts.push(environment);
      if (envKey) seen.add(envKey);
    }
  }
  const host = hostInstructions?.trim();
  if (host) {
    const body = instructionBody(host);
    if (body && !seen.has(body) && !hasCompleteBody(body)) {
      parts.push(host);
      seen.add(body);
    }
  }
  const instructions = projectInstructionBlock(project ?? "", seen);
  if (instructions && project && !hasCompleteBody(instructionBody(project)))
    parts.push(instructions);
  parts.push(...explicitParts);
  return parts.join("\n\n");
}
