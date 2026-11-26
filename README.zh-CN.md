# codex-cu-bridge

> [English Documentation (README.md)](./README.md)

**极简、零外部依赖的 CLI + MCP 桥接工具：通过 `codex app-server` 复用本机 OpenAI Codex 原生 macOS Sky Computer Use 引擎（`cua_repl`）。**

让 **Antigravity**、**T3 Code**、**Claude Code**、**Cursor** 或任意支持 Shell / MCP 的 Agent 都能直接调用 Codex 的后台 macOS 桌面操控能力——**不消耗 Codex 模型 Token**，内置热更新 App 白名单与 macOS 顶部状态栏粉点回收链路。

---

## 核心特性

OpenAI Codex / ChatGPT 桌面端在 macOS 上自带了一套性能极佳的 Computer Use 运行时（`cua_repl` + `SkyComputerUseService`），支持读取辅助功能树、截屏，以及在常驻 JavaScript REPL 里把多步点击/输入/筛选合并为一次调用。

`codex-cu-bridge` 只走本机官方公开协议（`codex app-server` 的 `mcpServer/tool/call` 与 `SkyComputerUseClient turn-ended`），跳过大模型回合：

- **单文件零 npm 依赖**：核心仅一个 Node.js ESM 脚本（[`src/bridge.mjs`](./src/bridge.mjs)）+ 一个可选的轻量 Swift 辅助程序（[`native/sky-menu-inspector.swift`](./native/sky-menu-inspector.swift)）。
- **零 Codex Token 消耗**：在临时 thread 上直接通过 `mcpServer/tool/call` 调 `cua_repl.js`，不发起任何 OpenAI 模型对话请求。
- **CLI + 常驻 Unix-socket Daemon + 6 工具 MCP Server**：
  - 独立拉起的 `codex app-server` 会自动禁用其他所有 `[mcp_servers.*]` 与 `features.apps`，只启动 `cua_repl`（冷启动 ~1.3s，热调用 ~200–300ms）。
  - 跨调用保持 `globalThis` / `var` 应用句柄；默认剥离首次 19KB 冗余 API 文档（本地缓存可通过 `codex-cu-bridge docs` 查看）；遇到闲置内核重置自动重试自初始化脚本。
