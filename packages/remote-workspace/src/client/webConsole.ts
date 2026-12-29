import type { ClientApprovalRequest } from "../workspace/approval.ts";
import type { ApprovalDecision, ApprovalResponse } from "../protocol/approval.ts";
import * as crypto from "node:crypto";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AgentEngineKind,
  HostEventMessage,
  RuntimeMode,
  WorkspaceToolName,
} from "../protocol/types.ts";
import { LocalThreadStore } from "./localStore.ts";
import {
  RemoteWorkspaceClient,
  type RemoteThreadSession,
  type RemoteClientOptions,
} from "./remoteClient.ts";

export interface LocalWebConsoleOptions extends Pick<RemoteClientOptions, "pendingLeaseControls"> {
  port?: number;
  serverUrl: string;
  deviceId: string;
  token: string;
  defaultDir: string;
  storeDir?: string;
}

interface PendingClientApproval {
  approvalId: string;
  threadId: string;
  workspaceDir: string;
  tool: WorkspaceToolName;
  args: Record<string, unknown>;
  clientDisplayPath?: string;
  subagentThreadId?: string;
  allowedDecisions: readonly ApprovalDecision[];
  resolve: (decision: ApprovalResponse) => void;
}

const MAX_HTTP_BODY_BYTES = 512 * 1024;

