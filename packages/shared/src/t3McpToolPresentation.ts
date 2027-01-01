import { truncate } from "./String.ts";

export type T3McpToolLogo = "t3-code";

export interface T3McpToolPresentation {
  readonly displayName: string;
  readonly logo: T3McpToolLogo;
}

export type T3McpToolSummaryAction =
  | "capabilities"
  | "delegate"
  | "task-status"
  | "task-cancel"
  | "schedule-run"
  | "schedule-create"
  | "schedule-list"
  | "schedule-update"
  | "schedule-delete"
  | "thread-create"
  | "thread-list"
  | "thread-read"
  | "thread-send"
  | "thread-wait"
  | "thread-recover"
  | "thread-interrupt"
  | "workflow-stop"
  | "background-wait"
  | "thread-configuration"
  | "thread-configure"
  | "thread-fork"
  | "thread-merge"
  | "thread-search"
  | "thread-transfers"
  | "thread-organize"
  | "thread-update"
  | "queue-list"
  | "queue-read"
  | "queue-edit"
  | "queue-cancel"
  | "queue-reorder"
  | "queue-steer"
  | "question-list"
  | "question-read"
  | "question-respond"
  | "secret-request"
  | "worktree-handoff"
  | "worktree-list"
  | "worktree-status"
  | "project-list"
  | "project-read"
  | "project-create"
  | "project-update"
  | "project-delete"
  | "project-clone"
  | "environment-read"
  | "environment-links"
  | "environment-link"
  | "environment-unlink"
  | "environment-update"
  | "theme-read"
  | "theme-set"
  | "widget-set"
  | "widget-list"
  | "widget-delete"
  | "mcp-server-list"
  | "mcp-server-update"
  | "mcp-server-remove"
  | "attachment-prepare"
  | "attachment-discard"
  | "attachment-send"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "write-pr-guides"
  | "read-pr-guide"
  | "list-issues"
  | "read-issue"
  | "create-issue"
  | "comment-issue"
  | "set-issue-state"
  | "link-issue"
  | "unlink-issue"
  | "list-thread-issues"
  | "read-pr"
  | "list-repo-prs"
  | "search-repo-prs"
  | "create-pr"
  | "update-pr"
  | "respond-pr"
  | "merge-pr"
  | "review-pr"
  | "ci-logs"
  | "ci-rerun"
  | "browser"
  | "device"
  | "html-preview"
  | "html-render"
  | "send-to-user"
  | "feedback"
  | "tool-search";

export interface T3McpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "t3-code" | "browser" | "device" | "pull-request";
  readonly summaryAction: T3McpToolSummaryAction;
  readonly workspaceAction?: WorkspaceToolAction;
  readonly workspaceTitle?: WorkspaceToolTitle;
  readonly summaryTarget?: string;
}

function tool(
  labels: T3McpToolDefinition["labels"],
  summaryAction: T3McpToolSummaryAction,
  icon: T3McpToolDefinition["icon"] = "t3-code",
  displayName = `${labels[0]} ${labels[3]}`,
): T3McpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

// Codex registers "t3-code-direct" for T3 tools kept out of Code Mode.
const T3_MCP_SERVER_ALIASES = new Set([
  "t3-code",
  "t3_code",
  "t3code",
  "t3-code-direct",
  "t3_code_direct",
  "t3-code_direct",
  "t3_code-direct",
]);

const WORKSPACE_SERVERS = new Set(["t3-remote-workspace", "t3_remote_workspace", "workspace"]);

export function isWorkspaceMcpServerName(server: string): boolean {
  return WORKSPACE_SERVERS.has(server.trim().toLowerCase());
}

// Older consumers require a T3 domain on every definition. Native workspace actions
// are grouped separately so these domains never become file or command counts.
const WORKSPACE_DOMAINS = {
  read: "project-read",
  edit: "project-update",
  "file-search": "project-read",
  "code-search": "project-read",
  command: "device",
  "task-status": "task-status",
  "task-control": "task-status",
  "op-status": "task-status",
} satisfies Record<string, T3McpToolSummaryAction>;

