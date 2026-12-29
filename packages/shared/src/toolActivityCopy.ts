import { mSource, msg } from "gt-i18n";
import type { M, Msg } from "gt-i18n";

import type { OrchestrationV2TurnItem, RuntimeItemStatus } from "@t3tools/contracts";
import {
  resolveT3McpToolDefinition,
  resolveWorkspaceToolId,
  type WorkspaceToolTitle,
} from "./t3McpToolPresentation.ts";
import { describeDynamicToolTitle, searchToolLabelParts } from "./toolActivity.ts";

const workspaceTitles = {
  workspace_info: msg("Workspace info"),
  workspace_list_dir: msg("Browse directory"),
  workspace_stat: msg("File properties"),
  workspace_mkdir: msg("Create directory"),
  workspace_move: msg("Move or rename"),
  workspace_delete: msg("Delete file"),
  workspace_read_file: msg("Read file"),
  workspace_write_file: msg("Write file"),
  workspace_edit_file: msg("Edit file"),
  workspace_view_image: msg("Preview image"),
  workspace_save_media: msg("Save media"),
  workspace_glob: msg("Find files"),
  workspace_grep: msg("Search content"),
  workspace_exec: msg({ context: "noun, a shell command the agent ran" })`Command`,
  workspace_task_query: msg("Task status"),
  workspace_task_control: msg("Task control"),
  workspace_op_status: msg("Operation status"),
  "task-list": msg("Task list"),
  "task-logs": msg("Task logs"),
  "task-stop": msg("Stop task"),
} satisfies Record<WorkspaceToolTitle, string | Msg>;

/** Without a lifecycle, return the short heading for the expanded tool. */
export function workspaceToolActivityLabel(
  toolName: string | null | undefined,
  input: unknown,
  status?: OrchestrationV2TurnItem["status"] | RuntimeItemStatus | "stopped",
  resolve: M = mSource,
): string | undefined {
  const id = resolveWorkspaceToolId(toolName);
  if (!id) return undefined;
  if (status === undefined && id !== "workspace_task_query" && id !== "workspace_task_control") {
    return resolve(workspaceTitles[id]);
  }
  const definition = resolveT3McpToolDefinition(id, input) ?? resolveT3McpToolDefinition(id);
  if (!definition) return undefined;
  if (status === undefined) return resolve(workspaceTitles[definition.workspaceTitle ?? id]);
  const [action, running, completed, detail] = definition.labels;
  switch (status) {
    case "completed":
      return resolve(msg`${{ completed }} ${{ detail }}`);
    case "failed":
      return resolve(msg`Failed to ${{ action: action.toLowerCase() }} ${{ detail }}`);
    case "declined":
      return resolve(msg`Declined to ${{ action: action.toLowerCase() }} ${{ detail }}`);
    case "stopped":
    case "cancelled":
    case "interrupted":
      return resolve(msg`Stopped ${{ running: running.toLowerCase() }} ${{ detail }}`);
    default:
      return resolve(msg`${{ running }} ${{ detail }}`);
  }
}

/** @public */
export function dynamicToolTitle(
  toolName: string | null | undefined,
  input: unknown,
  retainedTitle?: string | null,
  resolve: M = mSource,
): string | undefined {
  const id = resolveWorkspaceToolId(toolName);
  if (id) {
    const saved = retainedTitle?.trim();
    const canonical = saved?.toLowerCase().replace(/[\s-]+/gu, "_");
    const label = workspaceTitles[id];
    if (
      saved &&
      saved !== mSource(label) &&
      canonical !== id &&
      resolveWorkspaceToolId(saved) !== id
    )
      return undefined;
    return workspaceToolActivityLabel(id, input, undefined, resolve);
  }
  const title = describeDynamicToolTitle(toolName, input, retainedTitle);
  switch (title?.kind) {
    case undefined:
      return undefined;
    case "title":
      return title.title;
    case "computer-use":
      return resolve(msg("Computer use"));
    case "run-javascript":
      return resolve(msg("Run JavaScript"));
    case "skill":
      return resolve(msg`Skill: ${{ name: title.name }}`);
  }
}

/** @public */
export function formatSearchToolLabel(
  data: Record<string, unknown> | undefined,
  resolve: M = mSource,
): string | undefined {
  const { query, glob, target } = searchToolLabelParts(data);
  if (query && target) return resolve(msg`Searched ${{ query }} in ${{ target }}`);
  if (glob && target) return resolve(msg`Searched files ${{ glob }} in ${{ target }}`);
  if (glob) return resolve(msg`Searched files ${{ glob }}`);
  if (query) return resolve(msg`Searched ${{ query }}`);
  if (target) return resolve(msg`Searched in ${{ target }}`);
  return undefined;
}

/** @public */
export function formatReadToolLabel(path: string, extraCount = 0, resolve: M = mSource): string {
  const trimmed = path.trim();
  if (!trimmed) {
    return extraCount > 0
      ? resolve(msg`Read file +${{ count: extraCount }} more`)
      : resolve(msg("Read file"));
  }
  return extraCount > 0
    ? resolve(msg`Read ${{ path: trimmed }} +${{ count: extraCount }} more`)
    : resolve(msg`Read ${{ path: trimmed }}`);
}
