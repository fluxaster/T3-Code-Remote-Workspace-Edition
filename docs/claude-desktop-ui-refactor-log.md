# 仿 Claude Desktop 前端界面与操作逻辑改造手册

> 本文档为当前生效架构与核心不变量的**热文档**，记录将第三方 AI 编程/对话前端（本次为 T3 Code）改造为 **Claude Desktop（`19.39161.1`）形似且神似**的现行规范与可复用迁移清单。各轮次（4.1–4.8）演进流水与复审验证历史见 [claude-desktop-ui-refactor-history.md](./claude-desktop-ui-refactor-history.md)。

---

## 核心不变量（Invariants）

1. **品牌与窗口标题统一**
   - 侧边栏主标识使用 `T3 Code Workspace`（`SidebarChrome.tsx`）；Web 构建期（`apps/web/vite.config.ts` `bootstrapTitlePlugin`）、运行态（`apps/web/src/branding.ts` `APP_BASE_NAME`）、`apps/web/index.html` 与 Desktop（`DesktopEnvironment.ts`）统一主名为 `T3 Code · Remote Workspace`（Dev/Beta/Nightly 按频道附带后缀）。
2. **新建会话一步直进（无强制项目弹窗）**
   - 普通点击侧边栏 `+ New session` 或触发 `chat.new` 快捷键直接进入新会话草稿，绝不弹出 `new-thread-in` 选择器；仅按住 `Shift` 点击侧边栏新建按钮时显式弹出项目选择器。
   - 目标项目解析优先级：`单选筛选项目` → `resolveRecentCommunicatedProjectRef`（复用 `isListedThreadLineage` 排除 `subagent`/`sideChat`/`workflowStep`，按真实用户消息时间 `latestUserAuthoredMessageAt`/`latestUserMessageAt` 优先排序，仅在无消息时间戳时以 `updatedAt` 次级降级且绝不高于有消息时间戳的会话）→ `无项目（Scratch）` → `上下文兜底`。
   - 当当前可见项目全部归档（无活跃项目）且无可用 Scratch 环境时，`newThreadDisabled` 置为禁用；0 项目但有 Scratch 环境时保持可点击。
3. **添加项目原生目录选择与路径契约安全**
   - 所有添加项目入口统一经 `usePickAndAddProject`：桌面端本机非 Linux 环境直唤 `api.dialogs.pickFolder`（完整保留 Windows 资源管理器左侧快速访问）；仅纯 Web 或远端/Linux 目标回退至命令面板添加流。
   - WSL UNC 路径复用 `desktopLocalBackendId`、`window.desktopBridge?.getWslState()`、`getLocalEnvironmentBootstraps()`、`applyWslEnvironmentConfiguration` 与 `resolveWslProjectSelection` 匹配真实运行中 WSL 后端；未匹配到 WSL 后端时显式提示错误并返回 `null`，绝不回落至 Windows 主环境。
   - 在查找已有项目与创建项目前，统一调用 `@t3tools/client-runtime/state/projects` 的 `isUnrepresentablePickedProjectPath` 校验路径；对无法无损表示的尾部空白 POSIX/WSL 目录立即提示错误并返回 `null`（0 复用、0 创建、0 打开），杜绝下游 trim 误开兄弟目录。
   - 取消归档遇到任意 `Failure`（含 `Cause.interrupt()`）均提前返回 `null`（中断静默、非中断弹错），绝不迁移草稿或触发成功回调；流程由 `inFlightRef` + `.finally(...)` 做单次在途并发保护，并捕获绑定回调异常防止未处理 rejection。
4. **附属子会话正交于 `lineage` 与 3 层深度硬上限**
   - 后端使用独立可选可空字段 `attachedParentThreadId`（`THREAD_SHELL_WIRE_POLICY: "keep"`），与 `subagent`/`sideChat`/`fork` 完全正交，保持普通顶层 `isListedThreadLineage === true`；派生 `fork`/`sideChat`/`subagent` 时显式剔除 `attachedParentThreadId`。
   - 后端 `Orchestrator.ts` 强制防自环、防环路、`MAX_ATTACHED_PARENT_DEPTH = 3`（含子树高度校验）、拓扑并发锁与父硬删自动提升解绑；层级整理映射 `"thread.tags-updated"`，不抬升 `updatedAt`。
   - 前端在侧边栏（`buildAttachedThreadDepthByKey` 单次 O(N) 索引）、右键菜单、顶栏与转发弹窗全局校验 `depth < 3`，第 3 层会话不显示新建附属入口。
   - 折叠父会话时收纳其下未发附属草稿计入折叠徽标，所有折叠入口与多选拖拽统一剔除隐藏后代选区；展开态内联附属草稿按实际渲染顺序纳入键盘/快捷跳转导航。
   - 附属草稿记录系统自动注入的父引用标记 `autoAttachedParentContextThreadId`：解绑或切项目/切环境时仅清理该自动父引用芯片，完整保留用户正文与手动引用；用户手动删去该芯片时同步清除来源标记，后续用户手动重新添加同父引用不再被误删。
