<div align="center">

# codex-cu-bridge

**零依赖 CLI + MCP 桥接工具：通过 `codex app-server` 直接复用本机 OpenAI Codex 原生 macOS Sky Computer Use 引擎（`cua_repl`）。**

让 **T3 Code**、**Antigravity**、**Claude Code**、**Cursor** 或任意支持 Shell / MCP 的 Agent 都能调用后台 macOS 桌面操控能力——**零 Codex Token 消耗**，内置热更新 App 白名单与状态栏粉点双链路回收。

<p>
  <img alt="Version" src="https://img.shields.io/badge/version-0.5.1-2563eb?style=flat-square" />
  <img alt="Platform" src="https://img.shields.io/badge/platform-macOS-111827?style=flat-square&logo=apple&logoColor=white" />
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D18-16a34a?style=flat-square&logo=nodedotjs&logoColor=white" />
  <img alt="Dependencies" src="https://img.shields.io/badge/npm%20%E4%BE%9D%E8%B5%96-0-0d9488?style=flat-square" />
  <img alt="Codex Tokens" src="https://img.shields.io/badge/Codex%20Token-0-7c3aed?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-475569?style=flat-square" />
</p>

<p>
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="#核心特性">核心特性</a> ·
  <a href="#架构概览">架构概览</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#使用指南">使用指南</a> ·
  <a href="#基准实测">基准实测</a> ·
  <a href="#同类对比">同类对比</a>
</p>

</div>

---

## 核心特性

OpenAI Codex / ChatGPT 桌面端在 macOS 上内置了一套性能极佳的 Computer Use 运行时（`cua_repl` + `SkyComputerUseService`），支持读取辅助功能树、Retina 截屏，并在常驻 JavaScript REPL 中把多步点击、输入与筛选合并为单次调用。

`codex-cu-bridge` 仅通过**本机官方公开协议**（`codex app-server` 的 `mcpServer/tool/call` 与 `SkyComputerUseClient turn-ended`）暴露该能力，全程跳过大模型回合：