- **本地 App 审批白名单**：拦截 `mcpServer/elicitation/request`，拿到精确 `bundleId` 和应用名，命中白名单自动放行，未授权或黑名单应用安全取消并返回 `[APPROVAL_REQUIRED]` 提示。
- **macOS 粉点 & 悬浮光标双链路回收**：
  - **原生无感链路**：每次调用注入 `_meta["x-codex-turn-metadata"]`（`session_id` / `turn_id` / `thread_id`），在 `end` / `stop` / 空闲 20s 时自动调用官方 `SkyComputerUseClient turn-ended`（在 T3 Code / Cursor / Terminal 等已声明 `NSAppleEventsUsageDescription` 的宿主里无感消粉点）。
  - **UI 精准兜底链路**：提供 `codex-cu-bridge release` 子命令，利用 `CGWindowListCopyWindowInfo` + macOS 原生 `Vision` Retina OCR + [`cua-driver`](https://github.com/trycua/cua) 动态定位顶部 OpenAI 图标并精准点击指定 App 的 `Stop Using <App>`，支持多显示器、主屏全屏自动隐藏菜单栏以及中英文应用名别名（如 `Finder` ↔ `访达`、`Safari` ↔ `Safari浏览器`）。
- **开箱即用 Agent Skill**：内置 [`skills/codex-cu-bridge/SKILL.md`](./skills/codex-cu-bridge/SKILL.md)，包含多步批处理最佳实践和 `cua` JS API 速查表。

---

## 架构概览

```text
任意 Agent（Antigravity / T3 Code / Claude Code / Cursor / 终端）
  │
  ├── CLI：`codex-cu-bridge js / end / release / allow / status`
  └── MCP：`codex-cu-bridge mcp`（6 工具：js, end_turn, release, js_reset, allowlist, status）
        │
        ▼（Unix Socket：~/Library/Caches/codex-cu-bridge/bridge.sock）
  codex-cu-bridge daemon（空闲 3 分钟自动退出）
        │
        ├── JSON-RPC stdio ──▶ `codex app-server`（ephemeral thread，仅启动 cua_repl，0 Token）
        │                        └── mcpServer/tool/call（`cua_repl.js` + `x-codex-turn-metadata`）
        │                              └── ChatGPT `cua_node` → `SkyComputerUseService`
        │
        ├── 本地策略 ─────────▶ ~/.config/codex-cu-bridge/allowlist.json（热更新）
        └── 会话清理 ─────────▶ 1) `cua_repl.turn_ended` + `SkyComputerUseClient turn-ended`
                                2) 可选 `release`：`sky-menu-inspector` + `cua-driver`
```

---

## 前置条件

1. **macOS**，已安装 **Node.js >= 18**。
2. 已安装 **Codex CLI**（`PATH` 中的 `codex`，或 `/Applications/ChatGPT.app` 内置的 `codex`）。
3. 本机已通过 **ChatGPT / Codex 桌面端启用过 Computer Use**（确保 `/Applications/ChatGPT.app/Contents/Resources/cua_node/` 与 `~/.codex/computer-use/Codex Computer Use.app` 已就绪且具备辅助功能/屏幕录制权限）。
4. *（可选，仅 `codex-cu-bridge release` 的 UI 兜底需要）*：Xcode Command Line Tools（`swiftc`）以及已授权辅助功能与屏幕录制权限的 [`cua-driver`](https://github.com/trycua/cua)。

> 本仓库**不包含任何 OpenAI 闭源二进制文件**，仅调用你本机已安装的 `codex app-server` 与 `SkyComputerUseClient` 官方接口。

---

## 安装

```bash
git clone https://github.com/DASungta/codex-cu-bridge.git
cd codex-cu-bridge

# 安装 CLI 启动器（~/.local/bin/codex-cu-bridge）并预编译原生菜单检测工具
./install.sh

# 如需顺带把 Skill 软链到本机已有的 ~/.gemini / ~/.cursor / ~/.claude / ~/.agents 目录
./install.sh --skills
```

请确保 `~/.local/bin` 已加入 `PATH`。

### MCP 配置（Antigravity / Cursor / Claude Code）

在对应客户端的 MCP 配置文件（如 `~/.gemini/config/mcp_config.json` 或 `~/.cursor/mcp.json`）中添加：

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

> 建议：在有 Shell 权限的 Agent（Antigravity / T3 Code / Claude Code）里**优先直接跑 CLI（`codex-cu-bridge js ...`）**，比 MCP 省去协议封装与 schema 读取开销，响应更稳定快速。

---

## 使用示例

### 执行 `cua_repl` JavaScript（推荐多步批处理）

```bash
# 列出当前运行中的 macOS App
codex-cu-bridge js 'const apps = await cua.listApps({emit:false}); nodeRepl.write(JSON.stringify(apps.filter(a=>a.isRunning).map(a=>({name:a.displayName,id:a.id}))));'

# 跨调用保留 App 句柄（使用 globalThis 或 var）
codex-cu-bridge js --title "Inspect Calculator" - <<'JS'
globalThis.calc = await cua.getApp("com.apple.calculator");
const ax = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });
nodeRepl.write(ax.split("\n").slice(0, 20).join("\n"));
JS
```

### App 白名单管理

配置文件位于 `~/.config/codex-cu-bridge/allowlist.json`，修改后立即热生效：

```bash
codex-cu-bridge allow list
codex-cu-bridge allow add "com.apple.Notes"
codex-cu-bridge allow add "com.t3tools.*"     # 支持通配符
codex-cu-bridge allow remove "com.apple.Notes"
codex-cu-bridge allow deny "com.apple.systempreferences"
codex-cu-bridge allow mode allowlist          # allowlist | ask | allow-all
```

### 清理与会话管理

```bash
codex-cu-bridge end                  # 触发 cua_repl.turn_ended + SkyComputerUseClient turn-ended
codex-cu-bridge release              # 消掉状态栏粉点与悬浮光标（优先走官方通知，需要时自动走 UI 兜底）
codex-cu-bridge release Finder       # 仅精准释放指定 App，不误伤其他并行会话
codex-cu-bridge release --dry-run    # 仅探测当前挂着的 Stop Using 列表，不执行点击
codex-cu-bridge release --all        # 释放全部挂着的 Stop Using 项
codex-cu-bridge reset                # 重置 cua_repl 的 JS 变量绑定
codex-cu-bridge status               # 查看 daemon、codex app-server、本次操作过的 App 及白名单状态
codex-cu-bridge docs                 # 输出本地缓存的完整 cua_repl API 文档
codex-cu-bridge stop                 # 结束当前 turn 并停止后台 daemon
```

常用环境变量：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CODEX_HOME` | `~/.codex` | Codex 配置目录 |
| `CODEX_CU_CODEX_BIN` | 自动探测 | 自定义 `codex` 可执行文件路径 |
| `CODEX_CU_TURN_IDLE_SEC` | `20` | 空闲多少秒后自动发送 `turn_ended` |
| `CODEX_CU_IDLE_TIMEOUT_SEC` | `180` | 空闲多少秒后后台 daemon 自动退出 |
| `CUA_DRIVER_BIN` | 自动探测 | `release` UI 兜底使用的 `cua-driver` 路径 |

---

## 关于 macOS 顶部粉点清理与 `NSAppleEventsUsageDescription`

macOS 上官方的 `SkyComputerUseClient turn-ended` 底层通过发送 **Apple Events**（`kTCCServiceAppleEvents`）连接 `SkyComputerUseService` 完成清理：

- **在已声明 `NSAppleEventsUsageDescription` 的宿主中**（如 **T3 Code**、**Cursor**、**终端 / iTerm2**）：首次触发清理时 macOS 会弹一次自动化授权提示，点「允许」后，后续每次 `codex-cu-bridge end` 或空闲 20 秒都会无感自动消粉点。
- **在缺少 `NSAppleEventsUsageDescription` 的宿主中**（如独立版 `/Applications/Antigravity.app` v2.35.1）：macOS `tccd` 会直接静默拒绝 Apple Events（不弹窗）。这种环境下可调用 `codex-cu-bridge release` 自动清理，或将 Agent 放在 T3 Code / 终端中运行。

---

## 单元测试与最小评测集（`macOS-CU-Mini6`）

```bash
npm run check                  # 语法检查（bridge + 评测脚本）
npm test                       # 单元测试（白名单 / touchedApps 一致性校验）
npm run eval                   # 运行端到端 macOS-CU-Mini6 回归评测（自动建沙盒、校验并清理）
node eval/mini6.mjs prompts    # 输出各任务提示词，用于横向评测不同模型（如 Neon XHigh / Claude / Codex）
```

完整任务矩阵与用法见 [`eval/README.md`](./eval/README.md)（任务筛选自 `macOSWorld`、`MacAgentBench` 与 `OS-Harm`）。

---

## 已知限制

- **仅支持 macOS 原生应用界面**（`cua.getApp(...)`）：Codex 内置浏览器插件（`cua.getTab`）需要真实的 Codex 大模型 turn 验证，通过 `mcpServer/tool/call` 无法调用；网页自动化建议直接使用 Playwright / Chrome DevTools MCP 等 DOM 原生工具。
- **仅支持 macOS**。

---

## 同类项目对比

- **[amontlabs/lcu](https://github.com/amontlabs/lcu)**：功能最全的解耦方案，支持不登录 Codex、Chrome 扩展、Touch ID 审批与 Claude Code 原生审批面板。
- **[tmustier/codex-computer-use-mcp](https://github.com/tmustier/codex-computer-use-mcp)**：面向 Pi 与通用 Agent 的 macOS MCP 适配器，支持浏览器控制。
- **`codex-cu-bridge`（本仓库）**：极简单文件、零 npm 依赖，只走官方 `codex app-server` 标准 JSON-RPC，主打 CLI-first 低延迟、本地 JSON 白名单管控，以及兼容全屏菜单栏与中文应用名的粉点回收方案。

---

## 开源协议

[MIT](./LICENSE)
