# 手机远程控制指南（Self-Hosted Remote Control）

通过自建 HTTPS/WSS 中转（支持**纯公网 IP + Let's Encrypt IP 证书**，无需域名，也支持自定义域名），你可以用手机浏览器（PWA）或官方原生 Android / iOS App 远程控制电脑上的 T3 Code 桌面端，并透明接管该电脑连接的所有 **Remote Workspace Host**（Claude Code / Codex / Antigravity）会话。

## 架构说明

```text
手机（Android 原生 App / 手机浏览器 PWA）
  │  HTTPS / WSS（TLS 1.2+，Let's Encrypt IP 证书或域名证书）
  ▼
自建中转服务器（HAProxy / Nginx，例如 :52010 或 :443）
  │  仅回环 127.0.0.1:18799（不暴露明文端口）
  ▼
frpc STCP Visitor ──► frps (:7000) ◄── 本机 PC frpc STCP Client
                                            │
                                            ▼
                                 本机 T3 Code Desktop (127.0.0.1:3773)
                                            │（可选，完全解耦）
                                            ▼
                                 Remote Workspace Host（远程工作空间）
```

- **完全正交**：手机连接的是本机 T3 Code Server 的控制面；本机连接远程工作空间服务器与本地 MCP 桥接不受任何影响。
- **零公网明文暴露**：本机桌面端保持默认 `local-only`（仅监听 `127.0.0.1:3773`），经加密 STCP 隧道连出到中转机，由中转机终结 HTTPS。
- **双层安全防护**：
  - T3 服务端内置 12 位 Base32 一次性配对码（60-bit 熵、5 分钟过期、走 `#token=` fragment 不进日志）、`HttpOnly; SameSite=Lax; Secure` 30 天会话 Cookie、原生 App ES256 DPoP 密钥绑定，以及 `/api/auth/browser-session` 与 `/oauth/token` 内置单调时钟滑动窗口限流（HTTP `429` + `Retry-After`）；
  - 中转层 HAProxy / Nginx 叠加 IP 速率限制与 `Retry-After`。

---

## 第一步：部署中转服务器（Linux VPS）

模板与脚本位于 [`deploy/remote-control/`](../deploy/remote-control/README.md)。

1. **在 VPS 上启动 `frps`**（参考 [`frps.toml.example`](../deploy/remote-control/frps.toml.example)），在云防火墙放行 `frps` 端口（如 `7000`）和 HTTPS 入口端口（如 `52010` 或 `443`）。
2. **准备 TLS 证书与自动续签**：
   - **纯 IP 方案（免域名）**：放行 80 端口（HTTP-01 校验），用 Certbot 申请 Let's Encrypt 短期 IP 证书（约 6 天有效，务必启用自动续签定时器），并在受保护目录合并初始 PEM：
     ```bash
     sudo certbot certonly --standalone --preferred-profile shortlived --ip-address 203.0.113.10
     sudo install -d -m 700 /root/t3-cert-staging
     sudo sh -c 'umask 077 && cat /etc/letsencrypt/live/203.0.113.10/fullchain.pem /etc/letsencrypt/live/203.0.113.10/privkey.pem > /root/t3-cert-staging/public.pem'
     ```
   - **域名方案**：用 Certbot 为域名（如 `t3.example.com`）签发证书后同样在受保护目录合并 `fullchain.pem + privkey.pem`，或直接使用 [`nginx-tls.conf.example`](../deploy/remote-control/nginx-tls.conf.example)。
3. **一键部署 STCP Visitor + HAProxy + Certbot 自动续签重载钩子**（安装完成后清理暂存 PEM）：

```bash
sudo bash deploy/remote-control/scripts/setup-relay-linux.sh \
  --public-port 52010 \
  --tls-pem /root/t3-cert-staging/public.pem \
  --frps-token "<FRPS_AUTH_TOKEN>" \
  --stcp-secret "<STRONG_RANDOM_STCP_SECRET>" \
  --frpc-bin /usr/local/bin/frpc \
  --certbot-lineage-match "203.0.113.10"
sudo rm -rf /root/t3-cert-staging
```

4. **验证自动续签与 deploy hook**：部署脚本会自动安装 `/etc/letsencrypt/renewal-hooks/deploy/t3-remote-control.sh`（续签时重建候选 PEM、用 `openssl` 校验证书未过期且公私钥匹配、通过临时 HAProxy 配置预检后再原子替换并在重载失败时自动回滚），确认 `certbot.timer` 已启用并带 `--run-deploy-hooks` 演练：