5. **跨会话协作双 ID 幂等去重与摘要边界**
   - 跨会话直发入口（`SendToThreadPopover`、`AttachedParentBanner`、`AttachedChildrenHeaderControl`）遇到任意 `Failure`（含中断）一律提前返回，不误报成功、不清空输入、不关闭弹窗。
   - 发送重试按 `intentKey` 复用稳定 `{ commandId, messageId }` 双 ID 对；重复点击已选中的发送模式按钮或未变化的复选框绝不重置 `pendingSendIdentityRef`。
   - 超过 1200 字符的助手回复默认转发精简摘要并明示长度，同时提供 `Include full text` 开关按需发送全文。
   - MCP `t3_thread_read` / `t3_thread_send` 加入 `DIRECT_TOOLS` 直曝，且仅对存在附属关系的会话注入紧凑 `<attached_session_context>`（最多 8 个活跃子会话），独立会话 0 字节开销。
6. **右侧栏多引擎额度与底栏常驻上下文指示**
   - `ThreadDetailsUsage` 通过 `resolveAllThreadDetailsProviderLimits` 并列展示同环境多个已启用引擎的剩余额度（当前活跃引擎排首位，其余引擎按稳定顺序紧随其后并按 `instanceId` 去重）；按 provider section 整体渲染状态提示与额度组，确保当前健康引擎始终排在次要引擎异常提示之前。
   - 远程 Host 日月配额请求开关通过 `useEnvironmentSettings(environmentId, (s) => s.providerInstances)` 读取**当前环境**配置（`shouldFetchRemoteHostQuota`）；请求 URL 使用独立 `searchParams`（`buildRemoteQuotaRequestUrl` / `resolvePrimaryEnvironmentHttpUrl`）生成 `/api/remote-sync/quota?instanceId=...`；按 `environmentId + instanceId` 隔离请求与缓存，接入 `AbortController` 取消过时在途请求，移除空闲定时轮询（空闲 0 网络请求）。
   - `ComposerContextIndicator` 在 Composer 底栏右侧常驻显示 SVG 环形进度圈与简明用量（宽屏 `12% · 128K/1M`，窄屏 `12%`；≥80% warning、≥90% error）；缓存命中率仅在 `inputTokens > 0` 且 `cachedInputTokens !== null && cachedInputTokens >= 0` 时展示（缺分子或分母时隐藏，明确 `0` 时保留 `0%`）。
7. **视觉几何基线与无竞争交互**
   - 侧边栏 `288px` / 行高 `32px` / 行首 `28px` 槽（`20px` 图标）/ `24×24px` hover 钮 / `8px` 行圆角 / `14px` 输入框圆角 / `14px` `.df-fade-mask`；项目视图主会话行 hover 仅留高频 3 键（`▾`/`+`/`···`）；已有服务端会话底部常驻 `WorkspaceProjectPicker`（原生 `title` + `onMouseDown` + `useComposerFocus` 避让确保首击必开），`shared-tooltip.tsx` 零 `flushSync` 告警。
8. **供应商设置分组、本地/远程隔离与压缩阈值继承**
   - `CodexSettings`、`ClaudeSettings`、`AntigravitySettings` 统一将 `remoteExecutionMode` 置顶；纯本地 CLI/认证字段绑定 `local` 可见性且支持传递隐藏，切远程彻底隐藏本地路径而不丢历史值；`settings` 态经 `providerSettingsGroups.ts` 分为 5 组（`Execution`/`Remote connection`/`Local CLI`/`Context & compaction`/`Local extensions`），上方统一主机已配置且实例无覆盖时默认折叠远程连接覆写区。
   - `autoCompactWindow`（100K–1M）通用支持 Claude 与 Codex：本地 Codex 注入 `-c model_auto_compact_token_limit=<N>` 并置 `defaultCompactLimit = false`，远端 Codex 经 `openCodexProxy({ autoCompactWindow })` 透传，修改仅优雅 `drain` 且上下文 Tooltip 准确反映阈值。
   - 全局 `ServerSettings.idleCompactionMinTokens` 挂载于「提供方 → 高级」`Compact idle threads` 正下方，全链路按 `单实例 > 全局 > 600,000` 热继承，不重启活跃会话。

