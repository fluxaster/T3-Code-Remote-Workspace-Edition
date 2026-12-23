# T3 Code · Remote Workspace Edition

> 本项目基于 [pingdotgg/t3code](https://github.com/pingdotgg/t3code)（MIT 许可协议）进行二次开发，为独立维护的非官方社区分支，与 T3 Tools, Inc. 不存在隶属、授权或背书关系。

## 概述

**T3 Code · Remote Workspace Edition** 是一套面向 **小型团队集中使用** 与 **寻求低风控检测风险、追求运行稳定的个人用户** 的远程代理架构桌面客户端及服务端方案。

本方案将上游模型运行时（Codex CLI、Claude Code CLI、Antigravity CLI）及其认证凭证集中部署在受控的 Linux 远程宿主机中，同时将代码仓库、文件系统操作、Git 命令、本地终端、文件审批流与本机私有 MCP 保留在用户终端本地执行。通过“计算与认证在远端、工作区在本地”的分离架构，可以解决以下核心问题：

- **面向小型团队**：统一托管多引擎与多账号凭证，通过标准 API Key（`t3sk_...`）分配使用权限。管理员可在自建 Web 管理台集中实施引擎/账号范围限制、Token 日月额度、并发上限、IP 访问控制、会话审计、团队共享 Skills/MCP 下发与云端快照备份，避免官方账号凭证在成员设备之间分散流转。
- **面向追求少检测与高稳定的个人用户**：在办公电脑、家用电脑或多台开发机之间切换时，所有上游模型请求始终源自固定、受控的远程宿主机及校验后的固定出口，降低多设备频繁切换网络环境与登录态触发风控的概率；同时免去在每台本地设备上重复安装、登录和维护多套官方 CLI 的成本。

---

## 系统架构

```text
终端设备（T3 Code 桌面客户端：Windows / macOS / Linux）
   │  WSS over TLS（配置远程主机地址与 t3sk_... API Key）
   │  • 代码仓库、文件读写、ripgrep 检索、Git、终端执行、人工审批与私有 MCP 均在本地运行
   ▼
可选无状态 TLS 反向代理 / 中转层（HAProxy / Nginx / Cloudflare Tunnel）
   │  • 不存储密钥与会话状态，仅转发 /ws、/admin 与 /api/sync/* 路由
   ▼
Linux 远程宿主机（t3-remote-host）
   ├─ 唯一鉴权与策略控制面，内置中英双语、支持深浅色主题的 Web 管理台（/admin）
   ├─ 以隔离沙箱方式运行官方无头 CLI（Codex / Claude Code / Antigravity）
   ├─ 出口治理：默认强制校验固定出口代理 IP（可配合 systemd eBPF 阻断直连），亦可显式开启直连模式
   └─ 通过加密 WebSocket + MCP 协议回调本地工作区工具，并支持流式跨模型子会话委派
```

---

## 核心特性

### 1. 统一接入与多设备共享 API Key
- 桌面端 **设置 → 智能体提供方 → Remote Workspace Host** 提供集中配置入口，填入远程主机地址（支持 `https://`、`wss://` 或 `host:port`）与 `t3sk_...` API Key，即可一次性完成 Codex、Claude Code 与 Antigravity 的远程接入。
- 标准 `t3sk_...` API Key 不与单台设备绑定，多台终端可同时使用同一把密钥在线工作，各终端的会话上下文、租约与本地工作区彼此独立，互不挤占或顶号。

### 2. 自建 Web 管理控制台（`/admin`）
服务端内置零外部依赖的单页 Web 控制台，提供中英文切换、深色 / 浅色 / 跟随系统主题切换、桌面与移动端响应式侧边栏抽屉及完整运维治理能力：
- **多维度运行概览与用量分析**：支持按 `24h / 7 天 / 14 天 / 30 天 / 90 天` 切换统计周期；展示日/月 Token 消耗、未缓存输入/缓存命中/输出堆叠趋势、24 小时活跃时段分布、请求成功率、平均/峰值生成速率（Tok/s）、`P50 / P95` 响应延迟、上下文均值/峰值、宿主进程内存与代理连接数；支持按引擎、模型、API Key、账号、客户端设备多维下钻，并提供带搜索筛选和分页的原始消耗明细流水及 **CSV（UTF-8 BOM）/ JSON** 一键导出。
- **引擎与多账号隔离管理**：支持为每个引擎创建多个独立账号配置（自动隔离凭证目录），通过管理台发起无头 OAuth 或设备码登录、导入 Codex `auth.json`、实时探测各账号的 **5 小时 / 7 天官方订阅限额**，并按 Key 粒度分配允许使用的引擎与账号范围。
- **会话与完整消息审查**：支持实时查看并强制终止活跃租约；历史对话支持按关键词、引擎、API Key、状态（成功 / 中断 / 异常）组合筛选与服务端分页，支持查看完整输入输出、工具调用列表及一键复制。
- **IP 访问控制与安全审计**：支持全局黑名单/白名单模式切换与单 Key 专属 IP/CIDR 规则；已观测客户端 IP 列表支持搜索、仅看鉴权失败筛选、分页及一键联动定位审计日志；安全审计日志支持按严重级别（Info / Warn / Error 实时计数）、事件分类、来源 IP、关键词组合过滤与服务端分页（每页 20 / 50 / 100 / 200 条）。
- **额度并发控制与即时生效**：支持全局及单 Key 的日月 Token 限额、全局/单设备最大并发会话数、空闲会话回收时长与日志保留天数配置；吊销密钥、调整 IP 策略或收紧账号权限后，服务端立即断开受影响连接并终止关联会话。
- **云端数据库快照备份与迁移**：桌面端可将本地 `statev2.sqlite`（含全部历史线程与消息）压缩加密上传至服务端，支持多版本保留、SHA-256 完整性校验与换机/故障一键复原。

### 3. 双轨 Skills 与 MCP 体系
- **双轨 Skills 自动发现（三引擎统一）**：Codex、Claude Code 与 Antigravity 均在客户端自动发现当前设备的用户级与项目级 Skills，同时合并服务端下发的团队共享 `SKILL.md`，兼顾个人技能独立与团队规范统一。
- **双轨 MCP 接入**：除内置的 `workspace` 本地工作区工具与流式 `t3-code` 跨模型委派 MCP 外，支持在服务端 `/admin` 统一托管团队共享 HTTP/SSE MCP（鉴权 Header 仅存于服务端并严格脱敏），同时支持用户在桌面端配置或一键导入本机私有 MCP（支持 HTTP/SSE 与本地 Stdio 进程），通过加密 WebSocket 反向隧道供远程会话调用，本地凭据与进程严格保留在本机。

### 4. 本地工作区桥接与客户端遥测
- 支持仅限项目根目录（`workspace-only`）或随运行模式开放本机文件系统（`follow-runtime-mode`）两种路径作用域。
- 内置本地 `ripgrep` 高速代码检索、大文件流式分页读取（兼容 UTF-8 与 GB18030）、原子无覆盖文件移动、回收站安全删除、本地图片压缩优化、PowerShell / Bash 终端执行（自动清理 CLIXML 噪音）与跨会话后台任务管理。
- 桌面端右侧会话详情面板默认展示实时 **Token 消耗、上下文占用比例、缓存命中率、即时生成速率（Tok/s）** 及当前账号订阅限额。

### 5. 默认 Fail-Closed 出口安全策略
- **受控固定代理模式（默认）**：宿主机启动与运行期间通过 `--egress-proxy` 与 `--require-exit-ip` 持续校验公网出口 IP，建议配合 Linux systemd 的 `IPAddressDeny=any` 规则在系统层阻断非代理直连。若代理不可达或出口 IP 发生漂移，宿主机自动熔断并终止活跃会话，无头登录与限额探针同样受该策略约束。
- **独立海外主机直连模式（显式启用）**：若部署在单台海外 Linux 服务器且无需二级代理，启动时显式传入 `--allow-direct-egress`（或设置环境变量 `T3_RW_ALLOW_DIRECT_EGRESS=1`）即可启用直连。若同时配置了 `--egress-proxy`，代理校验策略始终优先。

### 6. 零第三方遥测与禁止自动更新
- **移除第三方数据上报**：停用内置 PostHog 上报端点、Relay Axiom 追踪、通用 OTLP 远程导出、客户端设备/账号分析参数、Agent Feedback 自动上报、移动端崩溃上传及上游 GitHub Star 计数查询。服务端 `/admin` 的对话记录、用量统计、审计日志与云端备份仅存储在用户自建宿主机本地，且每一项均可在管理台独立开关。
- **禁止后台自动更新**：永久关闭 Electron 桌面端自动更新（避免被上游原版覆盖）、服务端自更新、移动端 OTA 更新、Provider CLI 后台版本轮询与上游模型清单静默拉取。
- **兼容原版纯本地模式**：未配置远程宿主机或在设置中切回本地模式时，客户端完全保持原版 T3 Code 的本地执行行为。

---

## 部署与使用指南

### 1. 部署远程宿主机（`t3-remote-host`）

目标 Linux 主机需安装 Node.js 20 及以上版本，以及所需使用的官方 CLI（`@openai/codex`、`@anthropic-ai/claude-code`、`agy` 等）。

从 [GitHub Releases](https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition/releases) 下载对应版本的 `t3-remote-host-*.tar.gz` 并解压至 `/opt/t3-remote-host`：

```bash
mkdir -p /opt/t3-remote-host
tar -xzf t3-remote-host-0.1.17-remote.13.tar.gz -C /opt/t3-remote-host
cd /opt/t3-remote-host
npm install --omit=dev
```

若从本仓库源码部署，可使用内置的参数化 SSH 部署脚本（支持 `--ssh-target`、环境变量 `T3_RW_DEPLOY_SSH` 或 `.deploy.local.json`；默认不覆盖服务端已有的 systemd 单元文件与认证目录）：

```bash
python packages/remote-workspace/scripts/deploy-host.py --ssh-target root@remote.example.com --restart
```

参照 [t3-remote-host.service.example](./packages/remote-workspace/scripts/t3-remote-host.service.example) 配置 systemd 服务：
- **固定出口代理模式**：传入 `--egress-proxy socks5h://127.0.0.1:1080 --require-exit-ip 203.0.113.10`，按需启用 `IPAddressDeny=any` 放行代理地址。
- **独立海外主机直连模式**：移除上述代理参数，传入 `--allow-direct-egress`。

宿主机默认监听 `127.0.0.1:18920`。建议在前端部署无状态 TLS 反向代理转发 `/ws`、`/admin` 与 `/api/sync/*`：
- [relay-haproxy.cfg.example](./packages/remote-workspace/scripts/relay-haproxy.cfg.example)
- [relay-nginx.conf.example](./packages/remote-workspace/scripts/relay-nginx.conf.example)
- 临时调试或内网接入可使用 SSH 端口转发脚本 [connect-ssh-tunnel.ps1](./packages/remote-workspace/scripts/connect-ssh-tunnel.ps1)。

### 2. 初始化控制台与创建 API Key

1. 浏览器打开 `https://remote.example.com:52018/admin` 登录管理台（可通过 `--admin-password` 或环境变量 `T3_RW_ADMIN_PASSWORD` 指定管理员密码；未指定时首次启动会在服务日志中输出随机初始密码）。
2. 在 **引擎与登录** 页面为 Codex、Claude Code 或 Antigravity 添加账号并完成无头登录（或导入 Codex `auth.json`），核实引擎就绪状态与 5h/7d 限额探针正常。
3. 在 **API Key** 页面生成 `t3sk_...` 密钥并立即复制保存（服务端仅保存 SHA-256 哈希值）。

### 3. 安装桌面端与初始化本地环境

从 [GitHub Releases](https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition/releases) 下载对应系统的桌面端安装包（Windows `.exe` / macOS `.dmg` / Linux `.AppImage`）并安装。

为确保高速代码检索、HTML 预览截图冷启动与本地 Git 仓库操作正常，建议在终端运行内置环境准备脚本 [scripts/setup-client-env.mjs](./scripts/setup-client-env.mjs)：

```bash
# 只读检查当前终端环境状态
node scripts/setup-client-env.mjs --check

# 预安装与当前版本匹配的 chrome-headless-shell（自动校验 SHA-256，支持代理）
node scripts/setup-client-env.mjs --proxy http://127.0.0.1:7890

# 同时安装 ripgrep（启用高速 rg 检索）并通过 Corepack 启用 pnpm
node scripts/setup-client-env.mjs --install-tools --proxy http://127.0.0.1:7890

# 按指定工作目录局部修复 Windows Git dubious ownership 告警
node scripts/setup-client-env.mjs --workspace D:/Projects --fix-git-safe-dir
```

### 4. 在桌面端配置远程连接

1. 启动 T3 Code 桌面客户端，进入 **设置 → 智能体提供方**。
2. 在顶部 **Remote Workspace Host** 区域填写：
   - **远程宿主机地址**：如 `https://remote.example.com:52018`
   - **访问密钥（API Key）**：步骤 2 创建的 `t3sk_...` 密钥
3. 选择需要远程托管的引擎，点击 **测试并应用到所有引擎** 即可开始使用。

---

## 常见问题

- **提示 `Locked offline until verified egress proxy is configured`**：宿主机默认启用 Fail-Closed 出口保护，未配置有效代理前不会启动受控引擎。单台海外主机直连部署时，请在启动参数中加入 `--allow-direct-egress`。
- **HTML 预览首次调用长时间停留在下载进度**：内置无头浏览器安装包约 128 MB，网络波动可能导致中断。执行 `node scripts/setup-client-env.mjs --proxy <代理地址>` 预装即可消除冷启动等待。
- **Windows 下 Git 提示 `detected dubious ownership`**：执行 `node scripts/setup-client-env.mjs --workspace <代码目录> --fix-git-safe-dir` 添加局部安全目录规则，无需全局关闭校验。
- **跨地域链路的工具调用延迟**：服务端、中转模板与客户端已默认开启 `TCP_NODELAY`、HTTP Keep-Alive、WebSocket 自适应帧压缩与 `/admin` Gzip 预缓存；跨地域单次串行往返仍受物理 RTT 限制，建议在工作流中尽量使用并行工具调用。

---

## 面向开发者

### 依赖要求
- Node.js 24+ 与 `pnpm`（建议通过 Corepack 启用仓库声明版本）。
- 如需从源码编译原生资源监控组件（`t3-resource-monitor`），需安装 Rust 工具链及对应平台 C++ 编译环境（Windows 需安装 Visual Studio Build Tools 与 Spectre 缓解库）。

### 本地开发与验证

```bash
git clone https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition.git
cd T3-Code-Remote-Workspace-Edition
pnpm install

# 启动本地开发环境（Web + Server）或桌面端开发环境
pnpm dev
pnpm dev:desktop

# 运行核心自动化测试与多语言目录校验
node scripts/i18n-check.ts
pnpm --dir apps/server test -- --run src/orchestration-v2/Adapters/RemoteCodexAppServerClient.test.ts src/orchestration-v2/Adapters/RemoteAgyProcess.test.ts src/telemetry/AnalyticsService.test.ts
pnpm --filter @t3tools/web test -- --run src/components/settings/RemoteWorkspaceHostSection.logic.test.ts src/components/settings/CodexSetupSection.logic.test.ts
```

### 自动发版与本地打包

#### GitHub Actions 自动化发版（推荐）
本仓库已配置免私有签名证书的自动化发版工作流 [`.github/workflows/release-remote-fork.yml`](./.github/workflows/release-remote-fork.yml)：
- 推送符合 `v*-remote*` 格式的标签（例如 `v0.1.17-remote.13`），或在 GitHub Actions 页面手动触发 `workflow_dispatch`。
- 工作流将并行构建 Windows x64（`.exe`）、macOS arm64（`.dmg`）、Linux x64（`.AppImage`）桌面端安装包与服务端部署包（`t3-remote-host-*.tar.gz`），并自动发布 GitHub Release。

#### 本地构建 Windows 安装包

```powershell
# 完整本地构建（含 Rust 原生组件）
pnpm run dist:desktop:win:x64

# 复用已构建的 t3-resource-monitor.exe 快速生成 Windows NSIS 安装包
pwsh -File .\scripts\build-win-local.ps1 -Version 0.1.17-remote.13 -ReuseResourceMonitor
```

---

## 许可协议与商标声明

本项目源代码沿用上游仓库的 [MIT License](./LICENSE)。

`T3 Code` 名称、徽标及相关图形商标归 T3 Tools, Inc. 所有。基于本仓库进行二次分发或商业部署时，请遵守上游商标规范，替换应用名称、徽标与图标，并明确标注为非官方社区分支。
