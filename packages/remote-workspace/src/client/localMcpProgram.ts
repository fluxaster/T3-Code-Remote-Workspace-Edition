import * as fs from "node:fs";
import * as path from "node:path";
import type { LocalStdioMcpTargetSpec } from "../protocol/types.ts";

export class McpStartupError extends Error {
  readonly code: string;
  readonly path: string;

  constructor(code: string, path: string, reason: string) {
    super(`${code}: ${reason} (${path})`);
    this.code = code;
    this.path = path;
  }
}

function executable(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch (error) {
    if (["EACCES", "ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return false;
    throw new McpStartupError("MCP_EXECUTABLE_UNAVAILABLE", candidate, "Cannot inspect executable");
  }
}

/** Resolve against the actual child working directory and PATH, before allocating an RPC. */
export function localMcpProgram(spec: LocalStdioMcpTargetSpec, fallbackCwd: string) {
  const cwd = path.resolve(fallbackCwd, spec.cwd?.trim() || ".");
  let directory: fs.Stats | undefined;
  try {
    directory = fs.statSync(cwd, { throwIfNoEntry: false });
  } catch {
    throw new McpStartupError("MCP_CWD_UNAVAILABLE", cwd, "Cannot inspect working directory");
  }
  if (!directory?.isDirectory()) {
    throw new McpStartupError(
      "MCP_CWD_NOT_FOUND",
      cwd,
      "Working directory is missing or not a directory",
    );
  }

  const command = spec.command.trim();
  const windows = process.platform === "win32";
  const env = { ...process.env, ...spec.env };
  const search = spec.env?.PATH ?? (windows ? spec.env?.Path : undefined) ?? process.env.PATH;
  const direct =
    path.isAbsolute(command) || command.includes("/") || (windows && command.includes("\\"));
  const directories = direct
    ? [cwd]
    : [
        ...(windows ? [cwd] : []),
        ...(search?.split(path.delimiter).map((part) => part.replace(/^"|"$/g, "")) ?? []),
      ];
  const suffixes = windows && !path.extname(command) ? [".exe", ".com", ".cmd", ".bat"] : [""];
  const resolved = directories
    .flatMap((dir) => suffixes.map((suffix) => path.resolve(cwd, dir, command + suffix)))
    .find(executable);
  if (!resolved || !command) {
    throw new McpStartupError(
      "MCP_EXECUTABLE_NOT_FOUND",
      direct ? path.resolve(cwd, command) : command,
      "Executable was not found or is not runnable",
    );
  }
  const args = spec.args?.map(String) ?? [];
  if (windows && /\.(cmd|bat)$/i.test(resolved)) {
    if (/[&|<>^%\r\n]/.test(resolved)) {
      throw new McpStartupError(
        "MCP_EXECUTABLE_UNAVAILABLE",
        resolved,
        "Invalid command shim path",
      );
    }
    return {
      command: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", resolved, ...args],
      cwd,
      env,
    };
  }
  return { command: resolved, args, cwd, env };
}