```bash
sudo systemctl enable --now certbot.timer
sudo certbot renew --dry-run --run-deploy-hooks
```

> **反向代理硬要求**：无论使用 HAProxy、Nginx 还是 Caddy，都必须原样透传 `Host`（含非标准端口）、设置 `X-Forwarded-Proto: https` 与 `X-Forwarded-Host`，并放行 WebSocket `Upgrade`/`Connection` 与长连接超时，否则原生 App 的 DPoP 校验会返回 `request_mismatch`。

---

## 第二步：在本机启动静默 STCP 隧道

### Windows（静默后台，无需管理员权限）

```powershell
.\deploy\remote-control\scripts\setup-pc-tunnel.ps1 `
  -Action install `
  -ServerAddr "203.0.113.10" `
  -ServerPort 7000 `
  -FrpsToken "<FRPS_AUTH_TOKEN>" `
  -StcpSecret "<STRONG_RANDOM_STCP_SECRET>" `
  -FrpcExePath "C:\path\to\frpc.exe" `
  -AutoStart
```

常用运维命令：

```powershell
.\deploy\remote-control\scripts\setup-pc-tunnel.ps1 -Action status
.\deploy\remote-control\scripts\setup-pc-tunnel.ps1 -Action stop
.\deploy\remote-control\scripts\setup-pc-tunnel.ps1 -Action start
```

### macOS / Linux

```bash
bash deploy/remote-control/scripts/setup-pc-tunnel.sh install \
  --server-addr "203.0.113.10" \
  --server-port 7000 \
  --frps-token "<FRPS_AUTH_TOKEN>" \
  --stcp-secret "<STRONG_RANDOM_STCP_SECRET>"
```

---

## 第三步：在 T3 桌面端登记远程控制入口

1. 打开电脑上的 T3 Code 桌面端（保持默认 `local-only` 即可，无需开启局域网访问），进入 **设置 → 共享与访问（Settings → Sharing & access）**。
2. 在 **自建远程控制入口（Self-hosted remote relay）** 输入你的公网 **HTTPS** 地址（例如 `https://203.0.113.10:52010` 或 `https://t3.example.com`），点击 **保存**（即时生效，无需重启桌面端；支持逗号分隔多个备选入口）。
3. 在下方 **已授权客户端（Authorized clients）** 点击创建一次性配对链接 / 二维码。
   - 生成的二维码与链接直接指向 `https://<你的地址>/pair#token=<配对码>`，**不经由 `app.t3.codes`**，同时兼容自托管手机浏览器 PWA 与原生移动 App。

---

## 第四步：手机端连接方式

### 方式 A：Android 原生安装包（推荐日常使用）

1. 在 Android 手机安装 T3 Code Android APK（协议版本 `ORCHESTRATION_PROTOCOL_VERSION = 2`）。
2. 打开 App → **Add environment / 添加连接** → 直接扫描桌面端二维码，或手动填入**带 `https://` 前缀的完整地址**（如 `https://203.0.113.10:52010`，省略协议时原生 App 会把纯 IP 默认按 HTTP 处理）和 12 位一次性配对码，即可完成 DPoP 绑定。
3. 支持查看全部线程、实时流式回复、工具审批卡片、中途引导/中断、终端、Git Diff 与图片附件。

### 方式 B：手机浏览器自托管 PWA（无需安装、完整保留二开定制界面）

1. 手机浏览器直接扫码或访问 `https://<你的地址>`。
2. 粘贴桌面端生成的一次性配对码完成登录（会话 Cookie 有效期 30 天）。
3. 在浏览器菜单中选择 **添加到主屏幕**，即可获得全屏独立 App 体验，且完整保留远程工作空间、三引擎额度面板与定制设置。

---

## 常见问题

- **电脑关掉窗口后手机断连**：桌面端关闭最后一个窗口会停止内嵌服务。远程控制期间请保持桌面端最小化运行（不要退出进程），或使用 `t3 up` 后台服务模式。
- **如何踢掉已配对的手机**：随时在桌面端 **设置 → 共享与访问 → 已授权客户端** 撤销单个或全部其他设备。
- **默认端口 3773 已被其他程序占用**：不要把 `T3CODE_PORT` 强行设为被占用的端口；请改选一个本机空闲端口（例如 `T3CODE_PORT=3783`），并同步把本机隧道脚本的 `-LocalPort`（Windows）或 `--local-port`（macOS/Linux）改成同一个端口。
