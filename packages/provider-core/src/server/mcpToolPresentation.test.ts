import { describe, expect, it } from "@effect/vitest";
import { workspaceToolActivityLabel } from "@t3tools/shared/toolActivityCopy";
import {
  resolveT3McpSummaryAction,
  resolveT3McpToolDefinition,
  type WorkspaceToolId,
} from "@t3tools/shared/t3McpToolPresentation";
import { mcpToolPresentation } from "./mcpToolPresentation.ts";

const calls = {
  workspace_info: [{}, "View", "Viewing", "Viewed", "workspace info"],
  workspace_list_dir: [{ path: "src" }, "Browse", "Browsing", "Browsed", "src"],
  workspace_stat: [{ path: "a.ts" }, "Inspect", "Inspecting", "Inspected", "properties of a.ts"],
  workspace_mkdir: [{ path: "out" }, "Create", "Creating", "Created", "directory out"],
  workspace_move: [{ from: "old", to: "new" }, "Move", "Moving", "Moved", "old → new"],
  workspace_delete: [{ path: "temp" }, "Delete", "Deleting", "Deleted", "temp"],
  workspace_read_file: [{ path: "a.ts" }, "Read", "Reading", "Read", "a.ts"],
  workspace_write_file: [{ path: "b.ts", content: "body" }, "Write", "Writing", "Wrote", "b.ts"],
  workspace_edit_file: [
    { path: "b.ts", oldText: "a", newText: "b" },
    "Edit",
    "Editing",
    "Edited",
    "b.ts",
  ],
  workspace_view_image: [{ path: "a.png" }, "Preview", "Previewing", "Previewed", "a.png"],
  workspace_save_media: [
    { path: "song.wav", sedimentUri: "sediment://id" },
    "Save",
    "Saving",
    "Saved",
    "media to song.wav",
  ],
  workspace_glob: [
    { pattern: "*.ts", path: "src" },
    "Find",
    "Finding",
    "Found",
    "files matching *.ts in src",
  ],
  workspace_grep: [
    { pattern: "needle", path: "src" },
    "Search",
    "Searching",
    "Searched",
    "for needle in src",
  ],
  workspace_exec: [{ command: "pnpm test" }, "Run", "Running", "Ran", "pnpm test"],
  workspace_task_query: [
    { action: "status", taskId: "job" },
    "Check",
    "Checking",
    "Checked",
    "status of task job",
  ],
  workspace_task_control: [
    { action: "kill", taskId: "job" },
    "Stop",
    "Stopping",
    "Stopped",
    "task job",
  ],
  workspace_op_status: [{ opId: "op" }, "Check", "Checking", "Checked", "status of operation op"],
} satisfies Record<WorkspaceToolId, [unknown, string, string, string, string]>;