---

## 当前生效架构与关键文件映射

| 领域                     | 关键文件                                                                                                                                                                                                                                                                                                                            | 当前生效职责与核心符号                                                                                                                                                                                                                                                                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **主题与视觉 Token**     | `apps/web/src/index.css`、`apps/web/src/components/threadSidebarWidth.ts`、`apps/web/src/components/sidebar/SidebarChrome.tsx`、`apps/web/src/branding.ts`、`apps/web/vite.config.ts`、`apps/web/index.html`、`apps/desktop/src/app/DesktopEnvironment.ts`                                                                          | CDS + dframe 变量（`--df-sidebar-width: 288px`、`--df-row-h: 32px`、`--df-nest-step: 20px`、暖纸浅色 `#f6f5f1` / 炭灰深色 `#1c1c1b`、中性墨色选中态、`.df-fade-mask`、`.df-accordion-guide`）；全端统一 `T3 Code Workspace` / `T3 Code · Remote Workspace` 品牌。                                                                |
| **侧边栏分层与附属树**   | `apps/web/src/components/Sidebar.logic.ts`、`Sidebar.tsx`、`SidebarThreadHeader.tsx`、`SidebarProjectFolderHeader.tsx`、`SidebarThreadRow.tsx`、`SidebarDraftBlock.tsx`、`threadActionMenu.logic.ts`、`useThreadActionMenu.ts`、`uiStateStore.ts`                                                                                   | 默认 `Pinned → Projects（显式 + Add project）→ Recents → Settled`；`buildAttachedThreadTree`（≤3 层纯 20px 缩进、缺父/环路降级顶层）、`buildAttachedThreadDepthByKey`（O(N) 索引）、`buildOrderedSidebarRowKeys`（展开草稿入键盘导航）、`collectAttachedDescendantKeys`（折叠清选区/拖拽过滤）、后代状态冒泡与折叠收纳未发草稿。 |
| **新建会话与添加项目**   | `apps/web/src/hooks/useHandleNewThread.ts`、`apps/web/src/shortcuts/chatRouteCommands.ts`、`apps/web/src/hooks/usePickAndAddProject.ts`、`apps/web/src/lib/moveDraftToProject.ts`、`apps/web/src/composerDraftStore.ts`                                                                                                             | `resolveRecentCommunicatedProjectRef` 驱动一步直进草稿；`usePickAndAddProject` + `executePickAndAddProject` 统一 6 处添加项目入口（原生目录框、WSL 后端解析、`isUnrepresentablePickedProjectPath` 拦截、中断安全与单次在途锁）；自动父引用标记精确清理。                                                                         |
| **对话窗工作区选择**     | `apps/web/src/components/chat/WorkspaceProjectPicker.tsx`、`BranchToolbar.tsx`、`ChatHeader.tsx`、`ChatComposer.tsx`、`ChatView.tsx`、`DraftHeroHeadline.tsx`、`useComposerFocus.ts`、`shared-tooltip.tsx`                                                                                                                          | Composer 下方 4-Chip 工具条 + 顶栏面包屑双态选择器（>6 项自动搜索、路径省略复制、Scratch、原生选目录、`resolveWorkspaceSwitchAvailability` 8 种锁定态可读不可改）；空态与已有会话常驻可见、首击无竞争、0 `flushSync` 告警。                                                                                                      |
| **附属子会话后端契约**   | `packages/contracts/src/orchestrationV2.ts`、`orchestrationV2ShellWire.ts`、`orchestratorMcp.ts`、`apps/server/src/orchestration-v2/ProjectionStore.ts`、`Orchestrator.ts`、`ThreadLaunchService.ts`、`ProviderTurnStartService.ts`、`apps/server/src/mcp/OrchestratorMcpService.ts`、`McpToolExposure.ts`、`apps/server/src/ws.ts` | `attachedParentThreadId` 全链路存储/线协议/草稿转正与 `thread.attached-parent.set`；3 层深度与环路校验、拓扑锁、硬删提升、派生隔离；MCP 附属读写与 `senderThreadId` 透传、`<attached_session_context>` 按需注入。                                                                                                                |
| **跨会话协作 UI**        | `apps/web/src/lib/crossThreadCommunication.ts`、`apps/web/src/components/chat/AttachedParentBanner.tsx`、`SendToThreadPopover.tsx`、`TimelineAssistantRows.tsx`、`TimelineUserMessageRow.tsx`、`composerSend.logic.ts`、`useComposerSend.ts`、`useMultipleModelSend.ts`                                                             | 双向协作顶栏条（分屏对照、回传主会话、子会话调度台引擎微标与 3 键）、消息级转发弹窗（摘要/全文开关、插入/直发双模式）、来信方向眉标、`resolveStableCrossThreadSendIdentity` + `selectSendToThreadMode` 双 ID 幂等去重。                                                                                                          |
| **多引擎额度与上下文**   | `apps/web/src/components/chat/ThreadDetailsUsage.logic.ts`、`ThreadDetailsUsage.tsx`、`ComposerContextIndicator.tsx`                                                                                                                                                                                                                | `resolveAllThreadDetailsProviderLimits` + `resolveThreadDetailsUsageRenderOrder` 多引擎分区有序展示；`shouldFetchRemoteHostQuota` 按当前环境设置判定远程模式、`buildRemoteQuotaRequestUrl` + `AbortController` 零空闲轮询；底栏常驻 `ComposerContextIndicator` 环形指示与缓存命中率边界校验。                                    |
| **供应商表单与压缩配置** | `packages/contracts/src/settings.ts`、`apps/server/src/provider/codexLaunchArgs.ts`、`CodexAdapter.ts`、`RemoteCodexAppServerClient.ts`、`apps/web/src/components/settings/providerSettingsGroups.ts`、`ProviderSettingsForm.tsx`、`ProviderSettingsPanel.tsx`、`SettingsPanels.tsx`                                                | `autoCompactWindow` 通用支持 Claude + Codex（本地 CLI 注入、远端透传、优雅 `drain`、上下文阈值展示）；全局 `idleCompactionMinTokens` 紧贴 `Compact idle threads` 下方并遵循单实例 > 全局 > 600K 继承；单实例表单 `remoteExecutionMode` 置顶、本地/远程传递隔离与 5 组清晰分区。                                                  |

