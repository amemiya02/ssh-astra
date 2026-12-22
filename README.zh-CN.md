<div align="center">

<img src="src-tauri/icons/icon-source.png" alt="SSH Astra logo" width="112" height="112">

# SSH Astra

现代、美观的跨平台 SSH / SFTP 客户端，支持 Windows、macOS、Linux。

[![CI](https://img.shields.io/github/actions/workflow/status/amemiya02/ssh-astra/ci.yml?branch=main&label=CI&logo=githubactions&logoColor=white)](https://github.com/amemiya02/ssh-astra/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/amemiya02/ssh-astra?include_prereleases&sort=semver&logo=github)](https://github.com/amemiya02/ssh-astra/releases)
[![License: MIT](https://img.shields.io/github/license/amemiya02/ssh-astra?color=blue)](LICENSE)
![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)
[![Built with Tauri](https://img.shields.io/badge/built%20with-Tauri%202-24C8DB?logo=tauri&logoColor=white)](https://tauri.app)

[English](README.md) · **简体中文**

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/main-light.png">
  <img src="docs/screenshots/hero-dark.png" alt="SSH Astra：Host 列表、终端，以及跟随 cd 的文件面板" width="100%">
</picture>

</div>

## 功能

**连接**

- Host 可放进多级分组并共用分组默认设置，支持标签、备注和搜索。可从 `~/.ssh/config`、CSV、PuTTY、MobaXterm、Xshell、SecureCRT、FinalShell、WindTerm 和 electerm 导入，也可直接粘贴 `ssh` 命令。
- 支持 ssh-agent、私钥（OpenSSH、PEM、PPK）、OpenSSH 用户证书、密码和一次性验证码登录。密码和密钥口令只存在系统钥匙串里，`known_hosts` 与 OpenSSH 共用。
- 可创建 SSH 密钥，并为 Host **设置密钥登录**：应用会添加公钥，确认服务器接受该密钥，再将 Host 切换为用它登录。
- 支持多级跳板机、SOCKS5 和 HTTP 代理、ProxyCommand、端口敲门、agent 转发和 X11 转发（本机需要有 X server，例如 VcXsrv 或 XQuartz）。
- 端口转发支持本地、远程、SOCKS5 和 HTTP CONNECT，可随连接启动，也可在程序首次使用时启动；还会列出服务器正在监听的端口。

**终端**

- 多标签、分屏、多窗口，重启后自动恢复；WebGL 渲染，支持连字和行内图片。
- 断线自动重连。**Durable Terminal** 可让 shell 在 Linux 主机上一直运行，断网或退出应用后仍能接着用。
- **tmux 视图**：`tmux -CC` 的窗口和窗格会变成应用自己的标签和分屏。
- 命令标记会显示每条命令的退出码和耗时；可在命令之间跳转、折叠输出、复制输出或重新运行。
- 历史命令建议、补全、带变量的命令片段、输出触发器，以及同时向多个终端广播输入。要发送的文本含有 `rm -rf` 这类命令时，应用会先询问。

**文件**

- 文件面板跟随终端的 `cd`。双栏 SFTP 标签可比较并同步文件夹。
- 传输队列支持断点续传、限速和冲突规则；含大量小文件的文件夹会打包成一条数据流传输。
- 用你自己的编辑器修改远程文件，保存后自动传回，需要时可用 `sudo`。可预览文本、Markdown、图片和 PDF。
- 服务器没有 SFTP 时也能使用；终端中支持 `trz` / `tsz` 和 `rz` / `sz`。

**其他**

- 资源面板显示 CPU、内存、磁盘、网络、进程、Docker 容器和 NVIDIA 显卡。
- 加密备份，并可通过你自己的文件夹、WebDAV 或 git 仓库同步，无需账号。
- [代理访问](docs/adr/0002-local-agent-access.md)：让本机的 MCP 客户端读取你选定的终端，每条命令和每次文件写入都由你审核。默认关闭。
- ⌘K 命令面板、13 套主题、自定义快捷键、隐藏地址的隐私模式、应用内更新。支持英文、简体中文和繁體中文。

<table>
  <tr>
    <td><img src="docs/screenshots/split-panes.png" alt="分屏"></td>
    <td><img src="docs/screenshots/file-transfers.png" alt="传输队列"></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/port-forwards.png" alt="端口转发"></td>
    <td><img src="docs/screenshots/command-palette.png" alt="命令面板"></td>
  </tr>
</table>

## 终端快捷键

| 操作 | macOS | Windows 和 Linux |
| --- | --- | --- |
| 增大字号 | `⌘+` | `Ctrl++` |
| 减小字号 | `⌘-` | `Ctrl+-` |
| 用滚轮缩放字号 | 按住 Command 或 Control，在终端上滚动 | 按住 Ctrl，在终端上滚动 |

缩放会保存所有终端共用的字号，范围为 8–32 像素。增大字号的快捷键也支持 `=` 键。

### 终端日志

可从标签菜单或命令面板开始或停止记录终端日志。只要标签中有一个分屏正在记录，标签上就会显示标记。在**设置 → 终端**中可选择保存文件夹，也可为每个新开的终端启用自动记录。自动记录默认关闭。

文件以 Host 名称（本地终端为 `Local`）和本地开始时间命名，使用 UTF-8 编码；可在**设置 → 终端**中更改命名、为每行加上时间，以及自动删除旧日志。远程终端重连后继续写入同一文件。日志保留纯文本输出，包括 shell 回显的命令。默认日志保存在 SSH Astra 数据目录下的 `terminal-logs` 文件夹中。

### 终端录制

可从终端右键菜单、标签菜单或命令面板选择**开始终端录制**或**停止终端录制**。只要标签中有终端正在录制，标签上就会显示录制标记。终端日志与录制可同时运行。

`.cast` 文件使用 asciicast v2 格式，保存带时间的终端输出和终端大小变化。录制文件与终端日志使用相同的命名规则和**终端输出文件夹**设置。使用 `asciinema play /path/to/recording.cast` 回放。

### 终端协议支持

SSH Astra 使用 xterm.js 6.0.0。

- **同步刷新（DECSET 2026）**已支持。xterm.js 会积累屏幕重绘请求，等程序复位该模式后一次刷新。如果程序没有复位，xterm.js 会在一秒后恢复刷新。[6.0.0 发布说明](https://github.com/xtermjs/xterm.js/releases/tag/6.0.0) · [6.0.0 渲染服务源码](https://github.com/xtermjs/xterm.js/blob/6.0.0/src/browser/services/RenderService.ts#L320-L352)
- **Kitty 键盘协议**在 6.0.0 中尚不支持。该版本的 CSI 处理器缺少 Kitty 键盘协议协商，键盘编码器使用传统转义序列。[6.0.0 CSI 处理器源码](https://github.com/xtermjs/xterm.js/blob/6.0.0/src/common/InputHandler.ts#L219-L268) · [6.0.0 键盘编码器源码](https://github.com/xtermjs/xterm.js/blob/6.0.0/src/common/input/Keyboard.ts)
- **Terminal 程序通知**支持 iTerm2 的 OSC 9 和 rxvt 的 OSC 777 `notify`。每个 Terminal 每秒最多发送一条。[转义序列格式](https://github.com/wezterm/wezterm/blob/main/docs/escape-sequences.md)

## 命令行

```text
sshastra open <host>                         在已保存的 Host（名称或 id）上打开终端
sshastra connect [user@]address[:port]       连接到某个地址（需先在窗口中确认）
sshastra snippet <snippet> [--host <host>]   运行已保存的命令片段（需先在窗口中确认）
```

`ssh://` 链接会打开同样的确认窗口。参数中不接受密码或命令文本。

## 安装

从 [Releases](https://github.com/amemiya02/ssh-astra/releases) 下载：`.msi`（Windows，x64 或 arm64）、通用 `.dmg`（macOS）、`.AppImage` / `.deb`（Linux，x64 或 arm64）。

> [!NOTE]
> 安装包暂未做代码签名：
> - **macOS**：首次打开请右键点应用 → **打开**。
> - **Windows**：SmartScreen 提示时点 **更多信息 → 仍要运行**。

## 从源码构建

需要 Node.js 22+、pnpm、Rust stable 以及 [Tauri 前置依赖](https://tauri.app/start/prerequisites/)。

```bash
pnpm install
pnpm tauri dev      # 运行
pnpm tauri build    # 打包
```

## 日志与诊断

在**设置 → 诊断**中打开日志文件夹，也可在命令面板执行**打开日志文件夹**。各平台的默认位置如下。

- macOS — `~/Library/Logs/dev.sshastra.app/`
- Linux — `$XDG_DATA_HOME/dev.sshastra.app/logs/`（通常是 `~/.local/share/dev.sshastra.app/logs/`）
- Windows — `%LOCALAPPDATA%\dev.sshastra.app\logs\`

SSH Astra 保留四个应用日志文件，每个最多 1 MiB，以及最近五份 Rust 崩溃报告。日志记录应用启动和版本、SSH 连接与认证步骤、重连、端口转发、传输、远程编辑上传、主机与设置文件错误、更新检查和界面未捕获错误。崩溃报告包含错误类别和源代码位置。本地日志保留主机名称、地址与 SSH 用户名。

诊断日志不包含终端输入和输出、密码、密钥口令、私钥内容、剪贴板内容或原始界面错误消息与堆栈。**复制诊断信息**会复制应用版本、操作系统、架构和脱敏后的日志，其中主机名称、地址和用户名、跳板机、端口转发目标、密钥路径、系统用户名、主目录和 IP 地址均以代号替换。所有日志均保存在本机，SSH Astra 不会上传日志。

## 参与贡献

欢迎提 Issue 和 PR。项目结构与开发约定见 [`CLAUDE.md`](CLAUDE.md)，领域术语见 [`GLOSSARY.md`](GLOSSARY.md)。

在 macOS 上启动 Docker 后运行 `pnpm performance`，即可重跑[性能基线](docs/baseline.md)。

## 许可证

[MIT](LICENSE)