describe("mcpToolPresentation", () => {
  it.each(Object.entries(calls))(
    "keeps %s native from provider to all four timeline states",
    (id, call) => {
      const [input, action, running, completed, detail] = call;
      for (const serverName of ["workspace", "t3-remote-workspace", "t3_remote_workspace"]) {
        const toolName = `mcp__${serverName}__${id}`;
        expect(mcpToolPresentation({ serverName, toolName: id, title: "Generated name" })).toEqual(
          {},
        );
        expect(
          mcpToolPresentation({
            toolName,
            serverDisplayName: "Remote workspace",
            iconUrl: "https://example.test/icon",
          }),
        ).toEqual({});
        expect(mcpToolPresentation({ toolName }).toolSource).toBeUndefined();
        const definition = resolveT3McpToolDefinition(toolName, input);
        expect(definition?.workspaceAction).toBeDefined();
        expect(definition?.icon).toBe("t3-code");
        expect(definition?.displayName).not.toMatch(/workspace_|integration/i);
        if (definition?.summaryTarget) {
          expect(definition.displayName).toContain(definition.summaryTarget);
        }
        for (const [toolLifecycleStatus, verb] of [
          ["inProgress", running],
          ["running", running],
          ["completed", completed],
          ["failed", `Failed to ${action.toLowerCase()}`],
          ["stopped", `Stopped ${running.toLowerCase()}`],
          ["cancelled", `Stopped ${running.toLowerCase()}`],
        ] as const) {
          expect(workspaceToolActivityLabel(toolName, input, toolLifecycleStatus)).toBe(
            `${verb} ${detail}`,
          );
        }
      }
    },
  );

  it("separates workspace groups from a namesake plugin in a mixed stream", () => {
    const names = [
      "mcp__workspace__workspace_read_file",
      "mcp__weather__workspace_read_file",
      "mcp__t3-remote-workspace__workspace_exec",
      "t3_remote_workspace.workspace_read_file",
      "workspace.workspace_edit_file",
    ];
    const groups = Object.groupBy(
      names,
      (toolName) =>
        mcpToolPresentation({ toolName }).toolSource?.key ??
        resolveT3McpToolDefinition(toolName)?.workspaceAction ??
        "unknown",
    );
    expect(groups).toEqual({
      read: [names[0], names[3]],
      "mcp:weather": [names[1]],
      command: [names[2]],
      edit: [names[4]],
    });
    for (const name of names) expect(resolveT3McpSummaryAction(name, {})).toBeNull();
  });

  it("drops stale integration metadata for registered workspace tools", () => {
    const source = {
      key: "mcp:t3-remote-workspace",
      name: "t3-remote-workspace",
      kind: "integration",
      logoUrl: "https://example.test/icon",
    };
    for (const id of Object.keys(calls)) {
      const toolName = `mcp__t3-remote-workspace__${id}`;
      expect(mcpToolPresentation({ toolName, source, serverDisplayName: source.name })).toEqual({});
    }
  });

  it("honors scoped identities, with explicit third-party servers taking precedence over display names", () => {
    for (const input of [
      { toolName: "workspace_read_file", serverDisplayName: "t3-remote-workspace" },
      { toolName: "t3_remote_workspace.workspace_read_file", serverDisplayName: "Remote tools" },
      { toolName: "mcp__claude_ai_workspace__workspace_read_file" },
      { toolName: "workspace_read_file", serverName: "WORKSPACE" },
      { toolName: "mcp__t3-code__t3_thread_start" },
    ])
      expect(mcpToolPresentation(input)).toEqual({});
    expect(
      mcpToolPresentation({
        toolName: "workspace_read_file",
        serverName: "third",
        serverDisplayName: "workspace",
      }).toolSource,
    ).toEqual({ key: "mcp:third", name: "workspace", kind: "integration" });
    expect(
      mcpToolPresentation({
        toolName: "mcp__third__workspace_read_file",
        serverDisplayName: "t3-remote-workspace",
      }).toolSource?.key,
    ).toBe("mcp:third");
    expect(mcpToolPresentation({ toolName: "t3_thread_read", title: "Custom" })).toEqual({
      title: "Custom",
    });
  });

  it("preserves unrelated integrations, their icons and unknown tools from similarly named servers", () => {
    for (const [serverName, toolName] of [
      ["external", "workspace_exec"],
      ["workspace", "other_tool"],
      ["t3-remote-workspace-extra", "workspace_grep"],
    ] as const) {
      const icon = { _tag: "themed-logo", logoUrl: "https://example.test/icon" };
      expect(
        mcpToolPresentation({
          serverName,
          toolName,
          serverDisplayName: "Third party",
          title: "Existing title",
          iconUrl: icon.logoUrl,
        }),
      ).toEqual({
        title: "Existing title",
        toolIcon: icon,
        toolSource: { key: `mcp:${serverName}`, name: "Third party", kind: "integration", icon },
      });
    }
  });

  it.each(["javascript:alert(1)"])("ignores an invalid logo %s", (iconUrl) => {
    expect(
      mcpToolPresentation({
        serverName: "weather",
        toolName: "get_weather",
        iconUrl,
        title: "x".repeat(161),
      }),
    ).toEqual({
      title: "get weather",
      toolSource: { key: "mcp:weather", name: "weather", kind: "integration" },
    });
  });
});
