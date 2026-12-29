import { describe, expect, it } from "vite-plus/test";
import { mSource, type M } from "gt-i18n";

import { dynamicToolTitle, workspaceToolActivityLabel } from "./toolActivityCopy.ts";
import type { WorkspaceToolId } from "./t3McpToolPresentation.ts";

const titles = {
  workspace_info: "Workspace info",
  workspace_list_dir: "Browse directory",
  workspace_stat: "File properties",
  workspace_mkdir: "Create directory",
  workspace_move: "Move or rename",
  workspace_delete: "Delete file",
  workspace_read_file: "Read file",
  workspace_write_file: "Write file",
  workspace_edit_file: "Edit file",
  workspace_view_image: "Preview image",
  workspace_save_media: "Save media",
  workspace_glob: "Find files",
  workspace_grep: "Search content",
  workspace_exec: "Command",
  workspace_task_query: "Task status",
  workspace_task_control: "Task control",
  workspace_op_status: "Operation status",
} satisfies Record<WorkspaceToolId, string>;

const resolve: M = (entry, options) => {
  const value = mSource(entry, options);
  return `[${value}]` as typeof value;
};

describe("dynamicToolTitle", () => {
  it.each(Object.entries(titles))(
    "localizes %s without showing generated MCP identifiers",
    (id, title) => {
      const toolName = `mcp__t3-remote-workspace__${id}`;
      for (const saved of [
        undefined,
        id,
        id.replaceAll("_", " "),
        toolName,
        `workspace.${id}`,
        title,
      ]) {
        expect(dynamicToolTitle(toolName, {}, saved, resolve)).toBe(`[${title}]`);
      }
      expect(dynamicToolTitle(`t3_remote_workspace.${id}`, {})).toBe(title);
      expect(dynamicToolTitle(id, {})).toBe(title);
      expect(dynamicToolTitle(`mcp__third-party__${id}`, {})).toBeUndefined();
    },
  );

  it("leaves authored titles alone and preserves existing dynamic tools", () => {
    expect(dynamicToolTitle("workspace.workspace_exec", {}, "My script", resolve)).toBeUndefined();
    expect(
      dynamicToolTitle("mcp__workspace__workspace_view_image", {}, "App preview"),
    ).toBeUndefined();
    expect(dynamicToolTitle("Skill", { skill: "review" })).toBe("Skill: review");
    expect(dynamicToolTitle("node_repl.js", { title: "My code" })).toBe("My code");
    expect(dynamicToolTitle("workspace_unknown", {})).toBeUndefined();
  });

  it("distinguishes task operations and keeps lifecycle labels independent from the tool input", () => {
    const name = "mcp__t3_remote_workspace__workspace_task_control";
    expect(dynamicToolTitle(name, { action: "status" })).toBe("Task status");
    expect(dynamicToolTitle(name, { action: "list" })).toBe("Task list");
    expect(dynamicToolTitle(name, { action: "kill" })).toBe("Stop task");
    for (const action of ["output", "tail"]) {
      const input = { action, taskId: "job-2", status: "failed" };
      expect(dynamicToolTitle(name, input)).toBe("Task logs");
      expect(workspaceToolActivityLabel(name, input, "running", resolve)).toBe(
        "[Viewing logs for task job-2]",
      );
      expect(workspaceToolActivityLabel(name, input, "interrupted")).toBe(
        "Stopped viewing logs for task job-2",
      );
      expect(workspaceToolActivityLabel(name, input, "declined")).toBe(
        "Declined to view logs for task job-2",
      );
    }
    expect(
      workspaceToolActivityLabel("mcp__other__workspace_exec", {}, "completed"),
    ).toBeUndefined();
    expect(workspaceToolActivityLabel("workspace_exec", {}, "failed")).toBe(
      "Failed to run command",
    );
  });
});