---

## 跨前端复用检查清单

1. **视觉基线**：侧栏 `288px`、行高 `32px`、行首 `28px` 槽（`20px` 图标）、hover 钮 `24×24px`、行圆角 `8px`、输入框 `14px`、动效 `120ms cubic-bezier(.32, .72, 0, 1)`；暖纸浅灰/柔和炭灰底与低透明中性墨色选中态，标题/副行右侧 `14px` `.df-fade-mask`。
2. **侧栏分层与原生目录框**：顶栏 `+ New session`（一步直进草稿，仅 `Shift` 弹选择器）+ `Search`；`Pinned → Projects（显式 + Add project）→ Recents` 分层，会话行 hover 限 3 键；添加项目桌面直唤原生目录框，对接 WSL 后端并拦截尾部空白不可表示路径。
3. **工作区选择与上下文/额度**：Composer 下方常驻 4-Chip 工具条（>6 项搜索、Scratch、不可迁移态可读不可改、首击无竞争）；底栏右侧常驻环形 `ComposerContextIndicator`，右侧栏多引擎并列额度按当前环境配置按需拉取（空闲 0 轮询）。
4. **正交附属子树与跨会话协作**：后端独立 `attachedParentThreadId`（≤3 层、防环、硬删提升、派生剥离）；侧栏纯 `20px` 阶梯缩进、折叠收纳未发草稿并清隐藏选区；跨会话直发双 ID 幂等去重与长回复摘要/全文切换。
5. **交付验证**：`i18n-check` 全语种通过、`effect-tsgo vp lint` 0 warning/0 error、React Compiler 0 bailout、受影响单测与构建全绿、公开仓隐私与禁用词 0 命中。

---

> 历史演进与逐轮复审归档：[docs/claude-desktop-ui-refactor-history.md](./claude-desktop-ui-refactor-history.md)