const CONSOLE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>T3 Remote Workspace · 本机控制台</title>
<style>
  :root {
    --bg: #0f1117; --panel: #161a23; --border: #252c3b; --text: #e6ebf5;
    --muted: #8b95ab; --accent: #4f8cff; --ok: #2ecc71; --warn: #f5a623; --err: #ff5c6c;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); height: 100vh; display: flex; flex-direction: column; }
  header { padding: 10px 16px; border-bottom: 1px solid var(--border); background: var(--panel); display: flex; align-items: center; gap: 12px; flex-wrap: wrap; font-size: 13px; }
  .badge { padding: 2px 8px; border-radius: 999px; font-weight: 600; font-size: 12px; background: #222a3a; color: var(--muted); }
  .badge.ok { background: rgba(46,204,113,.15); color: var(--ok); }
  .badge.warn { background: rgba(245,166,35,.15); color: var(--warn); }
  main { flex: 1; display: grid; grid-template-columns: 290px 1fr; min-height: 0; }
  aside { border-right: 1px solid var(--border); background: var(--panel); padding: 12px; display: flex; flex-direction: column; gap: 10px; overflow: auto; }
  label { font-size: 12px; color: var(--muted); display: block; margin-bottom: 4px; }
  input, select, textarea { width: 100%; background: #0c0e14; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 7px 9px; font-size: 13px; }
  button { background: var(--accent); color: #fff; border: 0; border-radius: 6px; padding: 7px 12px; font-size: 13px; cursor: pointer; font-weight: 600; }
  button.secondary { background: #242b3b; color: var(--text); }
  button.danger { background: var(--err); }
  .chat-col { display: flex; flex-direction: column; min-height: 0; }
  #feed { flex: 1; overflow: auto; padding: 16px; display: flex; flex-direction: column; gap: 10px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 13px; white-space: pre-wrap; word-break: break-word; }
  .card.user { border-left: 3px solid var(--accent); }
  .card.tool { background: #121621; font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
  .card.approval { border: 1px solid var(--warn); background: rgba(245,166,35,.1); }
  .composer { border-top: 1px solid var(--border); padding: 12px 16px; background: var(--panel); display: flex; gap: 8px; align-items: flex-end; }
  .composer textarea { flex: 1; min-height: 54px; max-height: 160px; resize: vertical; }
  .meta { font-size: 11px; color: var(--muted); margin-bottom: 4px; }
  .stat-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; font-size: 12px; }
  .stat-box { background: #0c0e14; border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; }
  .thread-item { cursor: pointer; text-align: left; }
  .thread-item.active { border-color: var(--accent); background: rgba(79,140,255,.12); }
</style>
</head>
<body>
<header>
  <strong>T3 Remote Workspace</strong>
  <span id="connBadge" class="badge">连接中…</span>
  <span id="hostInfo" class="badge">Host: -</span>
  <span class="badge">文件和命令在本机执行</span>
  <span id="trafficBadge" class="badge" style="margin-left:auto">流量: 0 KB</span>
</header>
<main>
  <aside>
    <div>
      <label>本机项目目录（仅当前电脑可见）</label>
      <input id="dirInput" />
    </div>
    <div>
      <label>远程引擎</label>
      <select id="engineSelect">
        <option value="codex">Codex · 远程托管</option>
        <option value="claude">Claude · 远程托管（需出口策略放行）</option>
      </select>
    </div>
    <div>
      <label>审批模式</label>
      <select id="modeSelect">
        <option value="approval-required">写/命令需本机审批</option>
        <option value="auto-accept-edits">自动批准改文件，命令仍审批</option>
        <option value="full-access">当前工作区自动批准</option>
      </select>
    </div>
    <button id="openBtn">新建独立远程会话</button>
    <div id="activeSession" class="meta">未打开会话</div>
    <div class="stat-grid" id="statsGrid"></div>
    <div style="margin-top:8px;font-size:12px;color:var(--muted)">本机线程（点击切换，严格按线程隔离）</div>
    <div id="threadList" style="display:flex;flex-direction:column;gap:6px;"></div>
  </aside>
  <section class="chat-col">
    <div id="feed"></div>
    <div class="composer">
      <textarea id="promptInput" placeholder="输入任务指令（Ctrl+Enter 发送；运行中可点 Steer 或 停止）"></textarea>
      <div style="display:flex;flex-direction:column;gap:6px;">
        <button id="sendBtn">发送</button>
        <div style="display:flex;gap:6px;">
          <button id="steerBtn" class="secondary">Steer</button>
          <button id="stopBtn" class="danger">停止</button>
        </div>
      </div>
    </div>
  </section>
</main>
<script>
const threadState = new Map(); // threadId -> { activeTurnId, cards: [], deltaEls: Map }
let currentThreadId = null;
const feed = document.getElementById("feed");

function ensureThreadState(tid) {
  let st = threadState.get(tid);
  if (!st) {
    st = { activeTurnId: null, items: [] };
    threadState.set(tid, st);
  }
  return st;
}

function renderFeed() {
  feed.innerHTML = "";
  if (!currentThreadId) return;
  const st = ensureThreadState(currentThreadId);
  for (const item of st.items) {
    feed.appendChild(buildCardElement(item));
  }
  feed.scrollTop = feed.scrollHeight;
}

const decisionButtons = [["accept", "批准一次", ""], ["acceptForSession", "本会话允许同类文件操作", "secondary"], ["decline", "拒绝", "danger"]];

function buildCardElement(item) {
  const el = document.createElement("div");
  el.className = "card " + (item.cls || "");
  if (item.domId) el.dataset.itemId = item.domId;
  const m = document.createElement("div");
  m.className = "meta";
  m.textContent = item.title;
  el.appendChild(m);
  const b = document.createElement("div");
  b.className = "body";
  b.textContent = item.body;
  el.appendChild(b);
  if (item.approval && !item.approval.resolved) {
    const row = document.createElement("div");
    row.style.marginTop = "8px"; row.style.display = "flex"; row.style.gap = "8px";
    for (const [dec, label, cls] of decisionButtons) {
      if (!item.approval.allowedDecisions.includes(dec)) continue;
      const btn = document.createElement("button");
      btn.className = cls; btn.textContent = label;
      btn.onclick = async () => {
        for (const button of row.children) button.disabled = true;
        try {
          const response = await fetch("/api/approval", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ approvalId: item.approval.approvalId, decision: dec }),
          });
          if (response.ok && item.approval) item.approval.resolved = label;
          if (response.status === 404) delete item.approval;
        } finally {
          renderFeed();
        }
      };
      row.appendChild(btn);
    }
    el.appendChild(row);
  } else if (item.approval && item.approval.resolved) {
    const note = document.createElement("div");
    note.className = "meta";
    note.style.marginTop = "6px";
    note.textContent = "已处理: " + item.approval.resolved;
    el.appendChild(note);
  }
  return el;
}

function pushThreadItem(tid, item) {
  const st = ensureThreadState(tid);
  st.items.push(item);
  if (tid === currentThreadId) {
    feed.appendChild(buildCardElement(item));
    feed.scrollTop = feed.scrollHeight;
  }
}

async function selectThread(tid, metaText) {
  currentThreadId = tid;
  document.getElementById("activeSession").textContent = metaText || ("会话: " + tid);
  if (!threadState.has(tid)) {
    const hist = await fetch("/api/thread/events?threadId=" + encodeURIComponent(tid)).then(r => r.json());
    const st = ensureThreadState(tid);
    for (const rec of hist.events || []) {
      if (rec.kind === "user.message") {
        st.items.push({ cls: "user", title: "你", body: rec.payload.text || "" });
      } else if (rec.kind === "host.event" && rec.payload?.event?.kind === "message.completed") {
        st.items.push({ cls: "", title: "回复", body: rec.payload.event.text || "" });
      }
    }
  }
  renderFeed();
  refreshStatus();
}

async function refreshStatus() {
  const s = await fetch("/api/status").then(r => r.json());
  const cb = document.getElementById("connBadge");
  cb.textContent = s.connected ? "已连接 · " + s.deviceId : "等待重连…";
  cb.className = "badge " + (s.connected ? "ok" : "warn");
  document.getElementById("hostInfo").textContent = "服务器: " + (s.hostName || "-");
  if (!document.getElementById("dirInput").value) document.getElementById("dirInput").value = s.defaultDir;
  const t = s.traffic;
  const totalKb = ((t.txWireBytes + t.rxWireBytes) / 1024).toFixed(1);
  const rawKb = ((t.txRawBytes + t.rxRawBytes) / 1024).toFixed(1);
  document.getElementById("trafficBadge").textContent = "流量: " + totalKb + " KB (原 " + rawKb + " KB, RPC " + t.rpcCalls + ")";
  document.getElementById("statsGrid").innerHTML =
    "<div class='stat-box'>发送<br><strong>" + (t.txWireBytes/1024).toFixed(1) + " KB</strong></div>" +
    "<div class='stat-box'>接收<br><strong>" + (t.rxWireBytes/1024).toFixed(1) + " KB</strong></div>" +
    "<div class='stat-box'>压缩帧<br><strong>" + t.compressedFrames + "</strong></div>" +
    "<div class='stat-box'>本地工具<br><strong>" + t.rpcCalls + "</strong></div>";
  const tl = document.getElementById("threadList");
  tl.innerHTML = "";
  for (const th of s.threads) {
    const btn = document.createElement("button");
    btn.className = "stat-box thread-item" + (th.threadId === currentThreadId ? " active" : "");
    btn.textContent = th.engine + " · " + th.title + " (" + th.eventCount + ")";
    btn.onclick = () => selectThread(th.threadId, "会话: " + th.threadId + " · " + th.primaryDir);
    tl.appendChild(btn);
  }
}

document.getElementById("openBtn").onclick = async () => {
  const res = await fetch("/api/thread/open", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      primaryDir: document.getElementById("dirInput").value,
      engine: document.getElementById("engineSelect").value,
      runtimeMode: document.getElementById("modeSelect").value,
    }),
  }).then(r => r.json());
  if (!res.ok) {
    if (currentThreadId) pushThreadItem(currentThreadId, { cls: "approval", title: "打开失败", body: res.error });
    else alert("打开失败: " + res.error);
    return;
  }
  currentThreadId = res.session.threadId;
  ensureThreadState(currentThreadId);
  document.getElementById("activeSession").textContent = "会话: " + currentThreadId + " · " + res.session.primaryDir;
  pushThreadItem(currentThreadId, {
    cls: "",
    title: "会话已建立 (" + res.session.runtimeMode + ")",
    body: "项目目录: " + res.session.primaryDir + "\\n引擎: " + res.session.engine + "（文件和命令在本机执行）",
  });
  renderFeed();
  refreshStatus();
};

