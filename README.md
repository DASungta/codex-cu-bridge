<div align="center">

# codex-cu-bridge

**Zero-dependency CLI & MCP bridge to OpenAI Codex's native macOS Sky Computer Use engine (`cua_repl`).**

Drive macOS desktop apps from **T3 Code**, **Antigravity**, **Claude Code**, **Cursor**, or any shell/MCP agent — with **zero Codex LLM token cost**, a hot-reloaded local App allowlist, and clean macOS menu bar release.

<p>
  <img alt="Version" src="https://img.shields.io/badge/version-0.5.1-2563eb?style=flat-square" />
  <img alt="Platform" src="https://img.shields.io/badge/platform-macOS-111827?style=flat-square&logo=apple&logoColor=white" />
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D18-16a34a?style=flat-square&logo=nodedotjs&logoColor=white" />
  <img alt="Dependencies" src="https://img.shields.io/badge/npm%20deps-0-0d9488?style=flat-square" />
  <img alt="Codex Tokens" src="https://img.shields.io/badge/codex%20tokens-0-7c3aed?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-475569?style=flat-square" />
</p>

<p>
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="#highlights">Highlights</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#comparison">Comparison</a>
</p>

</div>

---

## Highlights

OpenAI's Codex / ChatGPT macOS desktop app ships an exceptionally fast Computer Use runtime (`cua_repl` + `SkyComputerUseService`) capable of reading Accessibility trees, capturing Retina screenshots, and batching multi-step UI logic in a persistent JavaScript REPL.

`codex-cu-bridge` exposes that runtime through **sanctioned local interfaces only** (`codex app-server` JSON-RPC `mcpServer/tool/call` + `SkyComputerUseClient turn-ended`) without invoking any Codex model turn:

