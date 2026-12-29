import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  isT3McpServerName,
  resolveT3McpSummaryAction,
  resolveT3McpToolDefinition,
  resolveT3McpToolId,
  resolveT3McpToolPresentation,
  type WorkspaceToolId,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("remote workspace tool identities", () => {
  it.each(["t3-remote-workspace", "t3_remote_workspace", "workspace"])(
    "accepts registered workspace actions under %s only",
    (server) => {
      const tools = [...T3_MCP_TOOL_NAMES].filter((tool) => tool.startsWith("workspace_"));
      expect(tools).toHaveLength(17);
      expect(isT3McpServerName(server.toUpperCase())).toBe(true);
      for (const tool of tools) {
        for (const name of [
          `mcp__${server}__${tool}`,
          `${server}.${tool}`,
          `${server}/${tool}`,
          `${server.toUpperCase()} · ${tool} completed`,
          `mcp__claude_ai_${server}__${tool}`,
        ]) {
          expect(resolveT3McpToolId(name), name).toBe(tool);
          expect(resolveT3McpToolPresentation(name), name).toEqual(
            resolveT3McpToolPresentation(tool),
          );
        }
      }
      for (const tool of ["send_to_user", "task_cancel", "workspace_unregistered", "constructor"]) {
        expect(resolveT3McpToolId(`mcp__${server}__${tool}`)).toBeNull();
        expect(resolveT3McpToolDefinition(`${server}.${tool}`)).toBeNull();
      }
    },
  );

  it.each([
    "mcp__different__workspace_exec",
    "mcp__workspace-tools__workspace_read_file",
    "mcp__foo__mcp__workspace__workspace_exec",
    "t3-remote-workspace-other.workspace_move",
    "my_workspace.workspace_edit_file",
    "workspace_unknown",
  ])("keeps %s out of the native workspace registry", (toolName) => {
    expect(resolveT3McpToolDefinition(toolName)).toBeNull();
    expect(resolveT3McpSummaryAction(toolName, {})).toBeNull();
  });

  it("keeps workspace actions distinct in a mixed stream, including a third-party namesake", () => {
    const stream = [
      ["mcp__workspace__workspace_exec", { command: "pnpm test" }],
      ["workspace.workspace_read_file", { args: { path: "src/a.ts" } }],
      ["mcp__third-party__workspace_read_file", { path: "src/b.ts" }],
      ["t3_remote_workspace.workspace_edit_file", { path: "src/a.ts", newText: "do not show" }],
      ["mcp__t3-remote-workspace__workspace_grep", { pattern: "needle", path: "src" }],
      ["workspace_exec", { argv: ["node", "two words.js"] }],
      ["mcp__t3-code__t3_thread_read", {}],
    ] as const;
    const resolved = stream.map(([name, input]) => resolveT3McpToolDefinition(name, input));
    expect(resolved.map((tool) => tool?.workspaceAction)).toEqual([
      "command",
      "read",
      undefined,
      "edit",
      "code-search",
      "command",
      undefined,
    ]);
    expect(resolved.map((tool) => tool?.summaryTarget)).toEqual([
      "pnpm test",
      "src/a.ts",
      undefined,
      "src/a.ts",
      "needle",
      'node "two words.js"',
      undefined,
    ]);
    expect(resolved[2]).toBeNull();
    expect(resolved[6]?.summaryAction).toBe("thread-read");
  });

  it("partitions all 17 registered tools by native activity and preserves both ends of moves", () => {
    const workspace = [...T3_MCP_TOOL_NAMES].filter((name) => name.startsWith("workspace_"));
    const groups = Object.groupBy(
      workspace,
      (id) => resolveT3McpToolDefinition(id)?.workspaceAction ?? "unknown",
    );
    expect(groups).toEqual({
      read: [
        "workspace_info",
        "workspace_list_dir",
        "workspace_stat",
        "workspace_read_file",
        "workspace_view_image",
      ],
      edit: [
        "workspace_mkdir",
        "workspace_move",
        "workspace_delete",
        "workspace_write_file",
        "workspace_edit_file",
        "workspace_save_media",
      ],
      "file-search": ["workspace_glob"],
      "code-search": ["workspace_grep"],
      command: ["workspace_exec"],
      "task-status": ["workspace_task_query"],
      "task-control": ["workspace_task_control"],
      "op-status": ["workspace_op_status"],
    });
    const move = resolveT3McpToolDefinition("workspace.workspace_move", {
      rawInput: { from: "src/old.ts", to: "lib/new.ts" },
    });
    expect(move?.summaryTarget).toBe("src/old.ts → lib/new.ts");
    expect(move?.displayName).toBe("Move src/old.ts → lib/new.ts");
    expect(resolveT3McpToolDefinition("workspace_list_dir", {})?.summaryTarget).toBe(".");
    expect(
      resolveT3McpToolDefinition("workspace_task_control", { action: "status", taskId: "a" })
        ?.labels,
    ).toEqual(["Check", "Checking", "Checked", "status of task a"]);
  });

  it("describes task controls by action and keeps unrelated payloads out of summaries", () => {
    const query: WorkspaceToolId = "workspace_task_query";
    const control: WorkspaceToolId = "workspace_task_control";
    for (const id of [query, control]) {
      expect(resolveT3McpToolDefinition(id, { action: "list" })?.labels).toEqual([
        "List",
        "Listing",
        "Listed",
        "background tasks",
      ]);
      for (const action of ["tail", "output"]) {
        expect(resolveT3McpToolDefinition(id, { action, taskId: "job-42" })?.labels).toEqual([
          "View",
          "Viewing",
          "Viewed",
          "logs for task job-42",
        ]);
      }
    }
    expect(resolveT3McpSummaryAction(control, { action: "kill" })).toBe("task-cancel");
    expect(resolveT3McpSummaryAction(query, { action: "status" })).toBe("task-status");
    const write = resolveT3McpToolDefinition("workspace_write_file", {
      arguments: { path: "src/a.ts", content: "private body" },
    });
    expect(write?.summaryTarget).toBe("src/a.ts");
    expect(JSON.stringify(write)).not.toContain("private body");
    const command = resolveT3McpToolDefinition("workspace_exec", {
      command: "pnpm\ntest " + "x".repeat(20_000),
      cwd: "private cwd",
    });
    expect(command?.summaryTarget).toMatch(/^pnpm test x+\.\.\.$/);
    expect(command?.summaryTarget?.length).toBeLessThan(150);
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