async function submitMessage() {
  const tid = currentThreadId;
  const text = document.getElementById("promptInput").value.trim();
  if (!text || !tid) return;
  document.getElementById("promptInput").value = "";
  pushThreadItem(tid, { cls: "user", title: "你", body: text });
  const res = await fetch("/api/turn/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ threadId: tid, text }),
  }).then(r => r.json());
  if (!res.ok) pushThreadItem(tid, { cls: "approval", title: "发送失败", body: res.error });
  else ensureThreadState(tid).activeTurnId = res.turnId;
}

document.getElementById("sendBtn").onclick = submitMessage;
document.getElementById("promptInput").addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  if (e.ctrlKey && e.key === "Enter") {
    e.preventDefault();
    submitMessage();
  }
});

document.getElementById("steerBtn").onclick = async () => {
  const tid = currentThreadId;
  const text = document.getElementById("promptInput").value.trim();
  const st = tid ? ensureThreadState(tid) : null;
  const turnId = st?.activeTurnId;
  if (!text || !tid || !turnId) return;
  document.getElementById("promptInput").value = "";
  const res = await fetch("/api/turn/steer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ threadId: tid, turnId, text }),
  }).then(r => r.json());
  pushThreadItem(tid, {
    cls: res.ok ? "user" : "approval",
    title: res.ok ? "中途补充 (Steer 已送达)" : "Steer 失败",
    body: res.ok ? text : res.error,
  });
};

