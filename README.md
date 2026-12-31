<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/hero-light.svg" />
    <img src="./docs/assets/hero-light.svg" width="100%" alt="T3 Code · Remote Workspace Edition" />
  </picture>
</p>

<p align="center">
  <strong>在本地桌面统一管理远程 Claude Code、Codex 与 Antigravity 工作空间。</strong>
</p>

<p align="center">
  <a href="https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition/releases/tag/v0.1.17-remote.20">
    <img src="https://img.shields.io/badge/Release-v0.1.17--remote.20-blue?style=flat-square" alt="Release" />
  </a>
  <a href="https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition/actions/workflows/release-remote-fork.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/fluxaster/T3-Code-Remote-Workspace-Edition/release-remote-fork.yml?style=flat-square&label=Release%20Build" alt="Release Build" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="MIT License" />
  </a>
  <img src="https://img.shields.io/badge/Platform-Windows%20%2F%20macOS%20%2F%20Linux-64748b?style=flat-square" alt="Windows / macOS / Linux" />
  <img src="https://img.shields.io/badge/Engines-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Antigravity-64748b?style=flat-square" alt="Supported Engines" />
</p>

<p align="center">
  <a href="https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition/releases"><strong>下载安装包</strong></a>
  &nbsp;·&nbsp;
  <a href="./docs/REMOTE_USER_GUIDE.md">完整使用教程</a>
  &nbsp;·&nbsp;
  <a href="./docs/REMOTE_CONTROL_GUIDE.md">手机远程控制</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition/releases/tag/v0.1.17-remote.20">更新日志</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition/issues">问题反馈</a>
</p>

<p align="center"><img src="./docs/assets/readme-showcase.webp" width="100%" alt="T3 Code Remote Workspace Edition 界面动态演示" /></p>

## 功能概览

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/card-limits.webp" width="100%" alt="三引擎订阅额度与重置倒计时" />
      <br />
      <strong>订阅额度，随时可见</strong>
      <p>左下角额度环与右侧详情统一呈现三引擎用量，折叠后仍可查看重置倒计时。支持多账号隔离、24 小时闲置零轮询与 15 秒自动恢复。</p>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/card-workspace.webp" width="100%" alt="多项目与多会话桌面工作台" />
      <br />
      <strong>多会话桌面工作台</strong>
      <p>在侧边栏管理项目、附属子会话与投递回执，通过 <code>Ctrl+;</code> 随时开启侧聊。支持 1M 上下文，压缩后自动重注 5 个文件。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/card-admin.webp" width="100%" alt="远程服务 Web 管理台" />
      <br />
      <strong>自托管 Web 管理台</strong>
      <p>通过 <code>/admin</code> 管理多端密钥、独立账号、IP 策略及用量与缓存分析导出。支持团队共享 Skills、MCP 与云端快照。</p>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/card-voice.webp" width="100%" alt="远程工具与语音交互" />
      <br />
      <strong>远程工具与可选语音</strong>
      <p>支持核心工具热加载、MCP Tasks 异步等待及不开放远程代码执行的本地钩子。可选本地语音转写与豆包 TTS 3.0 朗读。</p>
    </td>
  </tr>
</table>

## 系统架构

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/arch-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/arch-light.svg" />
    <img src="./docs/assets/arch-light.svg" width="100%" alt="Remote Workspace Edition 系统架构" />
  </picture>
</p>

## 快速开始

**1. 部署远程服务**  
按照[部署教程](./docs/REMOTE_USER_GUIDE.md)在服务器上启动服务，配置所需的 AI 引擎，并生成访问密钥。

**2. 安装桌面客户端**  
前往 [Releases](https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition/releases)，下载对应操作系统的安装包。

**3. 连接工作空间**  
在客户端填写服务地址（如 `remote.example.com:52018`）与访问密钥（`t3sk_...`），连接后即可创建远程会话。

> 服务端部署、引擎认证、网络配置及日常操作详见[完整使用教程](./docs/REMOTE_USER_GUIDE.md)。

## 更多信息

<details>
<summary><strong>核心特性速览</strong></summary>

<br />

| 模块         | 特性                                                        |
| ------------ | ----------------------------------------------------------- |
| AI 引擎      | Claude Code、Codex、Antigravity                             |
| 远程连接     | 自托管服务、访问密钥认证、多端共享                          |
| 额度管理     | 三引擎额度快览、详情面板、行内重置倒计时                    |
| 轮询策略     | 24 小时闲置零轮询、15 秒自动恢复                            |
| 工作空间     | 多项目管理、多会话切换、附属子会话                          |
| 会话协作     | 消息投递回执、独立侧聊、`Ctrl+;` 快捷键                     |
| 上下文管理   | 1M 上下文支持、压缩后 5 文件自动重注                        |
| 账号管理     | 多账号隔离、访问密钥管理、IP 策略                           |
| 用量分析     | 多维用量统计、缓存分析、数据导出                            |
| 团队资源     | 共享 Skills、共享 MCP、云端快照                             |
| 工具调用     | 核心工具热加载、MCP Tasks 异步等待                          |
| 本地钩子     | 本地执行，不向远程服务开放任意代码执行                      |
| 语音交互     | 可选本地语音转写、豆包 TTS 3.0 朗读                         |
| 手机远程控制 | 自建 IP/域名 HTTPS 中转、原生 App 与自托管 PWA 直连扫码配对 |
| 桌面平台     | Windows、macOS、Linux                                       |

</details>

<details>
<summary><strong>从源码开发与发版</strong></summary>

<br />

克隆仓库：

```bash
git clone https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition.git
cd T3-Code-Remote-Workspace-Edition
```

开发环境、依赖安装、服务端启动与客户端构建参见：

- [完整使用教程](./docs/REMOTE_USER_GUIDE.md)
- [项目构建脚本](./package.json)
- [Release 构建工作流](./.github/workflows/release-remote-fork.yml)

查看构建脚本及发版工作流：

```bash
cat package.json
cat .github/workflows/release-remote-fork.yml
```

发行包及对应构建记录可在 [Releases](https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition/releases) 与 [GitHub Actions](https://github.com/fluxaster/T3-Code-Remote-Workspace-Edition/actions/workflows/release-remote-fork.yml) 中查看。

</details>

## 许可证与声明

本项目基于 [pingdotgg/t3code](https://github.com/pingdotgg/t3code) 开发，是独立维护的非官方社区分支。  
项目采用 [MIT License](./LICENSE)，保留上游项目的版权与许可声明。  
T3 Code、Claude Code、Codex、Antigravity 及相关商标归各自权利人所有。  
本项目不代表上述产品的官方团队，亦不暗示任何官方授权或合作关系。
