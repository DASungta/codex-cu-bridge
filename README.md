<div align="center">

# codex-cu-bridge

**零依赖 CLI + MCP 桥接工具：通过 `codex app-server` 直接复用本机 OpenAI Codex 原生 macOS Sky Computer Use 引擎（`cua_repl`）。**

让 **Antigravity**、**T3 Code**、**Claude Code**、**Cursor**、**Paseo**、**Orca** 或任意支持 Shell / MCP 的 Agent 都能调用后台 macOS 桌面操控能力——**零 Codex Token 消耗**，内置 Touch ID 加固白名单与状态栏粉点双链路回收。

<p>
  <img alt="Version" src="https://img.shields.io/badge/version-0.5.1-2563eb?style=flat-square" />
  <img alt="Platform" src="https://img.shields.io/badge/platform-macOS-111827?style=flat-square&logo=apple&logoColor=white" />
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D18-16a34a?style=flat-square&logo=nodedotjs&logoColor=white" />
  <img alt="Dependencies" src="https://img.shields.io/badge/npm%20%E4%BE%9D%E8%B5%96-0-0d9488?style=flat-square" />
  <img alt="Codex Tokens" src="https://img.shields.io/badge/Codex%20Token-0-7c3aed?style=flat-square" />
  <img alt="Tests" src="https://img.shields.io/badge/%E5%8D%95%E5%85%83%E6%B5%8B%E8%AF%95-33%20passing-16a34a?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-475569?style=flat-square" />
</p>

<p>
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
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

`codex-cu-bridge` 仅通过**本机官方公开接口**（`codex app-server` 的 `mcpServer/tool/call` 与 macOS Accessibility `AXExtrasMenuBar` 清理）暴露该能力，全程跳过 Codex 模型回合：