document.getElementById("stopBtn").onclick = async () => {
  const tid = currentThreadId;
  const st = tid ? ensureThreadState(tid) : null;
  const turnId = st?.activeTurnId || undefined;
  if (!tid) return;
  const res = await fetch("/api/turn/interrupt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ threadId: tid, turnId }),
  }).then(r => r.json());
  pushThreadItem(tid, {
    cls: res.ok ? "" : "approval",
    title: res.ok ? "已停止" : "停止失败",
    body: res.ok ? "已通知远程推理中断并终止本机前台命令" : res.error,
  });
};

const es = new EventSource("/api/events");
es.onmessage = (e) => {
  const payload = JSON.parse(e.data);
  if (payload.kind === "client.approvals.sync") {
    const pending = new Set(payload.ids);
    for (const state of threadState.values()) {
      state.items = state.items.filter(item =>
        !item.approval || item.approval.resolved || pending.has(item.approval.approvalId));
    }
    renderFeed();
    return;
  }
  if (payload.kind === "client.approval.resolved") {
    const state = threadState.get(payload.threadId);
    const item = state?.items.find(entry => entry.approval?.approvalId === payload.approvalId);
    if (item) {
      const choice = decisionButtons.find(([decision]) => decision === payload.decision);
      if (choice) item.approval.resolved = choice[1];
      else state.items.splice(state.items.indexOf(item), 1);
      if (payload.threadId === currentThreadId) renderFeed();
    }
    return;
  }
  if (payload.kind === "client.approval") {
    const a = payload.approval;
    if (threadState.get(a.threadId)?.items.some(item => item.approval?.approvalId === a.approvalId)) return;
    pushThreadItem(a.threadId, {
      cls: "approval",
      title: "[本机审批 · " + a.workspaceDir + "] " + (a.subagentThreadId ? "[子Agent] " : "") + a.tool,
      body: (a.clientDisplayPath ? "目标路径: " + a.clientDisplayPath + "\\n" : "") + JSON.stringify(a.args, null, 2),
      approval: { approvalId: a.approvalId, allowedDecisions: a.allowedDecisions, resolved: null },
    });
    return;
  }
  const msg = payload;
  const tid = msg.threadId;
  const ev = msg.event;
  if (!tid || !ev) return;
  const st = ensureThreadState(tid);

  if (ev.kind === "message.delta") {
    let existing = st.items.find((x) => x.domId === ev.itemId);
    if (!existing) {
      existing = { domId: ev.itemId, cls: "", title: ev.subagentThreadId ? "子Agent回复 (流式)" : "回复 (流式)", body: "" };
      st.items.push(existing);
      if (tid === currentThreadId) feed.appendChild(buildCardElement(existing));
    }
    existing.body += ev.delta;
    if (tid === currentThreadId) {
      const dom = feed.querySelector('[data-item-id="' + CSS.escape(ev.itemId) + '"] .body');
      if (dom) dom.textContent = existing.body;
      feed.scrollTop = feed.scrollHeight;
    }
  } else if (ev.kind === "message.completed") {
    const tag = ev.subagentThreadId ? "子Agent回复" : (ev.phase === "commentary" ? "过程说明" : "回复");
    const existing = st.items.find((x) => x.domId === ev.itemId);
    if (existing) {
      existing.title = tag;
      existing.body = ev.text;
      if (tid === currentThreadId) renderFeed();
    } else {
      pushThreadItem(tid, { domId: ev.itemId, cls: "", title: tag, body: ev.text });
    }
  } else if (ev.kind === "tool.started") {
    const sub = ev.subagentThreadId ? "[子Agent] " : "";
    pushThreadItem(tid, {
      cls: "tool",
      title: sub + "调用本机工具: " + ev.toolName,
      body: (msg.clientDisplayPath ? "本机路径: " + msg.clientDisplayPath + "\\n" : "") + JSON.stringify(ev.arguments),
    });
  } else if (ev.kind === "tool.completed") {
    pushThreadItem(tid, {
      cls: "tool",
      title: "完成: " + ev.toolName + " (" + ev.status + ")",
      body: (ev.output || "").slice(0, 800),
    });
  } else if (ev.kind === "subagent.updated") {
    pushThreadItem(tid, { cls: "", title: "子Agent状态", body: (ev.agentPath || ev.subagentThreadId) + " -> " + ev.status });
  } else if (ev.kind === "turn.completed" && !ev.subagentThreadId) {
    st.activeTurnId = null;
    refreshStatus();
  }
};