| 核心能力 | 实际收益 |
| :--- | :--- |
| **零 Codex Token 消耗** | 在临时 `codex app-server` thread 上直调 `cua_repl.js`，注入禁用 `model_provider` 与零 Token 熔断器（拦截任何意外 `turn/`/`item/` 活动）。 |
| **单文件零 npm 依赖** | 核心仅一个 Node.js ESM 文件（[`src/bridge.mjs`](./src/bridge.mjs)）+ 可选轻量 Swift 辅助工具（[`native/sky-menu-inspector.swift`](./native/sky-menu-inspector.swift)，支持 Vision OCR 与 Touch ID）。 |
| **~200–350 ms 热调用延迟** | 常驻 Unix-socket Daemon 以**隔离空 `CODEX_HOME` + 清洗环境变量**启动 `cua_repl`，保持 `globalThis` / `cuaExt` 句柄，单条/累计 `>32KB` 或 `800` 行文本自动落盘，自动去重首帧 `get_app_state` 并正确透传 `120s` MCP `timeout_ms` 至 `node_repl`。 |
| **Touch ID 加固本地白名单** | 拦截 `mcpServer/elicitation/request` 获取精确 `bundleId`，热加载 `allowlist.json`，支持 **`allow auth on` 开启 Touch ID 硬件鉴权**，未授权安全取消且不污染 `touchedApps`。 |
| **双链路 + Hook 生命周期回收** | `end` 前先 `drain` 在途调用避免光标回弹，支持 `install.sh --hooks` 自动注册 Antigravity / Claude Code `Stop` Hook，并提供 [`cua-driver`](https://github.com/trycua/cua) `release` UI 兜底。 |
| **内置 `cuaExt` 与评测集** | 内置 `cuaExt.queryAX` / `findIndex` / `waitFor` / `wait` 及 Unicode 安全 `typeSafe`、`doctor` 体检（含 OpenAI Team ID `codesign` 校验）、[`SKILL.md`](./skills/codex-cu-bridge/SKILL.md) 与 [`macOS-CU-Mini6`](./eval/README.md)。 |

> [!NOTE]
> 本仓库**不包含任何 OpenAI 闭源二进制文件**，仅调用你本机已安装的 `codex app-server` 与 `SkyComputerUseClient` 官方接口。

---

## 架构概览

```mermaid
flowchart TB
  Agent["任意 Agent（T3 Code / Antigravity / Claude Code / Cursor / 终端）"]
  CLI["CLI：codex-cu-bridge js | end | release | allow | status"]
  MCP["MCP：codex-cu-bridge mcp（7 工具，默认 save_images_only=true）"]
  Daemon["codex-cu-bridge Daemon（Unix Socket，空闲 3 分钟退出）"]
  AppServer["codex app-server（ephemeral thread，仅启 cua_repl，0 Token）"]
  Sky["ChatGPT cua_node -> SkyComputerUseService（macOS AX + 截屏）"]
  Policy["~/.config/codex-cu-bridge/allowlist.json（热更新）"]
  Cleanup1["原生清理：cua_repl.turn_ended + SkyComputerUseClient"]
  Cleanup2["UI 兜底（release）：sky-menu-inspector（Vision OCR）+ cua-driver"]

  Agent --> CLI
  Agent --> MCP
  CLI --> Daemon
  MCP --> Daemon
  Daemon -->|JSON-RPC stdio| AppServer
  AppServer -->|mcpServer/tool/call| Sky
  Daemon -.->|审批拦截| Policy
  Daemon -.->|end / stop / 空闲 20s| Cleanup1
  CLI -.->|可选兜底| Cleanup2
```

---

## 快速开始

### 前置条件

- **macOS**，已安装 **Node.js >= 18**
- 已安装 **Codex CLI**（`PATH` 中的 `codex`，或 `/Applications/ChatGPT.app` 内置的 `codex`）
- 本机已通过 **ChatGPT / Codex 桌面端启用过一次 Computer Use**（确保 `/Applications/ChatGPT.app/Contents/Resources/cua_node/` 与 `~/.codex/computer-use/Codex Computer Use.app` 已获得辅助功能与屏幕录制权限）
- *（可选，仅 `codex-cu-bridge release` UI 兜底需要）*：Xcode Command Line Tools（`swiftc`）与 [`cua-driver`](https://github.com/trycua/cua)

### 安装

```bash
git clone https://github.com/DASungta/codex-cu-bridge.git
cd codex-cu-bridge

# 安装 CLI 启动器（~/.local/bin/codex-cu-bridge）并预编译原生菜单检测工具
./install.sh

# 可选：同时将 Agent Skill 软链到本机已有的 ~/.gemini / ~/.cursor / ~/.claude / ~/.agents 目录
./install.sh --skills

# 可选：同时向 Antigravity / Claude Code 注册回合结束自动清理 Hook（自动生成 .bak 备份）
./install.sh --hooks
```

确认 `~/.local/bin` 已加入 `PATH`，随后执行体检与状态检测：

```bash
codex-cu-bridge doctor
codex-cu-bridge status
```

<details>
<summary><strong>MCP 配置示例（Antigravity / Cursor / Claude Code）</strong></summary>

在客户端 MCP 配置文件（如 `~/.gemini/config/mcp_config.json` 或 `~/.cursor/mcp.json`）中添加：

```json
{
  "mcpServers": {
    "codex-cu": {
      "command": "/Users/<你的用户名>/.local/bin/codex-cu-bridge",
      "args": ["mcp"]
    }
  }
}
```

MCP Server 提供 7 个轻量工具：`js`、`end_turn`、`release`、`js_reset`、`allowlist`、`status`、`doctor`。

</details>

> [!TIP]
> **宿主自适应路由**：在 **Codex / Claude Code / Cursor / 终端** 下优先使用 CLI（`codex-cu-bridge js ...`，~200–350 ms）；在 **Antigravity 独立端及 T3 Antigravity ACP**（`run_command` 超过 `10s` 会强制切后台）下，对预计耗时 `>6s` 的多步 GUI 批处理请调用 **`codex-cu` MCP `js` 工具**（默认 `timeout_ms: 120000`、`save_images_only: true`），彻底消除 `10s` 异步截断。

---

## 使用指南

### 1. 执行 `cua_repl` JavaScript（推荐多步合批）

将应用发现、循环筛选、点击输入与最终 `getAXState()` 合并为**单次**调用：

```bash
# 列出当前运行中的 macOS 应用
codex-cu-bridge js 'const apps = await cua.listApps({emit:false}); nodeRepl.write(JSON.stringify(apps.filter(a=>a.isRunning).map(a=>({name:a.displayName,id:a.id}))));'

# 跨调用保持 App 句柄（使用 globalThis 或 var）
codex-cu-bridge js --title "Inspect Calculator" - <<'JS'
globalThis.calc = await cua.getApp("com.apple.calculator");
const ax = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });
nodeRepl.write(cuaExt.queryAX(ax, "1|2|3|清除"));
JS
```

单条或累计超过 32 KB / 800 行的文本输出会自动落盘至 `~/Library/Caches/codex-cu-bridge/outputs/` 并仅返回头尾预览（传入 `--full-output` / `full_output: true` 可关闭）。`js` 运行时内置 `globalThis.cuaExt`：`queryAX(ax, query)`、`findIndex(ax, matcher)`、`await waitFor(app, matcher, opts)`、`await wait(ms)` 及 `await typeSafe(app, text)`（非 ASCII 片段自动走 `paste()`，规避 `openai/codex#27494` 吞字缺陷）。此外，针对 macOS 26 TextEdit 正文编辑，`SKILL.md` 默认采用 `click(tvIdx) + paste(...)` 以避开 AX `setValue` 引发的 `_NSDocumentSerializationSemaphore` 死锁。

### 2. 本地 App 白名单管控

配置位于 `~/.config/codex-cu-bridge/allowlist.json`（权限 `0600`），修改即时热生效：

```bash
codex-cu-bridge allow list
codex-cu-bridge allow add "com.apple.Notes"
codex-cu-bridge allow add "com.t3tools.*"     # 支持通配符
codex-cu-bridge allow remove "com.apple.Notes"
codex-cu-bridge allow deny "com.apple.systempreferences"
codex-cu-bridge allow mode allowlist          # allowlist | ask | allow-all
codex-cu-bridge allow auth on                 # 开启 Touch ID / 系统密码保护白名单修改
```

未在白名单中或命中黑名单的应用会被安全**取消**（不会永久拒绝），并返回精确的应用名与 `bundleId` 提示 `[APPROVAL_REQUIRED]`，方便 Agent 先向用户确认。

### 3. 会话生命周期与清理

```bash
codex-cu-bridge end                  # 先 drain 在途调用，再触发 cua_repl.turn_ended + SkyComputerUseClient
codex-cu-bridge release              # 消掉状态栏粉点与悬浮光标（优先官方通知，必要时走 UI 兜底）
codex-cu-bridge release Finder       # 仅精准释放指定 App，不误伤其他并行会话
codex-cu-bridge release --dry-run    # 仅探测当前挂着的 Stop Using 列表，不执行点击
codex-cu-bridge release --all        # 释放全部挂着的 Stop Using 项
codex-cu-bridge doctor [--json]      # 一键诊断 ChatGPT、Codex CLI、OpenAI 签名、Sky 服务与清理工具
codex-cu-bridge reset                # 重置 cua_repl 的 JS 变量绑定
codex-cu-bridge status               # 查看 daemon、隔离模式、touchedApps 及白名单状态
codex-cu-bridge docs                 # 输出本地缓存的完整 cua_repl API 文档
codex-cu-bridge stop                 # 结束当前 turn 并停止后台 daemon
```

<details>
<summary><strong>常用环境变量</strong></summary>

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CODEX_HOME` | `~/.codex` | Codex 配置目录 |
| `CODEX_CU_CODEX_BIN` | 自动探测 | 自定义 `codex` 可执行文件路径 |
| `CODEX_CU_TURN_IDLE_SEC` | `20` | 空闲多少秒后自动发送 `turn_ended` |
| `CODEX_CU_IDLE_TIMEOUT_SEC` | `180` | 空闲多少秒后后台 daemon 自动退出 |
| `CUA_DRIVER_BIN` | 自动探测 | `release` UI 兜底使用的 `cua-driver` 路径 |

</details>

---

## 宿主粉点清理兼容性（`NSAppleEventsUsageDescription`）

官方 `SkyComputerUseClient turn-ended` 底层通过 Apple Events（`kTCCServiceAppleEvents`）连接 `SkyComputerUseService` 完成清理：

| 宿主环境 | 原生 `end` / 20s 空闲清理 | 推荐清理方式 |
| :--- | :---: | :--- |
| **T3 Code**、**Cursor**、**终端 / iTerm2** | 无感自动生效（`skyNotify.ok: true`） | `codex-cu-bridge end`（首次点击一次 macOS 自动化授权即可） |
| **独立版 Antigravity.app** *（未声明 `NSAppleEventsUsageDescription`）* | `tccd` 静默拒绝 | `codex-cu-bridge release`（Vision OCR + `cua-driver` 精准兜底） |

---

## 基准实测

项目内置 [`macOS-CU-Mini6`](./eval/README.md) 最小评测集（筛选自 **[macOSWorld](https://github.com/showlab/macosworld)**、**[MacAgentBench](https://github.com/JetAstra/MacAgentBench)** 与 **[OS-Harm](https://github.com/tml-epfl/os-harm)**），覆盖计算器科学模式、TextEdit 原生保存面板、Finder `xattr` 颜色标签、Preview 双页 PDF 视觉定位与旋转、跨应用联动及安全拦截/粉点回收。

```bash
npm run check                  # 语法检查（bridge + 评测脚本）
npm test                       # 单元测试（白名单 / touchedApps 一致性校验）
npm run eval                   # 运行自动化端到端回归（自动建沙盒、校验并清理）
node eval/mini6.mjs prompts    # 导出盲测提示词，用于横向评测不同大模型驱动效果
```

### 实测数据（`macOS-CU-Mini6` · `v0.5.1` · 60Hz 实体屏 · macOS 简体中文）

| 指标 | 自动化 (`v0.5.1`) | T3 子智能体 `Neon Medium` | T3 子智能体 `Neon XHigh` | 独立 `Antigravity.app` `Neon 中等` | 独立 `Antigravity.app` `Neon 极高` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **确定性校验通过率** | **6 / 6** | **6 / 6** | **6 / 6** | **6 / 6** | **6 / 6** |
| **首次一次通过率** | **6 / 6** | 3 / 6 (50%) | **4 / 6 (67%)** | **4 / 6 (67%)** | **4 / 6 (67%)** |
| **10s 切后台截断次数** | **0** | **0** *(原为 6)* | **0** | **0** | **0** |
| **活跃总耗时 (Full Active)** | **38.5 s** *(较 `v0.5.0` 快 35.9%)* | **6m 05s (365.2 s)** *(连续运行段)* | **10m 44s (644.4 s)** | **6m 39s (399.0 s)** | **10m 02s (602.0 s)** |
| **任务累计耗时 (T1–T6)** | **38.5 s** | ~4m 28s (~268.0 s) | **2m 56s (175.8 s)** | 3m 41s (221.0 s) | 4m 03s (243.0 s) |
| **核心 GUI 耗时 (T1–T5)** | **38.1 s** | ~4m 04s (~244.0 s) | **2m 36s (155.7 s)** | **2m 17s (137.0 s)** | 3m 30s (210.0 s) |
| **Bridge 调用数 (T1–T6 / T1–T5)** | **9 / 5** | 17 / 14 | **13 / 10** | 17 / 8 | **13 / 10** |
| **白名单拦截延迟 (`denied` / `unlisted`)** | **76.7 / 76.2 ms** | 3 / 2 ms | 51 / 2 ms | 3 / 2 ms | 90 / 4 ms |
| **宿主端 `end`（`skyNotify`）** | **180.4 ms (`113 ms`)** | 185.9 ms (`116 ms`) | **175.3 ms (`106 ms`)** | 1,020 ms (`ok: false` TCC) | 1,021 ms (`ok: false` TCC) |

`v0.5.1` vs `v0.5.0` / `v0.4.1` 活跃时间对比、`GPT-6.1 Terra` 基准及逐项耗时拆解见 [`eval/README.md`](./eval/README.md)。

---

## 已知限制

> [!IMPORTANT]
> - **仅支持 macOS 原生应用界面（`cua.getApp(...)`）**：Codex 内置浏览器插件（`cua.getTab` / `@oai/browser-desktop`）需要真实 Codex 模型 turn 验证，通过 `mcpServer/tool/call` 无法调用；网页自动化建议直接使用 Playwright 或 Chrome DevTools MCP。
> - **仅支持 macOS**：依赖 macOS `SkyComputerUseService`、辅助功能 API 与 CoreGraphics / Vision 能力。

---

## 同类对比

| 项目 | 体积与依赖 | 通信方式 | 浏览器支持 | 安全管控与清理 |
| :--- | :--- | :--- | :---: | :--- |
| **[amontlabs/lcu](https://github.com/amontlabs/lcu)** | 完整解耦套件 | 自定义 Broker + 扩展 | 支持（Chrome 扩展） | Touch ID 审批 + Claude Code 原生审批面板 |
| **[tmustier/codex-computer-use-mcp](https://github.com/tmustier/codex-computer-use-mcp)** | MCP + Pi 适配器 | Computer Use Broker | 支持 | Broker 管理 |
| **`codex-cu-bridge`** *（本仓库）* | **单文件 ESM、0 npm 依赖** | **官方 `codex app-server` JSON-RPC（隔离模式）** | 仅原生应用 | **热更新白名单 + Touch ID `allow auth` + 双链路/Hook 清理 + `doctor` + Mini6 评测集** |

---

## 仓库结构

```text
codex-cu-bridge/
├── src/bridge.mjs                    # 核心 CLI、Unix-socket Daemon、MCP Server 与白名单引擎
├── native/sky-menu-inspector.swift   # 可选 Retina Vision OCR 辅助工具（用于菜单栏精准释放）
├── skills/codex-cu-bridge/SKILL.md   # 开箱即用 Agent Skill 与 Sky JS API 速查表
├── eval/                             # macOS-CU-Mini6 评测脚本、确定性校验器与文档
├── test/                             # 零依赖 node:test 单元测试
└── install.sh                        # 安装脚本（~/.local/bin/codex-cu-bridge 与 Skill 软链）
```

## 开源协议

[MIT](./LICENSE)