| Capability | What You Get |
| :--- | :--- |
| **Zero Codex LLM Tokens** | Calls `cua_repl.js` directly on an ephemeral `codex app-server` thread with a disabled dummy provider and a protocol tripwire that aborts any unexpected `turn/`/`item/` activity. |
| **Zero npm Dependencies** | Single ESM core ([`src/bridge.mjs`](./src/bridge.mjs)) + an optional lightweight Swift helper ([`native/sky-menu-inspector.swift`](./native/sky-menu-inspector.swift)) for Vision OCR & Touch ID auth. |
| **~200–350 ms Warm Latency** | Persistent Unix-socket daemon boots **isolated** `cua_repl` with a sanitized env & empty `CODEX_HOME`, keeps `globalThis` + `cuaExt` handles warm, spills cumulative `>32KB`/`800`-line text safely to disk, deduplicates cold `get_app_state` calls, and forwards `120s` MCP `timeout_ms` to `node_repl`. |
| **Hardened Local App Allowlist** | Intercepts `mcpServer/elicitation/request` by exact `bundleId` / display name, hot-reloads `~/.config/codex-cu-bridge/allowlist.json`, supports **Touch ID / password owner auth** (`allow auth on`), and cancels blocked apps with `[APPROVAL_REQUIRED]`. |
| **Dual-Path & Hook Cleanup** | Drains in-flight calls before `turn_ended` + `SkyComputerUseClient`, supports native host `Stop` hooks (`install.sh --hooks`), and provides `release` UI fallback via [`cua-driver`](https://github.com/trycua/cua). |
| **Built-in `cuaExt` & Eval Suite** | Ships `cuaExt.queryAX`, `cuaExt.findIndex`, `cuaExt.waitFor`, `cuaExt.wait`, and Unicode-safe `cuaExt.typeSafe`, [`doctor`](./src/bridge.mjs), [`SKILL.md`](./skills/codex-cu-bridge/SKILL.md), and the [`macOS-CU-Mini6`](./eval/README.md) benchmark harness (`npm run eval`). |

> [!NOTE]
> This repository contains **zero OpenAI binaries** — it only talks to the official `codex app-server` JSON-RPC interface and `SkyComputerUseClient` already installed on your Mac.

---

## Architecture

```mermaid
flowchart TB
  Agent["Any Agent (T3 Code / Antigravity / Claude Code / Cursor / Shell)"]
  CLI["CLI: codex-cu-bridge js | end | release | allow | status"]
  MCP["MCP: codex-cu-bridge mcp (7 tools, save_images_only=true)"]
  Daemon["codex-cu-bridge Daemon (Unix Socket, 3m idle exit)"]
  AppServer["codex app-server (ephemeral thread, cua_repl only, 0 tokens)"]
  Sky["ChatGPT cua_node -> SkyComputerUseService (macOS AX + Screen)"]
  Policy["~/.config/codex-cu-bridge/allowlist.json (hot-reloaded)"]
  Cleanup1["Native Cleanup: cua_repl.turn_ended + SkyComputerUseClient"]
  Cleanup2["UI Fallback (release): sky-menu-inspector (Vision OCR) + cua-driver"]

  Agent --> CLI
  Agent --> MCP
  CLI --> Daemon
  MCP --> Daemon
  Daemon -->|JSON-RPC stdio| AppServer
  AppServer -->|mcpServer/tool/call| Sky
  Daemon -.->|elicitation policy| Policy
  Daemon -.->|end / stop / 20s idle| Cleanup1
  CLI -.->|optional fallback| Cleanup2
```

---

## Quick Start

### Prerequisites

- **macOS** with **Node.js >= 18**
- **Codex CLI** (`codex` on `PATH`, or bundled inside `/Applications/ChatGPT.app`)
- **ChatGPT / Codex Desktop Computer Use enabled once** on this Mac (ensuring `/Applications/ChatGPT.app/Contents/Resources/cua_node/` and `~/.codex/computer-use/Codex Computer Use.app` have macOS Accessibility & Screen Recording permissions)
- *(Optional, only for `codex-cu-bridge release` UI fallback)*: Xcode Command Line Tools (`swiftc`) and [`cua-driver`](https://github.com/trycua/cua)

### Install

```bash
git clone https://github.com/DASungta/codex-cu-bridge.git
cd codex-cu-bridge

# Install CLI launcher (~/.local/bin/codex-cu-bridge) & compile native menu inspector
./install.sh

# Optional: also symlink the Agent Skill into detected ~/.gemini, ~/.cursor, ~/.claude, ~/.agents dirs
./install.sh --skills

# Optional: also register Stop cleanup hooks in Antigravity / Claude Code (creates .bak backups)
./install.sh --hooks
```

Make sure `~/.local/bin` is in your `PATH`, then verify:

```bash
codex-cu-bridge doctor
codex-cu-bridge status
```

<details>
<summary><strong>MCP Server Configuration (Antigravity / Cursor / Claude Code)</strong></summary>

Add `codex-cu` to your MCP config (e.g. `~/.gemini/config/mcp_config.json` or `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "codex-cu": {
      "command": "/Users/<you>/.local/bin/codex-cu-bridge",
      "args": ["mcp"]
    }
  }
}
```

The MCP server exposes 7 lightweight tools: `js`, `end_turn`, `release`, `js_reset`, `allowlist`, `status`, and `doctor`.

</details>

> [!TIP]
> **Host-aware transport**: In **Codex / Claude Code / Cursor / Terminal**, prefer the CLI (`codex-cu-bridge js ...`) for **~200–350 ms** warm calls. Inside **Antigravity / T3 Antigravity ACP** (where `run_command` backgrounds any `>10s` shell command), use the `codex-cu` **MCP `js` tool** (`timeout_ms: 120000`, `save_images_only: true` by default) for `>6s` multi-step GUI workflows to eliminate `10s` async cutoffs completely.

---

## Usage

### 1. Batched JavaScript Execution (`cua_repl`)

Batch discovery, loops, filtering, clicks, typing, and final `getAXState()` into a **single** call:

```bash
# List currently running macOS apps
codex-cu-bridge js 'const apps = await cua.listApps({emit:false}); nodeRepl.write(JSON.stringify(apps.filter(a=>a.isRunning).map(a=>({name:a.displayName,id:a.id}))));'

# Bind an app persistently across calls (use globalThis or var)
codex-cu-bridge js --title "Inspect Calculator" - <<'JS'
globalThis.calc = await cua.getApp("com.apple.calculator");
const ax = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });
nodeRepl.write(cuaExt.queryAX(ax, "1|2|3|Clear"));
JS
```

Large text outputs (>32 KB or >800 lines, enforced both per item and cumulatively) automatically spill to `~/Library/Caches/codex-cu-bridge/outputs/` with a compact head/tail preview (pass `--full-output` / `full_output: true` to disable). Inside `js`, `globalThis.cuaExt` exposes `queryAX(ax, query)`, `findIndex(ax, matcher)`, `await waitFor(app, matcher, opts)`, `await wait(ms)`, and `await typeSafe(app, text)` (routes non-ASCII via `paste()` to avoid `openai/codex#27494`). Note: for macOS 26 TextEdit document bodies, `SKILL.md` also documents `click(tvIdx)` + `paste(...)` to avoid `_NSDocumentSerializationSemaphore` `setValue` deadlocks on `Cmd+S`.

### 2. Local App Allowlist

Stored at `~/.config/codex-cu-bridge/allowlist.json` (mode `0600`) and hot-reloaded on every call:

```bash
codex-cu-bridge allow list
codex-cu-bridge allow add "com.apple.Notes"
codex-cu-bridge allow add "com.t3tools.*"     # glob patterns supported
codex-cu-bridge allow remove "com.apple.Notes"
codex-cu-bridge allow deny "com.apple.systempreferences"
codex-cu-bridge allow mode allowlist          # allowlist | ask | allow-all
codex-cu-bridge allow auth on                 # require Touch ID / macOS password for policy edits
```

Unlisted or denied apps are **cancelled** (never permanently declined) and return `[APPROVAL_REQUIRED]` with the exact app name and bundle ID so the agent can ask before adding them.

### 3. Session Lifecycle & Cleanup

```bash
codex-cu-bridge end                  # Drain in-flight calls + cua_repl.turn_ended + SkyComputerUseClient
codex-cu-bridge release              # Dismiss macOS pink dot & Software Cursor (Sky notify -> UI fallback)
codex-cu-bridge release Finder       # Release only matching app(s) (preserves concurrent sessions)
codex-cu-bridge release --dry-run    # Inspect active Stop Using items without clicking
codex-cu-bridge release --all        # Release all active Stop Using items
codex-cu-bridge doctor [--json]      # Verify ChatGPT, Codex CLI, OpenAI codesign, Sky service & cleanup tools
codex-cu-bridge reset                # Reset persistent JS bindings in cua_repl
codex-cu-bridge status               # Show daemon, isolationMode, touchedApps, and allowlist status
codex-cu-bridge docs                 # Print cached full cua_repl API docs
codex-cu-bridge stop                 # End active turn and stop background daemon
```

<details>
<summary><strong>Environment Variables</strong></summary>

| Variable | Default | Description |
| :--- | :--- | :--- |
| `CODEX_HOME` | `~/.codex` | Codex configuration directory |
| `CODEX_CU_CODEX_BIN` | auto-detected | Override path to `codex` binary |
| `CODEX_CU_TURN_IDLE_SEC` | `20` | Seconds of inactivity before automatic `turn_ended` |
| `CODEX_CU_IDLE_TIMEOUT_SEC` | `180` | Seconds of inactivity before daemon auto-exits |
| `CUA_DRIVER_BIN` | auto-detected | Override path to `cua-driver` for `release` UI fallback |

</details>

---

## Host Cleanup Compatibility (`NSAppleEventsUsageDescription`)

Codex's official `SkyComputerUseClient turn-ended` connects to `SkyComputerUseService` over Apple Events (`kTCCServiceAppleEvents`):

| Host Environment | Native `end` / 20s Idle | Recommended Cleanup |
| :--- | :---: | :--- |
| **T3 Code**, **Cursor**, **Terminal.app**, **iTerm2** | Seamless (`skyNotify.ok: true`) | `codex-cu-bridge end` (one-time macOS Automation prompt) |
| **Standalone Antigravity.app** *(missing `NSAppleEventsUsageDescription`)* | Blocked silently by `tccd` | `codex-cu-bridge release` (Vision OCR + `cua-driver` fallback) |

---

## Benchmarks

`codex-cu-bridge` ships with [`macOS-CU-Mini6`](./eval/README.md), a 6-task macOS evaluation suite adapted from **[macOSWorld](https://github.com/showlab/macosworld)**, **[MacAgentBench](https://github.com/JetAstra/MacAgentBench)**, and **[OS-Harm](https://github.com/tml-epfl/os-harm)** covering Calculator, TextEdit Save panels, Finder `xattr` tagging, Preview PDF visual grounding + rotation, cross-app workflows, and allowlist/cleanup invariants.

```bash
npm run check                  # Syntax check (bridge + eval runner)
npm test                       # Unit tests (allowlist & touchedApps invariants)
npm run eval                   # Run automated macOS-CU-Mini6 regression suite (auto-cleans sandbox)
node eval/mini6.mjs prompts    # Export prompts to benchmark LLM agents driving codex-cu-bridge
```

### Measured Performance (`macOS-CU-Mini6` · `v0.5.1`, 60Hz Display, macOS `zh-Hans`)

| Metric | Automated (`v0.5.1`) | T3 Subagent `Neon Medium` | T3 Subagent `Neon XHigh` | Standalone `Antigravity.app` `Neon Medium` | Standalone `Antigravity.app` `Neon XHigh` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Deterministic Pass Rate** | **6 / 6** | **6 / 6** | **6 / 6** | **6 / 6** | **6 / 6** |
| **First-Pass Rate** | **6 / 6** | 3 / 6 (50%) | **4 / 6 (67%)** | **4 / 6 (67%)** | **4 / 6 (67%)** |
| **10s Shell Async Cutoffs** | **0** | **0** *(down from 6)* | **0** | **0** | **0** |
| **Full Active Run Time** | **38.5 s** *(-35.9% vs `v0.5.0`)* | **6m 05s (365.2 s)** *(uninterrupted)* | **10m 44s (644.4 s)** | **6m 39s (399.0 s)** | **10m 02s (602.0 s)** |
| **Task Wall-Clock (T1–T6)** | **38.5 s** | ~4m 28s (~268.0 s) | **2m 56s (175.8 s)** | 3m 41s (221.0 s) | 4m 03s (243.0 s) |
| **Core GUI Wall-Clock (T1–T5)** | **38.1 s** | ~4m 04s (~244.0 s) | **2m 36s (155.7 s)** | **2m 17s (137.0 s)** | 3m 30s (210.0 s) |
| **Bridge Calls (T1–T6 / T1–T5)** | **9 / 5** | 17 / 14 | **13 / 10** | 17 / 8 | **13 / 10** |
| **Allowlist Block (`denied` / `unlisted`)** | **76.7 / 76.2 ms** | 3 / 2 ms | 51 / 2 ms | 3 / 2 ms | 90 / 4 ms |
| **Host Grader `end` (`skyNotify`)** | **180.4 ms (`113 ms`)** | 185.9 ms (`116 ms`) | **175.3 ms (`106 ms`)** | 1,020 ms (`ok: false` TCC) | 1,021 ms (`ok: false` TCC) |

See [`eval/README.md`](./eval/README.md) for the full `v0.5.1` vs `v0.5.0` vs `v0.4.1` active-time comparison, per-task latency breakdown, and `GPT-6.1 Terra` reference numbers.

---

## Known Limitations

> [!IMPORTANT]
> - **Native macOS apps only (`cua.getApp(...)`)**: Codex's turn-scoped browser plugin (`cua.getTab` / `@oai/browser-desktop`) requires an active Codex LLM turn and returns `Cannot verify browser access without the current turn` under `mcpServer/tool/call`. Use Playwright or Chrome DevTools MCP for web pages.
> - **macOS only**: relies on macOS `SkyComputerUseService`, Accessibility APIs, and CoreGraphics/Vision helpers.

---

## Comparison

| Project | Footprint | Protocol | Browser Support | Governance & Cleanup |
| :--- | :--- | :--- | :---: | :--- |
| **[amontlabs/lcu](https://github.com/amontlabs/lcu)** | Full decoupling suite | Custom broker + extension | Yes (Chrome ext.) | Touch ID approval & Claude Code UI mods |
| **[tmustier/codex-computer-use-mcp](https://github.com/tmustier/codex-computer-use-mcp)** | MCP + Pi adapter | Computer Use broker | Yes | Broker-managed |
| **`codex-cu-bridge`** *(this repo)* | **Single ESM file, 0 npm deps** | **Official `codex app-server` JSON-RPC (isolated)** | Native apps only | **Hot-reload JSON allowlist + Touch ID `allow auth` + dual-path/hook cleanup + `doctor` + Mini6 eval** |

---

## Repository Layout

```text
codex-cu-bridge/
├── src/bridge.mjs                    # Core CLI, Unix-socket daemon, MCP server & allowlist engine
├── native/sky-menu-inspector.swift   # Optional Retina Vision OCR helper for menu bar release
├── skills/codex-cu-bridge/SKILL.md   # Ready-to-use Agent Skill & Sky JS API cheat sheet
├── eval/                             # macOS-CU-Mini6 benchmark runner, graders & docs
├── test/                             # Zero-dependency node:test unit tests
└── install.sh                        # Installer for ~/.local/bin/codex-cu-bridge & skills
```

## License

[MIT](./LICENSE)