refreshStatus();
setInterval(refreshStatus, 5000);
</script>
</body>
</html>`;

export class LocalWebConsole {
  readonly sessionToken = crypto.randomBytes(24).toString("base64url");
  private readonly opts: LocalWebConsoleOptions;
  private readonly client: RemoteWorkspaceClient;
  private readonly store: LocalThreadStore;
  private readonly server: http.Server;
  private readonly sseClients = new Set<http.ServerResponse>();
  private readonly pendingApprovals = new Map<string, PendingClientApproval>();
  private listenPort = 0;

  constructor(opts: LocalWebConsoleOptions) {
    this.opts = opts;
    this.store = new LocalThreadStore(
      opts.storeDir ?? path.join(os.homedir(), ".t3-remote-client", opts.deviceId),
    );
    this.client = new RemoteWorkspaceClient({
      serverUrl: opts.serverUrl,
      deviceId: opts.deviceId,
      token: opts.token,
      ...(opts.pendingLeaseControls ? { pendingLeaseControls: opts.pendingLeaseControls } : {}),
      autoReconnect: true,
      onApprovalRequired: (req) => this.handleClientApproval(req),
    });

    this.client.on("event", (msg: HostEventMessage & { clientDisplayPath?: string }) => {
      this.store.appendHostEvent(msg);
      this.broadcastSse(msg);
    });

    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
  }

  get port(): number {
    return this.listenPort;
  }

  get launchUrl(): string {
    return `http://127.0.0.1:${this.listenPort}/?token=${encodeURIComponent(this.sessionToken)}`;
  }

  private broadcastSse(payload: unknown): void {
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.sseClients) {
      if (!res.writableEnded) res.write(data);
    }
  }

  private handleClientApproval(req: ClientApprovalRequest): Promise<ApprovalResponse> {
    if (req.signal.aborted) return Promise.resolve("cancel");
    if (this.sseClients.size === 0) return Promise.resolve("unavailable");
    return new Promise((resolve) => {
      const approvalId = `capr_${crypto.randomBytes(8).toString("hex")}`;
      const onAbort = () => this.pendingApprovals.get(approvalId)?.resolve("cancel");
      req.signal.addEventListener("abort", onAbort, { once: true });

      const entry: PendingClientApproval = {
        approvalId,
        threadId: req.threadId,
        workspaceDir: req.workspaceDir,
        tool: req.tool,
        args: req.args,
        ...(req.clientDisplayPath !== undefined
          ? { clientDisplayPath: req.clientDisplayPath }
          : {}),
        ...(req.subagentThreadId !== undefined ? { subagentThreadId: req.subagentThreadId } : {}),
        allowedDecisions: req.allowedDecisions,
        resolve: (dec) => {
          if (!this.pendingApprovals.delete(approvalId)) return;
          req.signal.removeEventListener("abort", onAbort);
          this.broadcastSse({
            kind: "client.approval.resolved",
            approvalId,
            threadId: req.threadId,
            decision: dec,
          });
          resolve(dec);
        },
      };
      this.pendingApprovals.set(approvalId, entry);
      this.broadcastSse({ kind: "client.approval", approval: entry });
    });
  }

  async start(): Promise<void> {
    await this.client.connect();
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.opts.port ?? 0, "127.0.0.1", () => {
        const addr = this.server.address();
        if (addr && typeof addr === "object") this.listenPort = addr.port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const p of this.pendingApprovals.values()) p.resolve("cancel");
    for (const res of this.sseClients) res.end();
    this.sseClients.clear();
    await this.client.disconnect();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private get cookieName(): string {
    return `t3rw_console_${this.listenPort}`;
  }

  private verifyAuth(req: http.IncomingMessage): boolean {
    const cookieHeader = String(req.headers.cookie ?? "");
    const cookies = Object.fromEntries(
      cookieHeader.split(";").map((pair) => {
        const idx = pair.indexOf("=");
        return idx === -1 ? ["", ""] : [pair.slice(0, idx).trim(), pair.slice(idx + 1).trim()];
      }),
    );
    const provided =
      String(req.headers["x-t3rw-console-token"] ?? "") || cookies[this.cookieName] || "";
    const a = Buffer.from(provided);
    const b = Buffer.from(this.sessionToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  private verifyOriginAndHost(req: http.IncomingMessage): boolean {
    const portStr = String(this.listenPort);
    const host = String(req.headers.host ?? "");
    if (host !== `127.0.0.1:${portStr}` && host !== `localhost:${portStr}`) return false;
    const origin = req.headers.origin;
    if (
      origin &&
      origin !== `http://127.0.0.1:${portStr}` &&
      origin !== `http://localhost:${portStr}`
    ) {
      return false;
    }
    return true;
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const ct = String(req.headers["content-type"] ?? "");
    if (!ct.toLowerCase().includes("application/json")) {
      throw new Error("Content-Type must be application/json");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const c of req) {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += b.length;
      if (total > MAX_HTTP_BODY_BYTES) throw new Error("Request body exceeds 512 KiB");
      chunks.push(b);
    }
    if (chunks.length === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  }

  private sendJson(res: http.ServerResponse, status: number, obj: unknown): void {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
    });
    res.end(JSON.stringify(obj));
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.verifyOriginAndHost(req)) {
      this.sendJson(res, 403, { ok: false, error: "Invalid Host or Origin" });
      return;
    }

    const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${this.listenPort || 80}`);
    const pathname = parsedUrl.pathname;

    // Bootstrap session cookie from ?token=<sessionToken>, then strip token via 302 redirect!
    if (req.method === "GET" && pathname === "/") {
      const queryToken = parsedUrl.searchParams.get("token");
      if (queryToken && queryToken === this.sessionToken) {
        res.writeHead(302, {
          location: "/",
          "set-cookie": `${this.cookieName}=${this.sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
          "x-frame-options": "DENY",
        });
        res.end();
        return;
      }
      if (!this.verifyAuth(req)) {
        res.writeHead(401, {
          "content-type": "text/plain; charset=utf-8",
          "x-frame-options": "DENY",
        });
        res.end("Unauthorized: open the tokenized launch URL printed by the CLI.");
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      });
      res.end(CONSOLE_HTML);
      return;
    }

    // All /api/* endpoints strictly require authenticated session cookie or header (fixes P0-17!)
    if (!this.verifyAuth(req)) {
      this.sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
      this.sendJson(res, 200, {
        connected: this.client.isConnected,
        deviceId: this.opts.deviceId,
        hostName: this.client.remoteHostName,
        defaultDir: this.opts.defaultDir,
        capabilities: this.client.capabilities,
        traffic: this.client.trafficSnapshot(),
        threads: this.store.listThreads().slice(0, 30),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/thread/events") {
      const threadId = parsedUrl.searchParams.get("threadId") ?? "";
      this.sendJson(res, 200, { events: this.store.readEvents(threadId).slice(-200) });
      return;
    }

    if (req.method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-frame-options": "DENY",
      });
      res.write(": connected\n\n");
      this.sseClients.add(res);
      const sync = { kind: "client.approvals.sync", ids: [...this.pendingApprovals.keys()] };
      res.write(`data: ${JSON.stringify(sync)}\n\n`);
      for (const approval of this.pendingApprovals.values()) {
        res.write(`data: ${JSON.stringify({ kind: "client.approval", approval })}\n\n`);
      }
      req.on("close", () => this.sseClients.delete(res));
      return;
    }

    try {
      if (req.method === "POST" && pathname === "/api/thread/open") {
        const body = await this.readJsonBody(req);
        const primaryDir = String(body.primaryDir ?? this.opts.defaultDir);
        const engine = (body.engine === "claude" ? "claude" : "codex") as AgentEngineKind;
        const modeRaw = String(body.runtimeMode ?? "approval-required");
        const runtimeMode: RuntimeMode =
          modeRaw === "full-access" || modeRaw === "auto" || modeRaw === "auto-accept-edits"
            ? modeRaw
            : "approval-required";
        const session = await this.client.openThread({
          primaryDir,
          engine,
          runtimeMode,
        });
        const now = new Date().toISOString();
        this.store.upsertThread({
          threadId: session.threadId,
          title: path.basename(session.primaryDir) || session.threadId,
          primaryDir: session.primaryDir,
          engine,
          runtimeMode,
          createdAt: now,
          updatedAt: now,
          eventCount: 0,
        });
        this.sendJson(res, 200, { ok: true, session });
        return;
      }

      if (req.method === "POST" && pathname === "/api/turn/start") {
        const body = await this.readJsonBody(req);
        const threadId = String(body.threadId ?? "");
        const text = String(body.text ?? "");
        this.store.appendEvent(threadId, { kind: "user.message", payload: { text } });
        const turnId = await this.client.sendTurn(threadId, text);
        this.sendJson(res, 200, { ok: true, turnId });
        return;
      }

      if (req.method === "POST" && pathname === "/api/turn/steer") {
        const body = await this.readJsonBody(req);
        const threadId = String(body.threadId ?? "");
        const text = String(body.text ?? "");
        await this.client.steerTurn(threadId, String(body.turnId ?? ""), text);
        this.store.appendEvent(threadId, { kind: "user.steer", payload: { text } });
        this.sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/api/turn/interrupt") {
        const body = await this.readJsonBody(req);
        await this.client.interruptTurn(String(body.threadId ?? ""), {
          ...(typeof body.turnId === "string" ? { turnId: body.turnId } : {}),
        });
        this.sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/api/approval") {
        const body = await this.readJsonBody(req);
        const approvalId = String(body.approvalId ?? "");
        const pending = this.pendingApprovals.get(approvalId);
        if (!pending) {
          this.sendJson(res, 404, { ok: false, error: "Approval not found or already resolved" });
          return;
        }
        const decision = pending.allowedDecisions.find((choice) => choice === body.decision);
        if (!decision) {
          this.sendJson(res, 400, {
            ok: false,
            code: "APPROVAL_DECISION_UNAVAILABLE",
            allowedDecisions: pending.allowedDecisions,
          });
          return;
        }
        this.store.appendEvent(pending.threadId, {
          kind: "user.approval",
          payload: { approvalId, tool: pending.tool, decision },
        });
        pending.resolve(decision);
        this.sendJson(res, 200, { ok: true });
        return;
      }
    } catch (err: unknown) {
      this.sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  }
}