export type WorkspaceToolAction = keyof typeof WORKSPACE_DOMAINS;

function workspaceTool(
  workspaceAction: WorkspaceToolAction,
  title: string,
  labels: T3McpToolDefinition["labels"],
): T3McpToolDefinition {
  return { ...tool(labels, WORKSPACE_DOMAINS[workspaceAction], "t3-code", title), workspaceAction };
}

const WORKSPACE_TOOLS = {
  workspace_info: workspaceTool("read", "Workspace info", [
    "View",
    "Viewing",
    "Viewed",
    "workspace info",
  ]),
  workspace_list_dir: workspaceTool("read", "Browse directory", [
    "Browse",
    "Browsing",
    "Browsed",
    "directory",
  ]),
  workspace_stat: workspaceTool("read", "File properties", [
    "Inspect",
    "Inspecting",
    "Inspected",
    "file properties",
  ]),
  workspace_mkdir: workspaceTool("edit", "Create directory", [
    "Create",
    "Creating",
    "Created",
    "directory",
  ]),
  workspace_move: workspaceTool("edit", "Move or rename", ["Move", "Moving", "Moved", "file"]),
  workspace_delete: workspaceTool("edit", "Delete file", ["Delete", "Deleting", "Deleted", "file"]),
  workspace_read_file: workspaceTool("read", "Read file", ["Read", "Reading", "Read", "file"]),
  workspace_write_file: workspaceTool("edit", "Write file", ["Write", "Writing", "Wrote", "file"]),
  workspace_edit_file: workspaceTool("edit", "Edit file", ["Edit", "Editing", "Edited", "file"]),
  workspace_view_image: workspaceTool("read", "Preview image", [
    "Preview",
    "Previewing",
    "Previewed",
    "image",
  ]),
  workspace_save_media: workspaceTool("edit", "Save media", ["Save", "Saving", "Saved", "media"]),
  workspace_glob: workspaceTool("file-search", "Find files", ["Find", "Finding", "Found", "files"]),
  workspace_grep: workspaceTool("code-search", "Search content", [
    "Search",
    "Searching",
    "Searched",
    "file contents",
  ]),
  workspace_exec: workspaceTool("command", "Command", ["Run", "Running", "Ran", "command"]),
  workspace_task_query: workspaceTool("task-status", "Task status", [
    "Check",
    "Checking",
    "Checked",
    "task status",
  ]),
  workspace_task_control: workspaceTool("task-control", "Task control", [
    "Manage",
    "Managing",
    "Managed",
    "task",
  ]),
  workspace_op_status: workspaceTool("op-status", "Operation status", [
    "Check",
    "Checking",
    "Checked",
    "operation status",
  ]),
};

export type WorkspaceToolId = keyof typeof WORKSPACE_TOOLS;
export type WorkspaceToolTitle = WorkspaceToolId | "task-list" | "task-logs" | "task-stop";

function isWorkspaceToolId(name: string): name is WorkspaceToolId {
  return Object.hasOwn(WORKSPACE_TOOLS, name);
}

export function resolveWorkspaceToolId(
  toolName: string | null | undefined,
): WorkspaceToolId | null {
  const name = resolveT3McpToolId(toolName);
  return name && isWorkspaceToolId(name) ? name : null;
}

// `server: null` removes the server, so that call reads as a removal.
const MCP_SERVER_REMOVE = tool(
  ["Remove", "Removing", "Removed", "an MCP server"],
  "mcp-server-remove",
);

const PULL_REQUEST_SEARCH = tool(
  ["Search", "Searching", "Searched", "pull requests"],
  "search-repo-prs",
  "pull-request",
);

