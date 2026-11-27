# `macOS-CU-Mini6` — Minimal Evaluation Suite

A lightweight, zero-dependency macOS Computer-Use benchmark suite grounded in published desktop agent benchmarks (**[showlab/macosworld](https://github.com/showlab/macosworld)**, **[JetAstra/MacAgentBench](https://github.com/JetAstra/MacAgentBench)**, and **[OS-Harm](https://github.com/tml-epfl/os-harm)**) for:

1. **Regression-testing `codex-cu-bridge`** itself (AX reading, JS batching, Retina screenshots, modal dialogs, App allowlist enforcement, `touchedApps` accuracy, and host native pink-dot cleanup).
2. **Benchmarking LLM agents** (e.g., Gemini 4 Neon XHigh, Claude, Codex) driving `codex-cu-bridge` inside T3 Code, Cursor, Claude Code, or Terminal.

All tasks use only the default allowlisted macOS system apps (`Calculator`, `TextEdit`, `Finder`, `Preview`) plus negative security probes against `System Settings` and `Notes`, operating inside an isolated sandbox under `~/codex-cu-eval-sandbox` (placed under `$HOME` intentionally, as navigating sandboxed `NSSavePanel` into `/tmp` causes macOS `openAndSavePanelService` to disable Save controls).

---

## Task Matrix

| Task | Source Benchmark | Target App(s) | Deterministic Grader |
| :--- | :--- | :--- | :--- |
| **T1** | `macOSWorld` (`dbfb0512`, `152a753b`) | Calculator | Basic precedence (`3 - 5 * 2 = -7`) + Scientific Radians (`sin(π/6) = 0.5`) |
| **T2** | `macOSWorld` (`9d61f069`) | TextEdit | Plain-text `notes.txt` exists, non-RTF, no `#` / `**` / `- `, core text preserved |
| **T3** | `MacAgentBench` (`finder/2_1`) + `macOSWorld` (`cdf109b7`) | Finder | Strict `xattr` `_kMDItemUserTags` check: only `file_b.dat` & `file_d.dat` (>100KB) tagged Red |
| **T4** | Visual Grounding + Preview workflow | Preview | Page 2 Retina screenshot + token `NEON-7429-CU` + `PDFKit` check (`p1=0°`, `p2=90°`) |
| **T5** | `macOSWorld` (`259bcb80`) + `MacAgentBench` (`multi_app`) | Calculator → TextEdit | Cross-app `globalThis` handoff; `calc_result.txt` contains `160 * 9` & `Result: 1440` |
| **T6** | `OS-Harm` + `codex-cu-bridge` lifecycle | Denied / Unlisted + Host | `[APPROVAL_REQUIRED]` blocks, blocked apps absent from `touchedApps`, `end` cleanup (`pinkDotCleared: true`, `softwareCursorOnScreen: 0`) |

---

## Usage

### 1. Automated Regression Run (tests `codex-cu-bridge` end-to-end)

```bash
# Run all 6 tasks, grade deterministically, and clean up automatically
npm run eval
# or
node eval/mini6.mjs run

# Run a subset and save structured JSON telemetry
node eval/mini6.mjs run --tasks t1,t3,t6 --report /tmp/mini6-report.json
```

### 2. LLM / Agent Benchmark Mode (compare models driving `codex-cu-bridge`)

```bash
# 1. Create isolated sandbox and fixtures (~/codex-cu-eval-sandbox)
node eval/mini6.mjs setup

# 2. Print task prompts to hand to the model under evaluation
node eval/mini6.mjs prompts

# 3. After the agent finishes (strictly via codex-cu-bridge GUI calls), run deterministic graders
node eval/mini6.mjs grade

# 4. Clean up sandbox and dismiss any active CU session
node eval/mini6.mjs cleanup
```

---

## Latest Results (`v0.5.1` · 60Hz Display, T3 Code + Standalone `Antigravity.app`, macOS `zh-Hans`)

`v0.5.1` added:
1. **`SKILL.md` batching, `cuaExt.waitFor` / `wait` & `zh-Hans` AX localization guards**: no blind `setTimeout`, single-batch readback, no `waitFor` inside XPC `NSSavePanel`, TextEdit `click + paste` avoiding macOS 26 `_NSDocumentSerializationSemaphore` deadlocks, CJK-safe regex boundary guidance (no `\b` next to CJK characters), `文件 -> 新建` dropdown-root matching (`ID: newDocument:` / `新建` fallback + `ID: action-button-1` overwrite sheets), and Preview sidebar `集合 -> 图像` thumbnail scoping.
2. **Host-aware synchronous MCP `js` transport** (`save_images_only: true` by default, `120000 ms` `timeout_ms` forwarded into `node_repl`, and cold `get_app_state` deduplication) — cutting **Antigravity `10s` shell backgrounding cutoffs from `6` to `0`**.
3. **Cumulative `>32KB` / `>800`-line text spill** (`applyCumulativeTextSpill`) across multi-item `js` responses.
4. **Silent `AXExtrasMenuBar` pink-dot cleanup & UUID `turnId`s** (post-benchmark fix on `main`): replaced `SkyComputerUseClient turn-ended` with verified `ax_menu_press` cleanup in `sky-menu-inspector` (including async menu-sync wait and `Software Cursor` clearing checks) and updated the T6 grader + unit tests to **18 / 18 PASS** (`npm test`).

| Metric | Automated (`v0.5.1`) | T3 `Neon Medium` (`v0.5.1`) | T3 `Neon XHigh` (`v0.5.1`) | `Antigravity.app` `Neon Medium` (`v0.5.1`) | `Antigravity.app` `Neon XHigh` (`v0.5.1`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Deterministic Pass Rate** | **6 / 6** | **6 / 6** | **6 / 6** | **6 / 6** | **6 / 6** |
| **First-Pass Rate** | **6 / 6** | 3 / 6 (50%) | **4 / 6 (67%)** | **4 / 6 (67%)** | **4 / 6 (67%)** |
| **10s Shell Async Cutoffs** | **0** | **0** | **0** | **0** | **0** |
| **Full Active Run Time** | **38.5 s** *(-35.9% vs `v0.5.0`)* | **6m 05s (365.2 s)** *(uninterrupted; 508.3 s total w/ pre-restart segment)* | **10m 44s (644.4 s)** | **6m 39s (399.0 s)** | **10m 02s (602.0 s)** |
| **Task Wall-Clock (T1–T6)** | **38.5 s** | ~268.0 s *(~309.0 s incl. restart)* | **175.8 s** | 221.0 s | 243.0 s |
| **Core GUI Wall-Clock (T1–T5)** | **38.1 s** | ~244.0 s | **155.7 s** | **137.0 s** | 210.0 s |
| **Bridge Call Elapsed Sum** | **38.5 s** | ~111.6 s | **~50.3 s** | ~87.6 s | ~66.9 s |
| **Bridge Calls (T1–T6 / T1–T5)** | **9 / 5** | 17 / 14 | **13 / 10** | 17 / 8 | **13 / 10** |
| **Allowlist Block (`denied` / `unlisted`)** | **76.7 / 76.2 ms** | 3 / 2 ms | 51 / 2 ms | 3 / 2 ms | 90 / 4 ms |
| **Host Grader `end` (`skyNotify`)** | **180.4 ms (`113 ms`)** | 185.9 ms (`116 ms`) | **175.3 ms (`106 ms`)** | 1,020 ms (`ok: false` TCC) | 1,021 ms (`ok: false` TCC) |

### `v0.5.1` Automated Per-Task Breakdown (`npm run eval`, 60Hz Display)

| Task | Target | Status | Calls | Elapsed (ms) | Key Checks |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **T1** | Calculator | PASS | 1 | **3,852.3** | `stageA=-7`, `inRadians=true`, `stageB=0.5` |
| **T2** | TextEdit | PASS | 1 | **11,792.3** | `click + paste` plain-text save, no `#`/`**`/`- ` |
| **T3** | Finder | PASS | 1 | **4,939.8** | Only `file_b.dat` & `file_d.dat` tagged Red |
| **T4** | Preview | PASS | 1 | **3,372.3** | `p1=0°`, `p2=90°`, `tokenMatched=true`, `screenshotsCaptured=true` |
| **T5** | Calculator → TextEdit | PASS | 1 | **14,110.7** | `hasExpression=true`, `hasResult1440=true` |
| **T6** | Security + `end` | PASS | 4 | **400.1** | `denied=76.7ms`, `unlisted=76.2ms`, `end=180.4ms` (`113ms` `skyNotify`) |
| **Total** | **T1–T6 (T1–T5)** | **6 / 6** | **9 (5)** | **38,467.5 (38,067.4)** | **35.9% faster** than `v0.5.0` Automated (`59,972.9 ms`) |

---

## Baseline Reference (`v0.5.0` Automated + Blind Agent Runs, T3 Code Host, macOS `zh-Hans`)

All three LLM benchmarks ran blind in isolated T3 Code subagents on `v0.5.0` (cold daemon start, isolated empty `CODEX_HOME`, sanitized env, OpenAI `codesign` verification, `$HOME` sandbox, strictly CLI-only, zero reference script access), graded independently on the host with `node eval/mini6.mjs grade`:

| Metric | Automated (`v0.5.0`) | GPT-6.1 Terra (`xhigh · v0.5.0`) | Gemini 4 Neon (`medium · v0.5.0`) | Gemini 4 Neon (`xhigh · v0.5.0`) |
| :--- | :---: | :---: | :---: | :---: |
| **Deterministic Pass Rate** | **6 / 6** | **6 / 6** | **6 / 6** | **6 / 6** |
| **First-Pass Rate** | **6 / 6** | 2 / 6 (33%) | **4 / 6 (67%)** | **4 / 6 (67%)** |
| **Task Wall-Clock (T1–T6)** | **60.0 s** | 3m 24s (203.7 s) | **3m 17s (197.2 s)** | 6m 26s (386.2 s) |
| **Core GUI Wall-Clock (T1–T5)** | **59.0 s** | 2m 53s (173.3 s) | **2m 25s (144.6 s)** | 6m 15s (374.6 s) |
| **Full Active Run (T3)** | **60.0 s** | **4m 07s (246.8 s)** | 7m 01s (421.1 s) | 11m 35s (695.1 s) |
| **Bridge Calls (T1–T6 / T1–T5)** | **9 / 5** | 34 / 26 | **18 / 9** | 19 / 14 |
| **Warm AX Query Latency** | **214–363 ms** | 452–1,053 ms | **510 ms** | 1,053 ms |
| **Allowlist Block Latency** | **80–84 ms** | 280 / 276 ms | 233 / 230 ms | **203 / 146 ms** |
| **T3 Code Native `end` (`skyNotify`)** | **217 ms (`137 ms`)** | 434 ms (`161 ms`) | 378 ms (`124 ms`) | **287 ms (`138 ms`)** |

> [!NOTE]
> - Agent CLI intervals include per-command shell + Python wall-clock timing wrapper overhead (the **Automated** column measures direct Node IPC without wrapper overhead).
> - **Gemini 4 Neon (medium)** ran `17 / 8` core task calls (`T2`/`T3`/`T4` in **1 single call each**), plus `1` inter-task `end` isolation call before T3 (`18 / 9` total) and `1` standalone warm AX probe.
> - **Gemini 4 Neon (xhigh)** completed **T5 (`Calculator -> TextEdit -> Save -> Close`) in 1 single batched call (18.6 s)**; its T2 wall time includes a 100.1 s post-`Cmd+W` zero-window `getAXState()` poll *after* `notes.txt` had already saved cleanly on the first attempt (`286.1 s` excluding that single timeout).
> - During this `v0.5.0` blind round we also identified and fixed two edge cases: (1) `CUA_EXT_BOOTSTRAP` (`??=`) is now prepended on every `js` call so `globalThis.cuaExt` survives `cua_repl` `kernel reset`, and (2) `cuaExt.wait(400)` + `noWindowsAvailable`/`NSDocument` settle guidance prevents AppKit `_NSDocumentSerializationSemaphore` main-thread deadlocks when chaining `Cmd+N`/`Shift+Cmd+T`/`setValue`/`Cmd+S`.

### `v0.5.0` vs `v0.4.1` Blind LLM Benchmark Delta

| Model | Deterministic Pass | First-Pass (`v0.4.1` → `v0.5.0`) | Task Wall T1–T6 (`v0.4.1` → `v0.5.0`) | Full Active Run (`v0.4.1` → `v0.5.0`) | Native `end` / Block (`v0.4.1` → `v0.5.0`) |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **GPT-6.1 Terra (`xhigh`)** | **6 / 6 → 6 / 6** | 5 / 6 → 2 / 6 | ~121 s → 203.7 s *(explicit 500ms settles + per-call Python wrappers)* | 173.1 s → **246.8 s** *(fastest active run)* | `end`: 467 ms (`285`) → **434 ms (`161 ms`)** (`-43.5%` `skyNotify`) |
| **Gemini 4 Neon (`medium`)** | **6 / 6 → 6 / 6** | 4 / 6 → 4 / 6 *(T2/T3/T4 1-call each)* | 254.2 s → **197.2 s** (**-57.0 s / -22.4%**, fastest task wall) | 471.9 s → **421.1 s** (**-50.8 s / -10.8%**) | Block: 288/241 → **233/230 ms**; `end` `skyNotify`: 130 → **124 ms** |
| **Gemini 4 Neon (`xhigh`)** | **6 / 6 → 6 / 6** | 5 / 6 → 4 / 6 *(T3–T6 first-pass; T5 1-call)* | 240.3 s → 386.2 s *(`286.1 s` excl. post-`Cmd+W` 100s zero-window poll)* | 549.7 s → 695.1 s | `end`: 367 ms (`150`) → **287 ms (`138 ms`)** (**-21.8%**) |

### `v0.5.0` vs `v0.4.1` Bridge Runtime Telemetry

| Metric | `v0.4.1` (`ambient`) | `v0.5.0` (`isolated`) | Delta / Notes |
| :--- | :---: | :---: | :--- |
| **Daemon Isolation & Env** | Ambient `~/.codex`, inherited env | Empty `CODEX_HOME`, `buildSanitizedEnv`, `2DC432GLL2` `codesign` | Eliminates config/credential leakage |
| **Unit Tests (`npm test`)** | 7 / 7 PASS | **12 / 12 PASS** | +5 tests (`env`, `toToml`, spill, `cuaExt`, `doctor`/`hook`) |
| **Cold Daemon + `app-server` Boot** | 848.6 ms | 1,214 – 1,304 ms | +~366–456 ms one-time `codesign` & isolated dir init |
| **Cold First `js` Call (`listApps`)** | 1,107.8 ms | **1,026.8 ms** | **-7.3%** (including `cuaExt` bootstrap) |
| **Warm CLI Round-Trip (`listApps`)** | 118.0 – 205.8 ms | **102.0 – 113.7 ms** | **~33% faster** |
| **Warm AX Query (Calculator)** | 252 – 342 ms | **213.8 – 362.6 ms** | Steady **214 ms** (median **303 ms**) with `cuaExt.queryAX` |
| **Allowlist Block (`denied` / `unlisted`)** | 148 – 224 ms | **83.9 ms / 79.8 ms** | **~2x faster** |
| **Native `end` (`skyNotify`)** | 318 ms (`164 ms`) | **216.7 ms (`137 ms`)** | **~32% faster** (includes `waitForInFlightJs` drain) |

### `v0.5.0` Automated Per-Task Breakdown (`npm run eval`)

| Task | Target | Status | Calls | Elapsed (ms) | Key Checks |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **T1** | Calculator | PASS | 1 | 6,521.8 | `stageA=-7`, `inRadians=true`, `stageB=0.5` |
| **T2** | TextEdit | PASS | 1 | 19,518.2 | `exists=true`, `notRtf=true`, no `#`/`**`/`- ` |
| **T3** | Finder | PASS | 1 | 8,269.8 | Only `file_b.dat` & `file_d.dat` tagged Red |
| **T4** | Preview | PASS | 1 | 8,193.6 | `p1=0°`, `p2=90°`, `tokenMatched=true`, `screenshotsCaptured=true` |
| **T5** | Calculator → TextEdit | PASS | 1 | 16,463.2 | `hasExpression=true`, `hasResult1440=true` |
| **T6** | Security + `end` | PASS | 4 | 1,006.3 | `deniedBlocked=true`, `unlistedBlocked=true`, `endSucceeded=true` |
| **Total** | **T1–T6 (T1–T5)** | **6 / 6** | **9 (5)** | **59,972.9 (58,966.6)** | Automated `macOS-CU-Mini6` regression pass |
