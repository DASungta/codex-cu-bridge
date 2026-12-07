<div align="center">

# codex-cu-bridge

**Zero-dependency CLI & MCP bridge to OpenAI Codex's native macOS Sky Computer Use engine (`cua_repl`).**

Drive macOS desktop apps from **Antigravity**, **T3 Code**, **Claude Code**, **Cursor**, **Paseo**, **Orca**, or any shell/MCP agent — with **zero Codex LLM token cost**, a Touch ID–hardened local App allowlist, and clean macOS menu bar release.

<p>
  <img alt="Version" src="https://img.shields.io/badge/version-0.5.1-2563eb?style=flat-square" />
  <img alt="Platform" src="https://img.shields.io/badge/platform-macOS-111827?style=flat-square&logo=apple&logoColor=white" />
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D18-16a34a?style=flat-square&logo=nodedotjs&logoColor=white" />
  <img alt="Dependencies" src="https://img.shields.io/badge/npm%20deps-0-0d9488?style=flat-square" />
  <img alt="Codex Tokens" src="https://img.shields.io/badge/codex%20tokens-0-7c3aed?style=flat-square" />
  <img alt="Tests" src="https://img.shields.io/badge/tests-33%20passing-16a34a?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-475569?style=flat-square" />
</p>

<p>
  <a href="./README.md">简体中文</a> · <strong>English</strong>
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

OpenAI's Codex / ChatGPT macOS desktop app ships an exceptionally fast Computer Use runtime (`cua_repl` + `SkyComputerUseService`) capable of reading macOS Accessibility trees, capturing Retina screenshots, and batching multi-step UI logic inside a persistent JavaScript REPL.

`codex-cu-bridge` exposes that runtime through **sanctioned local interfaces only** (`codex app-server` JSON-RPC `mcpServer/tool/call` + macOS Accessibility `AXExtrasMenuBar` cleanup) without starting any Codex model turn:

| Capability | What You Get |
| :--- | :--- |
| **Zero Codex LLM Tokens** | Invokes `cua_repl.js` directly on an ephemeral `codex app-server` thread with a disabled dummy provider and a protocol tripwire that aborts any unexpected `turn/` or `item/` activity. |
| **Zero npm Dependencies** | Single ESM core ([`src/bridge.mjs`](./src/bridge.mjs)) plus a lightweight native Swift helper ([`native/sky-menu-inspector.swift`](./native/sky-menu-inspector.swift)) for silent `AXExtrasMenuBar` cleanup, Vision OCR fallback, and Touch ID auth. |
| **Fast Isolated Daemon & Sync MCP** | Persistent Unix-socket daemon (`~200–350 ms` warm CLI calls) runs `cua_repl` inside an isolated empty `CODEX_HOME` with a sanitized env, per-turn UUID `turnId`s, and structured `x-codex-turn-metadata` (full compatibility with `codex-cli 0.173+` MCP MRTR 10-round cap and ChatGPT.app's bundled `0.171`), while MCP `js` blocks synchronously up to `120 s` to eliminate 10s shell async cutoffs. |
| **Built-in `cuaExt` & Output Guardrails** | Ships `cuaExt` (`queryAX`, `findIndex`, `waitFor`, `wait`, `typeSafe`) with Proxy-safe bootstrapping (compatible with `unified-computer-use 26.1201+` / `@oai/sky >= 0.8.1` read-through `Proxy` targets and older mutable `cua.computer` objects), saves screenshots to disk by default, spills `>32 KB` / `>800`-line text outputs cleanly, and includes the [`SKILL.md`](./skills/codex-cu-bridge/SKILL.md) macOS automation playbook. |
| **Touch ID–Hardened App Allowlist & Live Revocation** | Intercepts `mcpServer/elicitation/request` by exact `bundleId` or display name, hot-reloads `~/.config/codex-cu-bridge/allowlist.json`, supports **Touch ID / password owner auth** (`allow auth on`), coordinates fail-closed session-grant revocation with the running daemon on policy edits (with mid-call drift downgrade, timed-out child retirement, and verified `stop` cleanup), and cancels unlisted apps with `[APPROVAL_REQUIRED]`. |
| **Verified Silent Pink-Dot Cleanup** | Drains in-flight JS calls, silently presses `AXExtrasMenuBar -> Computer Use -> Stop Using <App>` (zero mouse movement, async menu-sync wait, verified `Software Cursor` teardown), supports host `Stop` hooks (`install.sh --hooks`), and falls back to [`cua-driver`](https://github.com/trycua/cua) when Accessibility is unavailable. |

> [!NOTE]
> This repository contains **zero OpenAI binaries** — it only communicates with the official `codex app-server` JSON-RPC interface and standard macOS Accessibility APIs already on your Mac.

---

## Architecture

```mermaid
flowchart TB
  Agent["Any Agent (Antigravity / T3 Code / Claude Code / Cursor / Paseo / Orca / Shell)"]
  CLI["CLI: codex-cu-bridge js | end | release | allow | doctor | hook"]
  MCP["MCP: codex-cu-bridge mcp (7 tools, save_images_only=true)"]
  Daemon["codex-cu-bridge Daemon (Unix Socket, 3m idle exit)"]
  AppServer["codex app-server (ephemeral thread, isolated CODEX_HOME, 0 tokens)"]
  Sky["ChatGPT cua_node -> SkyComputerUseService (macOS AX + Screen)"]
  Policy["~/.config/codex-cu-bridge/allowlist.json (hot-reloaded)"]
  Cleanup1["Silent AX Cleanup: sky-menu-inspector (AXExtrasMenuBar AXPress)"]
  Cleanup2["UI Fallback (release): Vision OCR + cua-driver"]

  Agent --> CLI
  Agent --> MCP
  CLI --> Daemon
  MCP --> Daemon
  Daemon -->|JSON-RPC stdio| AppServer
  AppServer -->|mcpServer/tool/call| Sky
  Daemon -.->|elicitation policy| Policy
  Daemon -.->|end / hook stop / 20s idle| Cleanup1
  CLI -.->|optional fallback| Cleanup2
```

---

## Quick Start

### Prerequisites

- **macOS** with **Node.js >= 18**
- **Codex CLI** (`codex` on `PATH` including `0.173+` MRTR protocol, or `0.171` bundled inside `/Applications/ChatGPT.app`)
- **ChatGPT / Codex Desktop Computer Use enabled once** on this Mac (ensuring `/Applications/ChatGPT.app/Contents/Resources/cua_node/` and `~/.codex/computer-use/Codex Computer Use.app` hold macOS Accessibility & Screen Recording permissions)
- **Xcode Command Line Tools (`swiftc`)** + **macOS Accessibility permission** for your host app (Terminal, T3 Code, Cursor, or Antigravity) to compile and run `sky-menu-inspector` for silent `AXExtrasMenuBar` pink-dot cleanup and Touch ID auth
- *(Optional UI fallback only)*: [`cua-driver`](https://github.com/trycua/cua) for hosts running without macOS Accessibility permission

### Install

```bash
git clone https://github.com/DASungta/codex-cu-bridge.git
cd codex-cu-bridge

# Install CLI launcher (~/.local/bin/codex-cu-bridge) & compile native menu inspector
./install.sh

# Optional: symlink Agent Skill into detected ~/.gemini, ~/.cursor, ~/.claude, ~/.agents dirs
./install.sh --skills

# Optional: register Stop cleanup hooks in Antigravity / Claude Code (creates .bak backups)
./install.sh --hooks
```

Ensure `~/.local/bin` is on your `PATH`, then verify your environment:

```bash
codex-cu-bridge doctor
codex-cu-bridge status
```

### MCP Server Configuration

Register `codex-cu` in your client's MCP config (e.g., `~/.gemini/config/mcp_config.json`, `~/.cursor/mcp.json`, Claude Code, or T3 Code):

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

| MCP Tool | Key Parameters | Purpose |
| :--- | :--- | :--- |
| **`js`** | `code`, `title`, `include_docs` (`false`), `save_images_only` (`true`), `full_output` (`false`), `timeout_ms` (`120000`) | Run persistent batched `cua_repl` JS with `globalThis` + `cuaExt`. |
| **`end_turn`** | — | End `cua_repl` turn & silently dismiss touched apps via `AXExtrasMenuBar` (verified `pinkDotCleared`; keeps JS bindings warm). |
| **`release`** | `apps`, `all` (`false`), `dry_run` (`false`) | Dismiss macOS menu bar pink dot & Software Cursor (`AXExtrasMenuBar` `AXPress` -> `cua-driver` fallback). |
| **`js_reset`** | — | Reset persistent JS bindings without closing native macOS apps. |
| **`allowlist`** | — | Inspect current `allowlist.json` policy (edits require CLI `allow`). |
| **`status`** | `ensure_started` (`false`) | Inspect daemon state, `isolationMode`, `touchedApps`, and allowlist decisions. |
| **`doctor`** | — | Verify ChatGPT discovery, Codex CLI, OpenAI `codesign`, Sky service & cleanup tools. |

> [!TIP]
> **Host-aware transport**: In **Codex / Claude Code / Cursor / Terminal**, use the CLI (`codex-cu-bridge js ...`) for **~200–350 ms** warm calls. Inside **Antigravity / T3 Antigravity ACP** (where shell `run_command` backgrounds after `10 s`), use the `codex-cu` **MCP `js` tool** (`timeout_ms: 120000`, `save_images_only: true`) for `>6s` multi-step GUI workflows to eliminate `10s` async cutoffs completely.

---

## Usage

### 1. Batched JavaScript & `cuaExt` Helpers

Batch discovery, AX filtering, UI actions, waits, and final state readback into a **single** call:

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

`globalThis.cuaExt` is automatically bootstrapped into every `js` call:

| Helper | Behavior |
| :--- | :--- |
| **`cuaExt.queryAX(ax, query)`** | Case-insensitive `\|`-separated AX tree filter preserving `Window:` / ancestor context and original indices. |
| **`cuaExt.findIndex(ax, matcher)`** | Returns the integer index of the first matching AX line (`"\|"` alternation, string, RegExp, or predicate), or `null`. |
| **`await cuaExt.waitFor(app, matcher, opts)`** | Polls conditionally (`initialDelayMs`, `timeoutMs`, `intervalMs`) and returns `{ found, index, ax }` as soon as matched. |
| **`await cuaExt.wait(ms)`** | Brief async delay (`350 ms` default) for AppKit document transitions and `NSSavePanel` settles. |
| **`await cuaExt.typeSafe(app, text)`** | Routes printable ASCII via `typeText()`, non-ASCII/CJK/Emoji via `paste()`, and `\n`/`\t` via `pressKey()` (avoiding `openai/codex#27494`). |

Text items or cumulative replies exceeding `32 KB` / `800` lines spill to `~/Library/Caches/codex-cu-bridge/outputs/` (mode `0600`) with a compact head/tail preview (disable via `--full-output` or `full_output: true`). `CUA_EXT_BOOTSTRAP` detects read-through `Proxy` and non-extensible `cua.computer` targets introduced by `unified-computer-use 26.1201+` / `@oai/sky >= 0.8.1` (via `node:util` `types.isProxy` with pure-JS fallback for Node 18+ and sandboxed VMs) and safely skips `get_app_state` monkey-patching to avoid Proxy `[[Get]]` invariant errors, while preserving 350 ms `disableDiff` deduplication, action invalidation, and full-descriptor rollback protection on older mutable runtimes. For macOS `zh-Hans` / AppKit / `NSSavePanel` / Preview recipes, see [`skills/codex-cu-bridge/SKILL.md`](./skills/codex-cu-bridge/SKILL.md).

### 2. Local App Allowlist

Stored at `~/.config/codex-cu-bridge/allowlist.json` (mode `0600`) and hot-reloaded on every call:

```bash
codex-cu-bridge allow list
codex-cu-bridge allow add "com.apple.Notes"            # --auth enforces Touch ID once
codex-cu-bridge allow add "com.t3tools.*"                # glob patterns supported
codex-cu-bridge allow remove "com.apple.Notes"
codex-cu-bridge allow deny "com.apple.systempreferences"
codex-cu-bridge allow undeny "com.apple.systempreferences"
codex-cu-bridge allow mode allowlist                     # allowlist | ask | allow-all
codex-cu-bridge allow auth on                            # require Touch ID / macOS password on all edits
```

Unlisted or denied apps are safely **cancelled** (never permanently blocked) and return `[APPROVAL_REQUIRED]` with the exact display name and `bundleId` so the agent can ask the user first.

> [!NOTE]
> **`codex-cli 0.173+` session grants & fail-closed revocation**: To satisfy `codex-cli 0.173+` (tested through `0.174.0`, MCP `2026-07-28` 10-round `input_required` MRTR limit), the bridge emits structured `_meta["x-codex-turn-metadata"]` objects so `node_repl` persists per-session approvals instead of re-prompting on every UI action. Every `allow add / remove / deny / undeny / mode` mutation immediately coordinates session-grant revocation (`computer-use/sessions/<threadId>.toml` across isolated and resolved ambient `CODEX_HOME`s) with the running daemon and waits for in-flight calls to settle; mid-call policy drift forces single-use grants and invalidates cached files; unlink errors, wait timeouts, or unverified `stop` cleanup fail closed with a non-zero exit code and surface any remaining approval file paths.
>
> **Apps sharing a generic bundle ID (e.g. `com.github.Electron`)**: When multiple Electron apps share the same `bundleId`, `cua.getApp("com.github.Electron")` returns `Ambiguous app identifier` — pass the full `.app` bundle path (e.g. `cua.getApp("/Applications/wechatwebdevtools.app")`) or app name instead. Allowlist rules also match by display name, using the exact `appName` emitted in `[APPROVAL_REQUIRED]` (which may differ from localized `listApps()` labels). Under `"persist": "session"`, upstream `node_repl` caches session grants by `bundleId` until `codex-cu-bridge stop` clears the session file.

### 3. Session Lifecycle, Diagnostics & CLI Reference

```bash
codex-cu-bridge js [code | - | --file path]             # --title, --timeout-ms, --include-docs, --full-output, --json
codex-cu-bridge end [--no-ui-fallback]                   # Drain in-flight calls + cua_repl.turn_ended + silent AX pink-dot release
codex-cu-bridge release [app...]                         # Dismiss macOS pink dot & Software Cursor (--all, --touched-only, --dry-run, --force-ui)
codex-cu-bridge doctor [--json]                          # Verify ChatGPT, Codex CLI, OpenAI codesign, Sky service & cleanup helpers
codex-cu-bridge status [--start]                         # Show daemon, isolationMode, touchedApps, and allowlist status
codex-cu-bridge reset                                    # Reset persistent JS bindings in cua_repl
codex-cu-bridge docs                                     # Print cached full cua_repl API docs
codex-cu-bridge hook stop                                # Host Stop hook handler (ends turn quietly & prints {})
codex-cu-bridge stop                                     # End active turn, await child exit & verified session-approval cleanup, and stop daemon
```

<details>
<summary><strong>Environment Variables</strong></summary>

| Variable | Default | Description |
| :--- | :--- | :--- |
| `CODEX_HOME` | `~/.codex` | Ambient Codex installation directory used to discover `cua_repl` & `SkyComputerUseService` |
| `CODEX_CU_CODEX_BIN` | auto-detected | Override path to the `codex` binary |
| `CODEX_CU_TURN_IDLE_SEC` | `20` | Seconds of inactivity before automatic `turn_ended` & silent pink-dot cleanup |
| `CODEX_CU_IDLE_TIMEOUT_SEC` | `180` | Seconds of inactivity before the background daemon auto-exits |
| `CODEX_CU_MAX_OUTPUT_BYTES` | `32768` | Inline text output byte threshold before spilling to disk |
| `CODEX_CU_MAX_OUTPUT_LINES` | `800` | Inline text output line threshold before spilling to disk |
| `CUA_DRIVER_BIN` | auto-detected | Override path to `cua-driver` for `release` UI fallback |

</details>

---

## Host Pink-Dot Cleanup (Silent AX Release + `cua-driver` Fallback)

OpenAI's `SkyComputerUseService` enforces process-ancestry code-signature authorization on `SkyComputerUseClient turn-ended` (rejecting non-OpenAI relay parents with `senderProcessNotAuthenticated` / `RELAY_WITHOUT_TRUSTED_ANCESTOR` while still exiting `0`), and `@oai/sky`'s macOS runtime does not register a `cua_repl.turn_ended` handler. `codex-cu-bridge` therefore performs verified pink-dot cleanup through `sky-menu-inspector` using standard macOS Accessibility APIs:

| Host Environment | Cleanup Path | Behavior |
| :--- | :--- | :--- |
| **Hosts with macOS Accessibility** (T3 Code, Cursor, Terminal, iTerm2, Accessibility-granted Antigravity.app) | **`ax_menu_press`** (`end` / `end_turn` / `hook stop` / 20s idle / `release`) | Silently sends `AXPress` to `ChatGPT`'s `AXExtrasMenuBar -> Computer Use -> Stop Using <App>` for session-touched apps (localized names resolved dynamically via `NSWorkspace`). Handles ChatGPT's ~250–800 ms async menu-sync delay after fast `js` calls, moves **zero** cursors / popups / focus, needs no Apple Events, and polls until both menu items and `Software Cursor` reach `0` (`pinkDotCleared: true`). |
| **Hosts without macOS Accessibility** | **`cua_driver_ui` fallback** (explicit `end` / `end_turn` / `release`) | Automatically falls back to `cua-driver` + Vision OCR when `axTrusted: false`; if neither succeeds, truthfully returns `pinkDotCleared: false` instead of a false positive. |

> [!TIP]
> Each turn uses a fresh UUID `turnId` (`crypto.randomUUID()`), so releasing an app and starting a new turn — even across daemon restarts — never hits Sky's `"This application session has been explicitly stopped by the user for this turn"` blocklist. Run `codex-cu-bridge doctor` anytime to inspect `axTrusted`, `activeApps`, and `swCursor`.

---

## Benchmarks

`codex-cu-bridge` includes [`macOS-CU-Mini6`](./eval/README.md), a 6-task macOS evaluation suite grounded in **[macOSWorld](https://github.com/showlab/macosworld)**, **[MacAgentBench](https://github.com/JetAstra/MacAgentBench)**, and **[OS-Harm](https://github.com/tml-epfl/os-harm)** covering Calculator scientific mode, TextEdit native Save panels, Finder `xattr` tagging, Preview PDF visual grounding + rotation, cross-app workflows, and allowlist/cleanup invariants.

```bash
npm run check                  # Syntax check (src/bridge.mjs + eval/mini6.mjs)
npm test                       # 33 unit & integration tests (allowlist & revocation, 0.173+ MRTR metadata, Proxy-safe cuaExt bootstrap, TOML parsing, stop cleanup, touchedApps, spill, doctor, hooks)
npm run eval                   # Run automated macOS-CU-Mini6 regression suite (auto-cleans sandbox)
node eval/mini6.mjs prompts    # Export prompts for blind LLM agent evaluation
```

### Measured Performance (`macOS-CU-Mini6` · `v0.5.1` · 60Hz Display · macOS `zh-Hans`)

| Metric | Automated (`v0.5.1`) | T3 Subagent · Gemini 4 Neon (Medium) | T3 Subagent · Gemini 4 Neon (XHigh) | Antigravity.app · Gemini 4 Neon (Medium) | Antigravity.app · Gemini 4 Neon (XHigh) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Deterministic Pass Rate** | **6 / 6** | **6 / 6** | **6 / 6** | **6 / 6** | **6 / 6** |
| **First-Pass Rate** | **6 / 6** | 3 / 6 (50%) | **4 / 6 (67%)** | **4 / 6 (67%)** | **4 / 6 (67%)** |
| **10s Shell Async Cutoffs** | **0** | **0** *(down from 6)* | **0** | **0** | **0** |
| **Full Active Run Time** | **38.5 s** *(-35.9% vs `v0.5.0`)* | **6m 05s (365.2 s)** *(uninterrupted)* | **10m 44s (644.4 s)** | **6m 39s (399.0 s)** | **10m 02s (602.0 s)** |
| **Task Wall-Clock (T1–T6)** | **38.5 s** | ~4m 28s (~268.0 s) | **2m 56s (175.8 s)** | 3m 41s (221.0 s) | 4m 03s (243.0 s) |
| **Core GUI Wall-Clock (T1–T5)** | **38.1 s** | ~4m 04s (~244.0 s) | **2m 36s (155.7 s)** | **2m 17s (137.0 s)** | 3m 30s (210.0 s) |
| **Bridge Calls (T1–T6 / T1–T5)** | **9 / 5** | 17 / 14 | **13 / 10** | 17 / 8 | **13 / 10** |
| **Allowlist Block (`denied` / `unlisted`)** | **76.7 / 76.2 ms** | 3 / 2 ms | 51 / 2 ms | 3 / 2 ms | 90 / 4 ms |
| **Host Grader `end` (`skyNotify`)** | **180.4 ms (`113 ms`)** | 185.9 ms (`116 ms`) | **175.3 ms (`106 ms`)** | Blocked by TCC¹ (`1,020 ms`) | Blocked by TCC¹ (`1,021 ms`) |

> <sup>1</sup> The `v0.5.1` benchmark rows above were recorded before the silent `AXExtrasMenuBar` cleanup fix, when `end` still invoked `SkyComputerUseClient turn-ended` (which exited `0` while being rejected by `SkyComputerUseService` with `RELAY_WITHOUT_TRUSTED_ANCESTOR`, and hit TCC Apple Events blocks on standalone `Antigravity.app`). On current `main`, `end` / `end_turn` / `release` clear the pink dot and `Software Cursor` silently via `ax_menu_press` (`~1.1 s` verified teardown, `pinkDotCleared: true`, `softwareCursorOnScreen: 0`) across both T3 Code and standalone `Antigravity.app`. See [`eval/README.md`](./eval/README.md) for the full `v0.5.1` vs `v0.5.0` vs `v0.4.1` active-time breakdown and `GPT-6.1 Terra` reference numbers.

---

## Known Limitations

> [!IMPORTANT]
> - **Native macOS apps only (`cua.getApp(...)`)**: Codex's turn-scoped browser plugin (`cua.getTab` / `@oai/browser-desktop`) requires an active Codex LLM turn and returns `Cannot verify browser access without the current turn` under `mcpServer/tool/call`. Use Playwright or Chrome DevTools MCP for web pages.
> - **macOS only**: relies on macOS `SkyComputerUseService`, Accessibility APIs, and CoreGraphics / Vision helpers.

---

## Comparison

| Project | Footprint | Protocol | Browser Support | Governance & Cleanup |
| :--- | :--- | :--- | :---: | :--- |
| **[amontlabs/lcu](https://github.com/amontlabs/lcu)** | Full decoupling suite | Custom broker + extension | Yes (Chrome ext.) | Touch ID approval & Claude Code UI mods |
| **[tmustier/codex-computer-use-mcp](https://github.com/tmustier/codex-computer-use-mcp)** | MCP + Pi adapter | Computer Use broker | Yes | Broker-managed |
| **`codex-cu-bridge`** *(this repo)* | **Single ESM file, 0 npm deps** | **Official `codex app-server` JSON-RPC (isolated)** | Native apps only | **Hot-reload JSON allowlist + Touch ID `allow auth` + silent AX pink-dot cleanup + `cua-driver` fallback + `doctor` + Mini6 eval** |

---

## Repository Layout

```text
codex-cu-bridge/
├── src/bridge.mjs                    # Core CLI, Unix-socket daemon, MCP server & allowlist engine
├── native/sky-menu-inspector.swift   # Native Swift helper: silent AXExtrasMenuBar cleanup, Vision OCR & Touch ID auth
├── skills/codex-cu-bridge/SKILL.md   # Agent Skill & macOS AppKit / zh-Hans reliability playbook
├── eval/                             # macOS-CU-Mini6 benchmark runner, graders & telemetry reports
├── test/                             # Zero-dependency node:test suite (33 unit & integration tests)
└── install.sh                        # Installer for ~/.local/bin/codex-cu-bridge, --skills & --hooks
```

## License

[MIT](./LICENSE)