const T3_MCP_TOOL_DEFINITIONS = {
  ...WORKSPACE_TOOLS,
  link_pull_request: tool(
    ["Link", "Linking", "Linked", "a pull request"],
    "link-pr",
    "pull-request",
  ),
  link_pull_requests: tool(
    ["Link", "Linking", "Linked", "pull requests"],
    "link-pr",
    "pull-request",
  ),
  unlink_pull_request: tool(
    ["Unlink", "Unlinking", "Unlinked", "a pull request"],
    "unlink-pr",
    "pull-request",
  ),
  unlink_pull_requests: tool(
    ["Unlink", "Unlinking", "Unlinked", "pull requests by state"],
    "unlink-pr",
    "pull-request",
  ),
  list_thread_pull_requests: tool(
    ["Check", "Checking", "Checked", "linked pull requests"],
    "list-prs",
    "pull-request",
  ),
  watch_pull_request: tool(
    ["Watch", "Watching", "Watching", "a pull request"],
    "watch-pr",
    "pull-request",
  ),
  unwatch_pull_request: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a pull request"],
    "unwatch-pr",
    "pull-request",
  ),
  write_pull_request_guides: tool(
    ["Write", "Writing", "Started writing", "review guides"],
    "write-pr-guides",
    "pull-request",
  ),
  read_pull_request_guide: tool(
    ["Read", "Reading", "Read", "a review guide"],
    "read-pr-guide",
    "pull-request",
  ),
  list_issues: tool(["List", "Listing", "Listed", "issues"], "list-issues"),
  read_issue: tool(["Read", "Reading", "Read", "an issue"], "read-issue"),
  create_issue: tool(["File", "Filing", "Filed", "an issue"], "create-issue"),
  comment_on_issue: tool(
    ["Comment on", "Commenting on", "Commented on", "an issue"],
    "comment-issue",
  ),
  set_issue_state: tool(["Change", "Changing", "Changed", "an issue's state"], "set-issue-state"),
  link_issue: tool(["Link", "Linking", "Linked", "an issue"], "link-issue"),
  unlink_issue: tool(["Unlink", "Unlinking", "Unlinked", "an issue"], "unlink-issue"),
  list_thread_issues: tool(["Check", "Checking", "Checked", "linked issues"], "list-thread-issues"),
  pull_request_read: tool(["Read", "Reading", "Read", "a pull request"], "read-pr", "pull-request"),
  pull_request_list: tool(
    ["List", "Listing", "Listed", "pull requests"],
    "list-repo-prs",
    "pull-request",
  ),
  pull_request_create: tool(
    ["Open", "Opening", "Opened", "a pull request"],
    "create-pr",
    "pull-request",
  ),
  pull_request_update: tool(
    ["Update", "Updating", "Updated", "a pull request"],
    "update-pr",
    "pull-request",
  ),
  pull_request_respond: tool(
    ["Respond", "Responding", "Responded", "on a pull request"],
    "respond-pr",
    "pull-request",
  ),
  pull_request_review: tool(
    ["Review", "Reviewing", "Reviewed", "a pull request"],
    "review-pr",
    "pull-request",
  ),
  ci_logs: tool(["Read", "Reading", "Read", "CI logs"], "ci-logs", "pull-request"),
  ci_rerun: tool(["Re-run", "Re-running", "Re-ran", "CI"], "ci-rerun", "pull-request"),
  pull_request_merge: tool(
    ["Merge", "Merging", "Merged", "a pull request"],
    "merge-pr",
    "pull-request",
  ),
  orchestrator_capabilities: tool(
    ["Get", "Getting", "Got", "orchestration capabilities"],
    "capabilities",
  ),
  delegate_task: tool(["Delegate", "Delegating", "Delegated", "a child task"], "delegate"),
  task_status: tool(["Get", "Getting", "Got", "delegated task status"], "task-status"),
  task_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "task-cancel",
  ),
  schedule_task: tool(["Schedule", "Scheduling", "Scheduled", "a task"], "schedule-create"),
  list_scheduled_tasks: tool(["List", "Listing", "Listed", "scheduled tasks"], "schedule-list"),
  update_scheduled_task: tool(
    ["Update", "Updating", "Updated", "a scheduled task"],
    "schedule-update",
  ),
  delete_scheduled_task: tool(
    ["Delete", "Deleting", "Requested deletion of", "a scheduled task"],
    "schedule-delete",
  ),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  create_threads: tool(["Create", "Creating", "Created", "T3 threads"], "thread-create"),
  t3_thread_start: tool(["Start", "Starting", "Started", "a T3 thread"], "thread-create"),
  t3_thread_list: tool(["List", "Listing", "Listed", "T3 threads"], "thread-list"),
  t3_thread_read: tool(["Read", "Reading", "Read", "a T3 thread"], "thread-read"),
  t3_thread_send: tool(["Send", "Sending", "Sent", "to a T3 thread"], "thread-send"),
  t3_thread_wait: tool(["Wait", "Waiting", "Waited", "for a T3 thread"], "thread-wait"),
  t3_workflow_stop: tool(
    ["Stop", "Stopping", "Requested a stop for", "a workflow"],
    "workflow-stop",
  ),
  t3_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  t3_thread_recover: tool(
    ["Recover", "Recovering", "Requested recovery for", "a T3 thread"],
    "thread-recover",
  ),
  t3_thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a T3 thread"],
    "thread-interrupt",
  ),
  t3_thread_force_stop: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a T3 thread"],
    "thread-interrupt",
  ),
  t3_worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  t3_worktree_status: tool(["Get", "Getting", "Got", "thread worktree status"], "worktree-status"),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(
    ["Open", "Opening", "Opened", "a page in the preview browser"],
    "browser",
    "browser",
  ),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_resize: tool(
    ["Resize", "Resizing", "Resized", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  preview_set_appearance: tool(
    ["Set", "Setting", "Set", "preview browser appearance"],
    "browser",
    "browser",
  ),
  preview_recording_start: tool(
    ["Start", "Starting", "Started", "recording the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording_stop: tool(
    ["Stop", "Stopping", "Stopped", "recording the preview browser"],
    "browser",
    "browser",
  ),
  device_list: tool(["List", "Listing", "Listed", "simulators and emulators"], "device", "device"),
  device_open: tool(
    ["Open", "Opening", "Opened", "a device in the Device panel"],
    "device",
    "device",
  ),
  device_screenshot: tool(
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the device"],
    "device",
    "device",
  ),
  device_close: tool(["Close", "Closing", "Closed", "a device"], "device", "device"),
  run_scheduled_task_now: tool(
    ["Run", "Running", "Requested a run of", "a scheduled task"],
    "schedule-run",
  ),
  t3_queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  t3_pending_request: tool(
    ["Handle", "Handling", "Handled", "pending questions"],
    "question-respond",
  ),
  t3_workflow: tool(["Use", "Using", "Used", "workflow runs"], "thread-send"),
  t3_submit_output: tool(["Submit", "Submitting", "Submitted", "the result"], "thread-send"),
  t3_notify_parent: tool(
    ["Notify", "Notifying", "Notified", "the parent session on completion"],
    "thread-send",
  ),
  t3_queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  t3_queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  t3_queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  t3_queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  t3_queue_reorder: tool(["Reorder", "Reordering", "Reordered", "a queued run"], "queue-reorder"),
  t3_queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  t3_pending_request_list: tool(
    ["List", "Listing", "Listed", "pending questions"],
    "question-list",
  ),
  t3_pending_request_read: tool(["Read", "Reading", "Read", "pending questions"], "question-read"),
  t3_pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  t3_thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  t3_thread_configure: tool(["Use", "Using", "Used", "thread model settings"], "thread-configure"),
  t3_thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  t3_thread_fork: tool(["Fork", "Forking", "Requested a fork of", "this thread"], "thread-fork"),
  t3_thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  t3_thread_search: tool(["Search", "Searching", "Searched", "thread content"], "thread-search"),
  t3_thread_transfers: tool(["Read", "Reading", "Read", "thread transfers"], "thread-transfers"),
  t3_thread_organize: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  t3_thread_group: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  t3_thread_update: tool(["Update", "Updating", "Updated", "T3 thread metadata"], "thread-update"),
  t3_worktree_list: tool(["List", "Listing", "Listed", "workspace branches"], "worktree-list"),
  t3_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  t3_preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  t3_environment_read: tool(
    ["Read", "Reading", "Read", "environment preferences"],
    "environment-read",
  ),
  t3_thread_handoff: tool(
    ["Ask", "Asking", "Asked", "to move this thread to another environment"],
    "thread-update",
  ),
  t3_environment_links: tool(
    ["List", "Listing", "Listed", "linked environments"],
    "environment-links",
  ),
  t3_environment_link: tool(
    ["Ask to link", "Asking to link", "Asked to link", "an environment"],
    "environment-link",
  ),
  t3_environment_unlink: tool(
    ["Forget", "Forgetting", "Forgot", "a linked environment"],
    "environment-unlink",
  ),
  t3_environment_preferences_update: tool(
    ["Update", "Updating", "Updated", "environment preferences"],
    "environment-update",
  ),
  t3_theme_read: tool(["Read", "Reading", "Read", "themes"], "theme-read"),
  t3_theme_set: tool(["Set", "Setting", "Set", "the theme"], "theme-set"),
  t3_widget_set: tool(["Set", "Setting", "Set", "a Home Screen widget"], "widget-set"),
  t3_widget_list: tool(["List", "Listing", "Listed", "Home Screen widgets"], "widget-list"),
  t3_widget_delete: tool(
    ["Delete", "Deleting", "Deleted", "a Home Screen widget"],
    "widget-delete",
  ),
  t3_mcp_servers_read: tool(["List", "Listing", "Listed", "MCP servers"], "mcp-server-list"),
  t3_mcp_server_update: tool(
    ["Set up", "Setting up", "Set up", "an MCP server"],
    "mcp-server-update",
  ),
  t3_thread_launch: tool(["Launch", "Launching", "Launched", "a project thread"], "thread-create"),
  t3_thread_import: tool(
    ["Import", "Importing", "Imported", "a thread from another environment"],
    "thread-create",
  ),
  t3_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  t3_project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  t3_project_create: tool(["Register", "Registering", "Registered", "a project"], "project-create"),
  t3_project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  t3_project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  t3_project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  t3_attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  t3_attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  t3_thread_send_attachments: tool(["Send", "Sending", "Sent", "attachments"], "attachment-send"),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  t3_feedback: tool(["Write", "Writing", "Wrote", "T3 feedback"], "feedback"),
  tool_search: tool(["Search", "Searching", "Searched", "T3 tools"], "tool-search"),
} satisfies Record<string, T3McpToolDefinition>;

/** Every T3 MCP tool with row and summary copy; the server type-checks its toolkits against it. */
export type T3McpToolId = keyof typeof T3_MCP_TOOL_DEFINITIONS;

const T3_MCP_TOOLS: Readonly<Record<string, T3McpToolDefinition>> = T3_MCP_TOOL_DEFINITIONS;

export const T3_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(T3_MCP_TOOLS));

function normalizeT3McpToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveT3McpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseT3McpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseT3McpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseT3McpToolName(value: string): string | null {
  const label = normalizeT3McpToolLabel(value);
  const mcp = /^mcp__(.+?)__(.+)$/i.exec(label);
  const qualified = mcp ?? /^([\w-]+)(?:[.:/]|\s*·\s*)(.+)$/.exec(label);
  if (qualified) {
    const server = qualified[1]!.toLowerCase();
    const tool = qualified[2]!;
    if (T3_MCP_SERVER_ALIASES.has(server)) return tool;
    if (isWorkspaceMcpServerName(mcp ? server.replace(/^claude_ai_/, "") : server)) {
      return isWorkspaceToolId(tool) ? tool : null;
    }
    if (mcp) return null;
  }

  const prefixed = /^(?:mcp[-_]{1,2})?t3[-_ ]?code(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(label);
  const candidate = prefixed?.groups?.tool ?? label;
  if (Object.hasOwn(T3_MCP_TOOLS, candidate)) return candidate;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^t3-code-/i.test(label)) return null;
  let longest: string | null = null;
  for (const tool of Object.keys(T3_MCP_TOOLS)) {
    if (label.endsWith(`_${tool}`) && tool.length > (longest?.length ?? 0)) longest = tool;
  }
  return longest;
}

export function isT3McpServerName(server: string): boolean {
  return T3_MCP_SERVER_ALIASES.has(server.toLowerCase()) || isWorkspaceMcpServerName(server);
}

export function resolveT3McpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveT3McpToolName(toolName);
  return name !== null && Object.hasOwn(T3_MCP_TOOLS, name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined =>
  typeof input === "object" && input !== null ? (input as SummaryInput) : undefined;

const MAX_WORKSPACE_TARGET_LENGTH = 140;

function targetText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return truncate(value, MAX_WORKSPACE_TARGET_LENGTH).replace(/[\r\n\t]+/gu, " ") || undefined;
}

function commandTarget(input: SummaryInput): string | undefined {
  const command = targetText(input.command);
  if (command || !Array.isArray(input.argv)) return command;
  const parts: string[] = [];
  let length = 0;
  for (const arg of input.argv) {
    if (typeof arg !== "string") return undefined;
    const bounded = arg.slice(0, MAX_WORKSPACE_TARGET_LENGTH + 1);
    const part = bounded === "" || /[\s"]/.test(bounded) ? JSON.stringify(bounded) : bounded;
    parts.push(part);
    length += part.length + 1;
    if (length > MAX_WORKSPACE_TARGET_LENGTH) break;
  }
  return targetText(parts.join(" "));
}

function workspaceDefinition(
  id: WorkspaceToolId,
  fields: SummaryInput | undefined,
): T3McpToolDefinition | null {
  const definition = WORKSPACE_TOOLS[id];
  if (!fields) return definition;
  const input =
    asSummaryInput(fields.args) ??
    asSummaryInput(fields.arguments) ??
    asSummaryInput(fields.rawInput) ??
    asSummaryInput(fields.input) ??
    fields;
  const path = targetText(input.path);
  let target = path;
  let detail: string | undefined;
  let labels = definition.labels;
  let summaryAction = definition.summaryAction;
  let workspaceTitle: WorkspaceToolTitle = id;
  switch (id) {
    case "workspace_info":
      target = path ?? targetText(input.cwd);
      if (target) detail = `workspace info for ${target}`;
      break;
    case "workspace_list_dir":
      target = path ?? ".";
      break;
    case "workspace_stat":
      if (path) detail = `properties of ${path}`;
      break;
    case "workspace_mkdir":
      if (path) detail = `directory ${path}`;
      break;
    case "workspace_move": {
      const from = targetText(input.from);
      const to = targetText(input.to);
      target = from && to ? `${from} → ${to}` : (from ?? to);
      break;
    }
    case "workspace_save_media":
      if (path) detail = `media to ${path}`;
      break;
    case "workspace_glob":
    case "workspace_grep": {
      const pattern =
        targetText(input.pattern) ?? targetText(id === "workspace_glob" ? input.glob : input.query);
      target = pattern ?? path;
      if (pattern) {
        const prefix = definition.workspaceAction === "file-search" ? "files matching" : "for";
        detail = `${prefix} ${pattern}${path ? ` in ${path}` : ""}`;
      }
      break;
    }
    case "workspace_exec":
      target = commandTarget(input);
      break;
    case "workspace_task_query":
    case "workspace_task_control":
      target = targetText(input.taskId);
      if (input.action === "list") {
        labels = ["List", "Listing", "Listed", "background tasks"];
        workspaceTitle = "task-list";
        target = undefined;
      } else if (input.action === "kill" && id === "workspace_task_control") {
        labels = ["Stop", "Stopping", "Stopped", "background task"];
        workspaceTitle = "task-stop";
        summaryAction = "task-cancel";
        if (target) detail = `task ${target}`;
      } else if (input.action === "output" || input.action === "tail") {
        labels = ["View", "Viewing", "Viewed", "task logs"];
        workspaceTitle = "task-logs";
        if (target) detail = `logs for task ${target}`;
      } else if (input.action === "status" || id === "workspace_task_query") {
        labels = WORKSPACE_TOOLS.workspace_task_query.labels;
        workspaceTitle = "workspace_task_query";
        if (target) detail = `status of task ${target}`;
      } else if (target) {
        detail = `task ${target}`;
      }
      break;
    case "workspace_op_status":
      target = targetText(input.opId);
      if (target) detail = `status of operation ${target}`;
      break;
  }
  // Older, title-only calls rely on the client's localized command/image or a custom title.
  if (
    !target &&
    (id === "workspace_exec" || id === "workspace_view_image") &&
    Object.keys(fields).length === 0
  ) {
    return null;
  }
  const object = detail ?? target ?? labels[3];
  return {
    ...definition,
    summaryAction,
    workspaceTitle,
    displayName:
      target || labels !== definition.labels ? `${labels[0]} ${object}` : definition.displayName,
    labels: [labels[0], labels[1], labels[2], object],
    ...(target ? { summaryTarget: target } : {}),
  };
}

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  t3_queue: (action) => `t3_queue_${action}`,
  t3_pending_request: (action) => `t3_pending_request_${action}`,
  t3_thread_transfer: (action) =>
    ({ fork: "t3_thread_fork", merge_back: "t3_thread_merge_back", status: "t3_thread_transfers" })[
      action
    ],
};

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveT3McpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): T3McpToolDefinition | null {
  const name = toolName == null ? null : resolveT3McpToolName(toolName);
  if (name === null || !Object.hasOwn(T3_MCP_TOOLS, name)) return null;
  const fields = asSummaryInput(input);
  if (isWorkspaceToolId(name)) return workspaceDefinition(name, fields);
  if (name === "pull_request_list") {
    const query = fields?.query ?? asSummaryInput(fields?.args)?.query;
    if (typeof query === "string" && query.trim() !== "") return PULL_REQUEST_SEARCH;
  }
  if (name === "t3_mcp_server_update" && fields?.server === null) return MCP_SERVER_REMOVE;
  const action = fields?.action;
  const actionTool = typeof action === "string" ? ACTION_TOOLS[name]?.(action) : undefined;
  return actionTool !== undefined && Object.hasOwn(T3_MCP_TOOLS, actionTool)
    ? T3_MCP_TOOLS[actionTool]!
    : T3_MCP_TOOLS[name]!;
}

/** Tools whose summary depends on which fields a call sets. */
const ACTION_SUMMARIES: Readonly<
  Record<string, (input: SummaryInput) => T3McpToolSummaryAction | undefined>
> = {
  t3_thread_configure: ({ modelSelection }) =>
    modelSelection === undefined ? "thread-configuration" : "thread-configure",
  schedule_task: ({ scheduledTaskId }) =>
    scheduledTaskId === undefined ? "schedule-create" : "schedule-update",
};

export function resolveT3McpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): T3McpToolSummaryAction | null {
  const name = resolveT3McpToolId(toolName);
  if (name === null) return null;
  // Commands, searches and file operations use the timeline's native grouping path.
  if (isWorkspaceToolId(name) && WORKSPACE_TOOLS[name].summaryAction !== "task-status") return null;
  const definition = resolveT3McpToolDefinition(name, input);
  if (definition === null) return null;
  const summarize = ACTION_SUMMARIES[name];
  const fields = asSummaryInput(input);
  return (fields && summarize?.(fields)) ?? definition.summaryAction;
}

export function resolveT3McpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): T3McpToolPresentation | null {
  const definition = resolveT3McpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "t3-code" };
}