| 核心能力 | 实际收益 |
| :--- | :--- |
| **零 Codex Token 消耗** | 在临时 `codex app-server` thread 上直调 `cua_repl.js`，注入禁用 `model_provider` 与零 Token 熔断器（拦截任何意外 `turn/` 或 `item/` 活动）。 |
| **单文件零 npm 依赖** | 核心仅一个 Node.js ESM 文件（[`src/bridge.mjs`](./src/bridge.mjs)）+ 轻量原生 Swift 辅助工具（[`native/sky-menu-inspector.swift`](./native/sky-menu-inspector.swift)，负责静默 `AXExtrasMenuBar` 粉点清理、Vision OCR 兜底与 Touch ID 认证）。 |
| **高隔离热 Daemon + 同步 MCP** | 常驻 Unix-socket Daemon（CLI 热调用 **~200–350 ms**）以隔离空 `CODEX_HOME`、清洗环境变量、每轮 UUID `turnId` 与结构化 `x-codex-turn-metadata` 启动 `cua_repl`（完整兼容 `codex-cli 0.173+` MCP MRTR 10 轮上限及 ChatGPT.app 内置 `0.171`）；MCP `js` 同步阻塞等待最高 `120 s`，彻底消除 10s Shell 切后台截断。 |
| **内置 `cuaExt` 与输出防护** | 预置 `cuaExt`（`queryAX`、`findIndex`、`waitFor`、`wait`、`typeSafe`），Proxy 安全引导（兼容 `unified-computer-use 26.1201+` / `@oai/sky >= 0.8.1` 的只读透传 `Proxy` 及旧版可变 `cua.computer`），截图默认落盘、`>32 KB` / `>800` 行文本自动溢出保存，并随仓附带 [`SKILL.md`](./skills/codex-cu-bridge/SKILL.md) 实战避坑指南。 |
| **Touch ID 加固本地白名单与实时撤销** | 拦截 `mcpServer/elicitation/request` 获取精确 `bundleId`，热加载 `~/.config/codex-cu-bridge/allowlist.json`，支持 **`allow auth on` 开启 Touch ID / 密码保护**；策略变更时自动向运行中的 Daemon 同步撤销会话授权缓存（含策略漂移降级、在途/超时 RPC 隔离及 `stop` 有界等待核验），全链路 fail-closed，未授权安全取消并提示 `[APPROVAL_REQUIRED]`。 |
| **可核验静默粉点回收** | `end` 先 `drain` 在途调用，再通过 `AXExtrasMenuBar -> Computer Use -> Stop Using <App>` 静默 `AXPress`（零鼠标移动、自动等待菜单异步同步并核验 `Software Cursor` 归零），支持 `install.sh --hooks` 注册 `Stop` Hook，无辅助功能权限时自动回退至 [`cua-driver`](https://github.com/trycua/cua)。 |

> [!NOTE]
> 本仓库**不包含任何 OpenAI 闭源二进制文件**，仅调用你本机已安装的 `codex app-server` 官方接口与标准 macOS Accessibility API。

---

## 架构概览

```mermaid
flowchart TB
  Agent["任意 Agent（Antigravity / T3 Code / Claude Code / Cursor / Paseo / Orca / 终端）"]
  CLI["CLI：codex-cu-bridge js | end | release | allow | doctor | hook"]
  MCP["MCP：codex-cu-bridge mcp（7 工具，默认 save_images_only=true）"]
  Daemon["codex-cu-bridge Daemon（Unix Socket，空闲 3 分钟退出）"]
  AppServer["codex app-server（ephemeral thread，隔离 CODEX_HOME，0 Token）"]
  Sky["ChatGPT cua_node -> SkyComputerUseService（macOS AX + 截屏）"]
  Policy["~/.config/codex-cu-bridge/allowlist.json（热更新）"]
  Cleanup1["静默 AX 清理：sky-menu-inspector（AXExtrasMenuBar AXPress）"]
  Cleanup2["UI 兜底（release）：Vision OCR + cua-driver"]

  Agent --> CLI
  Agent --> MCP
  CLI --> Daemon
  MCP --> Daemon
  Daemon -->|JSON-RPC stdio| AppServer
  AppServer -->|mcpServer/tool/call| Sky
  Daemon -.->|审批拦截| Policy
  Daemon -.->|end / hook stop / 空闲 20s| Cleanup1
  CLI -.->|可选兜底| Cleanup2
```

---

## 快速开始

### 前置条件

- **macOS**，已安装 **Node.js >= 18**
- 已安装 **Codex CLI**（`PATH` 中的 `codex`（支持 `0.173+` MRTR 协议），或 `/Applications/ChatGPT.app` 内置的 `0.171` 版本）
- 本机已通过 **ChatGPT / Codex 桌面端启用过一次 Computer Use**（确保 `/Applications/ChatGPT.app/Contents/Resources/cua_node/` 与 `~/.codex/computer-use/Codex Computer Use.app` 已获得辅助功能与屏幕录制权限）
- **Xcode Command Line Tools（`swiftc`）** 及宿主应用（终端、T3 Code、Cursor 或 Antigravity）的 **macOS 辅助功能权限**，用于编译和运行 `sky-menu-inspector`，完成静默 `AXExtrasMenuBar` 粉点清理与 Touch ID 校验
- *（可选，仅无辅助功能权限的 UI 兜底需要）*：[`cua-driver`](https://github.com/trycua/cua)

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

### MCP Server 配置

在客户端 MCP 配置文件（如 `~/.gemini/config/mcp_config.json`、`~/.cursor/mcp.json`、Claude Code 或 T3 Code）中添加：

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

| MCP 工具 | 关键参数 | 用途 |
| :--- | :--- | :--- |
| **`js`** | `code`、`title`、`include_docs` (`false`)、`save_images_only` (`true`)、`full_output` (`false`)、`timeout_ms` (`120000`) | 在常驻 `cua_repl` 中合批执行 JS（保留 `globalThis` 与 `cuaExt`）。 |
| **`end_turn`** | — | 结束 `cua_repl` 回合并通过 `AXExtrasMenuBar` 静默回收本会话触达应用的粉点与悬浮光标（核验 `pinkDotCleared`，保留 JS 变量绑定）。 |
| **`release`** | `apps`、`all` (`false`)、`dry_run` (`false`) | 消除 macOS 状态栏粉点与悬浮光标（优先静默 AX 回收，必要时走 `cua-driver` 兜底）。 |
| **`js_reset`** | — | 重置 `cua_repl` 的 JS 绑定，不关闭已打开的原生应用。 |
| **`allowlist`** | — | 只读查看当前 `allowlist.json` 策略（修改请走 CLI `allow` 命令）。 |
| **`status`** | `ensure_started` (`false`) | 查询 Daemon 状态、`isolationMode`、`touchedApps` 与白名单拦截记录。 |
| **`doctor`** | — | 诊断 ChatGPT、Codex CLI、OpenAI 签名、Sky 服务与清理辅助工具是否就绪。 |

> [!TIP]
> **宿主自适应路由**：在 **Codex / Claude Code / Cursor / 终端** 下优先使用 CLI（`codex-cu-bridge js ...`，~200–350 ms）；在 **Antigravity 独立端及 T3 Antigravity ACP**（`run_command` 超过 `10s` 会强制切后台）下，对预计耗时 `>6s` 的多步 GUI 批处理请调用 **`codex-cu` MCP `js` 工具**（默认 `timeout_ms: 120000`、`save_images_only: true`），彻底消除 `10s` 异步截断。

---

## 使用指南

### 1. 合批执行 `cua_repl` JS 与 `cuaExt` 辅助函数

将应用发现、AX 过滤、点击输入、等待与最终状态回读合并为**单次**调用：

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

每次调用都会自动注入 `globalThis.cuaExt`：

| 辅助函数 | 作用 |
| :--- | :--- |
| **`cuaExt.queryAX(ax, query)`** | 按 `\|` 分隔条件大小写不敏感过滤 AX 树，自动保留窗口/父级层级与原始序号。 |
| **`cuaExt.findIndex(ax, matcher)`** | 返回首个匹配元素的整数序号（支持 `\|`、字符串、RegExp 或函数断言），未命中返回 `null`。 |
| **`await cuaExt.waitFor(app, matcher, opts)`** | 条件轮询（`initialDelayMs`、`timeoutMs`、`intervalMs`），命中后立即返回 `{ found, index, ax }`。 |
| **`await cuaExt.wait(ms)`** | 简短异步等待（默认 `350 ms`），用于 AppKit 文档切换与 `NSSavePanel` 过渡。 |
| **`await cuaExt.typeSafe(app, text)`** | ASCII 走 `typeText()`，中文/Emoji 等非 ASCII 走 `paste()`，`\n`/`\t` 走 `pressKey()`（规避 `openai/codex#27494` 吞字）。 |

单条或累计超过 `32 KB` / `800` 行的文本输出会自动落盘至 `~/Library/Caches/codex-cu-bridge/outputs/`（权限 `0600`）并返回头尾预览（传入 `--full-output` 或 `full_output: true` 可关闭）。`CUA_EXT_BOOTSTRAP` 会自动识别 `unified-computer-use 26.1201+`（`@oai/sky >= 0.8.1`）的只读透传 `Proxy` 与不可扩展 `cua.computer`（优先 `node:util` `types.isProxy`，Node 18+ / 沙箱环境自动回退纯 JS 探测）并安全跳过 `get_app_state` 本地缓存包装，避免触发 Proxy `[[Get]]` 不变量报错；在旧版普通可变 `cua.computer` 上则完整保留 350 ms `disableDiff` 去重、动作失效与完整描述符回滚保护。针对 macOS 简体中文环境下的 AppKit、`NSSavePanel` 与 Preview 避坑细节，请直接参考 [`skills/codex-cu-bridge/SKILL.md`](./skills/codex-cu-bridge/SKILL.md)。

### 2. 本地 App 白名单管控

配置位于 `~/.config/codex-cu-bridge/allowlist.json`（权限 `0600`），修改即时热生效：

```bash
codex-cu-bridge allow list
codex-cu-bridge allow add "com.apple.Notes"            # 传 --auth 可单次强制 Touch ID 校验
codex-cu-bridge allow add "com.t3tools.*"                # 支持通配符
codex-cu-bridge allow remove "com.apple.Notes"
codex-cu-bridge allow deny "com.apple.systempreferences"
codex-cu-bridge allow undeny "com.apple.systempreferences"
codex-cu-bridge allow mode allowlist                     # allowlist | ask | allow-all
codex-cu-bridge allow auth on                            # 开启 Touch ID / 系统密码保护所有白名单变更
```

未在白名单中或命中黑名单的应用会被安全**取消**（不会永久拒绝），并返回精确的应用名与 `bundleId` 提示 `[APPROVAL_REQUIRED]`，便于 Agent 先向用户确认。

> [!NOTE]
> **`codex-cli 0.173+` 会话授权与实时撤销保障**：为满足 `codex-cli 0.173+`（实测至 `0.174.0`，MCP `2026-07-28` MRTR 10 轮 `input_required` 上限），Bridge 发送结构化 `_meta["x-codex-turn-metadata"]` 对象让 `node_repl` 在当前会话内复用已批准应用的授权，避免多步操作反复弹窗失败。任何 `allow add / remove / deny / undeny / mode` 变更都会立即向运行中的 Daemon 发起同步撤销（清理隔离及 ambient `CODEX_HOME` 下的 `computer-use/sessions/<threadId>.toml`）并等待在途调用落定；调用中途发生策略漂移会自动降级为单次授权并失效缓存；删除失败、等待超时或 `stop` 停机清理未核验时均以非零状态 fail-closed 报错并提示剩余授权文件路径。
>
> **共用 Bundle ID（如 `com.github.Electron`）的应用**：若多款 Electron 应用共用同一 `bundleId`，`cua.getApp("com.github.Electron")` 会返回 `Ambiguous app identifier`，请改传完整 `.app` 路径（如 `cua.getApp("/Applications/wechatwebdevtools.app")`）或应用名。白名单支持按显示名匹配，但需以 `[APPROVAL_REQUIRED]` 实际回显的 `appName` 为准（可能与 `listApps()` 本地化名称不同）；另在 `"persist": "session"` 模式下，上游 `node_repl` 会按 `bundleId` 缓存同会话授权，任务结束后执行 `codex-cu-bridge stop` 即可清理。

### 3. 会话生命周期、诊断与 CLI 全命令速查

```bash
codex-cu-bridge js [code | - | --file path]             # 支持 --title、--timeout-ms、--include-docs、--full-output、--json
codex-cu-bridge end [--no-ui-fallback]                   # 先 drain 在途调用，再静默 AX 回收本会话触达应用的粉点与悬浮光标
codex-cu-bridge release [app...]                         # 消掉粉点与悬浮光标（--all / --touched-only / --dry-run / --force-ui）
codex-cu-bridge doctor [--json]                          # 一键诊断 ChatGPT、Codex CLI、OpenAI 签名、Sky 服务与清理工具
codex-cu-bridge status [--start]                         # 查看 Daemon、隔离模式、touchedApps 及白名单状态
codex-cu-bridge reset                                    # 重置 cua_repl 的 JS 变量绑定
codex-cu-bridge docs                                     # 输出本地缓存的完整 cua_repl API 文档
codex-cu-bridge hook stop                                # 宿主 Stop Hook 处理器（静默结束回合并输出 {}）
codex-cu-bridge stop                                     # 结束当前 turn、等待子进程退出并核验清理会话授权缓存后停止后台 Daemon
```

<details>
<summary><strong>常用环境变量</strong></summary>

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CODEX_HOME` | `~/.codex` | 宿主 Codex 目录，用于探测原生 `cua_repl` 与 `SkyComputerUseService` |
| `CODEX_CU_CODEX_BIN` | 自动探测 | 自定义 `codex` 可执行文件路径 |
| `CODEX_CU_TURN_IDLE_SEC` | `20` | 空闲多少秒后自动结束回合并静默清理粉点 |
| `CODEX_CU_IDLE_TIMEOUT_SEC` | `180` | 空闲多少秒后后台 Daemon 自动退出 |
| `CODEX_CU_MAX_OUTPUT_BYTES` | `32768` | 单次文本返回超出该字节数后自动落盘截断 |
| `CODEX_CU_MAX_OUTPUT_LINES` | `800` | 单次文本返回超出该行数后自动落盘截断 |
| `CUA_DRIVER_BIN` | 自动探测 | `release` UI 兜底使用的 `cua-driver` 路径 |

</details>

---

## 宿主粉点清理机制（静默 AX 回收 + `cua-driver` 兜底）

OpenAI 的 `SkyComputerUseService` 会校验 `SkyComputerUseClient turn-ended` 的祖先进程签名（要求由 OpenAI 签名的 `codex` 父进程发起，否则返回 `senderProcessNotAuthenticated` / `RELAY_WITHOUT_TRUSTED_ANCESTOR`），且 `@oai/sky` 的 macOS 实现未注册 `cua_repl.turn_ended` 监听。因此 `codex-cu-bridge` 通过原生 Swift 辅助工具 `sky-menu-inspector` 走 **100% 官方 macOS Accessibility API** 直接回收粉点并核验真实状态：

| 宿主环境 | 清理链路 | 行为特点 |
| :--- | :--- | :--- |
| **已授予辅助功能权限的宿主**（T3 Code、Cursor、终端 / iTerm2、已授权的 Antigravity.app） | **`ax_menu_press`**（`end` / `end_turn` / `hook stop` / 20s 空闲 / `release`） | 静默向 ChatGPT 状态栏 `AXExtrasMenuBar -> Computer Use -> Stop Using <App>` 发送 `AXPress`（通过 `NSWorkspace` 动态匹配中英文应用名）；自动等待快速 `js` 调用后菜单项约 250–800 ms 的异步同步，**不移动鼠标、不弹菜单、不抢焦点、不依赖 Apple Events**，并轮询确认菜单项与 `Software Cursor` 双双归零（`pinkDotCleared: true`）。 |
| **未授予辅助功能权限的宿主** | **`cua_driver_ui` 自动兜底**（显式 `end` / `end_turn` / `release`） | 若 `axTrusted: false`，自动回退至 `cua-driver` + Vision OCR 点击状态栏 `Stop Using`；若均不可用，则如实返回 `pinkDotCleared: false`，杜绝假阳性。 |

> [!TIP]
> 每个回合均使用独立 UUID `turnId`（`crypto.randomUUID()`），因此释放某个应用后立即开启下一轮、甚至重启 Daemon，都不会命中 Sky 的 `"This application session has been explicitly stopped by the user for this turn"` 拦截。随时可运行 `codex-cu-bridge doctor` 查看 `axTrusted`、`activeApps` 与 `swCursor` 实时状态。

---

## 基准实测

项目内置 [`macOS-CU-Mini6`](./eval/README.md) 最小评测集（筛选自 **[macOSWorld](https://github.com/showlab/macosworld)**、**[MacAgentBench](https://github.com/JetAstra/MacAgentBench)** 与 **[OS-Harm](https://github.com/tml-epfl/os-harm)**），覆盖计算器科学模式、TextEdit 原生保存面板、Finder `xattr` 颜色标签、Preview 双页 PDF 视觉定位与旋转、跨应用联动及安全拦截/粉点回收。

```bash
npm run check                  # 语法检查（src/bridge.mjs + eval/mini6.mjs）
npm test                       # 33 项单元与集成测试（白名单与撤销、0.173+ MRTR 元数据、Proxy 安全 cuaExt 引导、TOML 解析、停机核验、touchedApps、粉点清理、落盘、doctor、Hook）
npm run eval                   # 运行自动化端到端回归（自动建沙盒、校验并清理）
node eval/mini6.mjs prompts    # 导出盲测提示词，用于横向评测不同大模型驱动效果
```

### 实测数据（`macOS-CU-Mini6` · `v0.5.1` · 60Hz 实体屏 · macOS 简体中文）

| 指标 | 自动化 (`v0.5.1`) | T3 子智能体 · Gemini 4 Neon (Medium) | T3 子智能体 · Gemini 4 Neon (XHigh) | 独立 Antigravity.app · Gemini 4 Neon (Medium) | 独立 Antigravity.app · Gemini 4 Neon (XHigh) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **确定性校验通过率** | **6 / 6** | **6 / 6** | **6 / 6** | **6 / 6** | **6 / 6** |
| **首次一次通过率** | **6 / 6** | 3 / 6 (50%) | **4 / 6 (67%)** | **4 / 6 (67%)** | **4 / 6 (67%)** |
| **10s 切后台截断次数** | **0** | **0** *(原为 6)* | **0** | **0** | **0** |
| **活跃总耗时 (Full Active)** | **38.5 s** *(较 `v0.5.0` 快 35.9%)* | **6m 05s (365.2 s)** *(连续运行段)* | **10m 44s (644.4 s)** | **6m 39s (399.0 s)** | **10m 02s (602.0 s)** |
| **任务累计耗时 (T1–T6)** | **38.5 s** | ~4m 28s (~268.0 s) | **2m 56s (175.8 s)** | 3m 41s (221.0 s) | 4m 03s (243.0 s) |
| **核心 GUI 耗时 (T1–T5)** | **38.1 s** | ~4m 04s (~244.0 s) | **2m 36s (155.7 s)** | **2m 17s (137.0 s)** | 3m 30s (210.0 s) |
| **Bridge 调用数 (T1–T6 / T1–T5)** | **9 / 5** | 17 / 14 | **13 / 10** | 17 / 8 | **13 / 10** |
| **白名单拦截延迟 (`denied` / `unlisted`)** | **76.7 / 76.2 ms** | 3 / 2 ms | 51 / 2 ms | 3 / 2 ms | 90 / 4 ms |
| **宿主端 `end`（`skyNotify`）** | **180.4 ms (`113 ms`)** | 185.9 ms (`116 ms`) | **175.3 ms (`106 ms`)** | TCC 拦截¹ (`1,020 ms`) | TCC 拦截¹ (`1,021 ms`) |

> <sup>1</sup> 上表 `v0.5.1` 实测采集于静默 `AXExtrasMenuBar` 清理修复之前，当时 `end` 仍调用 `SkyComputerUseClient turn-ended`（实际会被 `SkyComputerUseService` 以 `RELAY_WITHOUT_TRUSTED_ANCESTOR` 拒绝却返回退出码 `0`，且在独立 `Antigravity.app` 上触发 TCC Apple Events 拦截）。当前 `main` 分支已通过 `ax_menu_press` 彻底替代该路径，在 T3 Code 与独立 `Antigravity.app` 上均可静默核验清零粉点与 `Software Cursor`（约 `1.1 s`，`pinkDotCleared: true`、`softwareCursorOnScreen: 0`）。`v0.5.1` vs `v0.5.0` / `v0.4.1` 活跃时间对比、`GPT-6.1 Terra` 基准及逐项耗时拆解见 [`eval/README.md`](./eval/README.md)。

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
| **`codex-cu-bridge`** *（本仓库）* | **单文件 ESM、0 npm 依赖** | **官方 `codex app-server` JSON-RPC（隔离模式）** | 仅原生应用 | **热更新白名单 + Touch ID `allow auth` + 静默 AX 粉点回收 + `cua-driver` 兜底 + `doctor` + Mini6 评测集** |

---

## 仓库结构

```text
codex-cu-bridge/
├── src/bridge.mjs                    # 核心 CLI、Unix-socket Daemon、MCP Server 与白名单引擎
├── native/sky-menu-inspector.swift   # 原生 Swift 辅助工具：静默 AXExtrasMenuBar 清理、Vision OCR 与 Touch ID
├── skills/codex-cu-bridge/SKILL.md   # Agent Skill 及 macOS / 简体中文 AppKit 实战避坑指南
├── eval/                             # macOS-CU-Mini6 评测脚本、确定性校验器与实测文档
├── test/                             # 零依赖 node:test 测试套件（33 项单元与集成测试）
└── install.sh                        # 安装脚本（~/.local/bin/codex-cu-bridge、--skills 与 --hooks）
```

## 开源协议

[MIT](./LICENSE)
