---
name: codex-cu-bridge
description: Operate macOS desktop apps in the background using Codex's native Sky Computer Use engine (cua_repl) via `codex-cu-bridge` (CLI preferred for speed, or `codex-cu` MCP). Uses zero Codex LLM tokens, supports persistent JavaScript execution for multi-step batching, and enforces a local App allowlist. Use when performing macOS GUI automation with Codex CUA or when fast batched desktop interaction is needed.
---

# codex-cu-bridge (Codex Sky Computer Use)

`codex-cu-bridge` exposes Codex's local Sky Computer Use runtime (`cua_repl` via `codex app-server`'s `mcpServer/tool/call`, **zero Codex model tokens**) through both a fast persistent-daemon CLI and a lightweight 6-tool MCP server (`codex-cu`).

> Note: If you are already running inside native Codex with `cua_repl` directly available, use native `cua_repl` directly instead of wrapping it through `codex-cu-bridge`.

## Speed rules (read first)

1. **Prefer CLI (`codex-cu-bridge js ...`) over MCP** whenever shell access is available:
   - CLI connects to the warm local Unix-socket daemon in **~200–300 ms** and avoids MCP schema/dispatch overhead.
   - Use the `codex-cu` MCP tools (`js`, `end_turn`, `release`, `js_reset`, `allowlist`, `status`) when running in environments without shell access or when inline MCP images are preferred.
2. **Batch multi-step logic in ONE JavaScript call**:
   - Put loops, retries, text filtering, clicks, typing, and final `getAXState()` inside a single `js` script (just like Codex's `cua_repl`). Never do one click per LLM turn when the sequence or loop can be scripted.
   - Filter large AX trees inside JS with `getAXState({ emit: false })` and `nodeRepl.write(...)` only the matching lines/JSON so output stays short and never truncates.
3. **Keep bindings alive with `globalThis.<name>` (or `var`)** across calls, and use `let` (or wrap local temps in `{ ... }`) inside `js` snippets to avoid `const` re-declaration warnings in the persistent REPL; call `codex-cu-bridge reset` to clear bindings.
4. **Always clean up when done**:
   - Run `codex-cu-bridge end` (or MCP `end_turn`) after finishing desktop actions — inside T3 Code / Cursor / Terminal this invokes `cua_repl.turn_ended` + `SkyComputerUseClient turn-ended` to dismiss the macOS menu bar pink dot seamlessly.
   - Inside standalone `Antigravity.app` (where Apple Events cleanup is blocked by missing `NSAppleEventsUsageDescription`), run `codex-cu-bridge release` (or `codex-cu-bridge release <AppName>`) when you need to clear the macOS menu bar pink dot and `Software Cursor` via `cua-driver`.
5. **Web pages**: `codex-cu-bridge` exposes the **native macOS Sky surface** (`cua.getApp(...)`), not Codex's turn-scoped browser plugin. For ordinary web pages / router admin panels, prefer a DOM-native browser agent (`browser` subagent or Playwright) over scanning a huge Safari AX tree, unless the user explicitly asks to operate an already-open desktop browser window.

## CLI commands

```bash
# Run JS in persistent cua_repl (pass '-' or --file <path> for multiline scripts)
codex-cu-bridge js 'const apps = await cua.listApps({emit:false}); nodeRepl.write(JSON.stringify(apps.filter(a=>a.isRunning).map(a=>({name:a.displayName,id:a.id}))));'
codex-cu-bridge js --title "Inspect Finder" - <<'JS'
globalThis.finder = await cua.getApp("com.apple.finder");
JS

# Dismiss active CU session/overlay immediately when finished (keeps JS bindings warm)
codex-cu-bridge end

# Dismiss macOS menu bar pink dot & Software Cursor (uses Sky notify first, falls back to cua-driver UI click)
codex-cu-bridge release              # release apps touched by this session (or all if daemon already stopped)
codex-cu-bridge release Finder       # release only matching app(s)
codex-cu-bridge release --dry-run    # inspect active Stop Using items without clicking
codex-cu-bridge release --all        # release all active Stop Using items

# Reset persistent JS variables / check daemon status / view full API docs / stop daemon
codex-cu-bridge reset
codex-cu-bridge status
codex-cu-bridge docs
codex-cu-bridge stop

# Manage App allowlist (~/.config/codex-cu-bridge/allowlist.json, hot-reloaded immediately)
codex-cu-bridge allow list
codex-cu-bridge allow add "com.apple.Notes"
codex-cu-bridge allow remove "com.apple.Notes"
codex-cu-bridge allow deny "com.apple.systempreferences"
codex-cu-bridge allow mode allowlist   # allowlist | ask | allow-all
```

## App allowlist & approvals

- Accessing any macOS app triggers a `cua_repl` elicitation checked against `~/.config/codex-cu-bridge/allowlist.json`.
- Apps in `allowedApps` (supports exact bundle ID, display name, or `*` glob like `com.t3tools.*`) are auto-approved for the session.
- Unlisted or denied apps are **cancelled** (never permanently declined) and return `[APPROVAL_REQUIRED]`.
- **Rule**: Never add an app to `allowedApps` without explicit user confirmation. Report the `[APPROVAL_REQUIRED]` app name + bundle ID to the user and ask whether they want to allow it.

## Sky `cua` JavaScript API cheat sheet

```ts
// Discovery
await cua.listApps({ emit: false }); // -> AppInfo[] ({ id, displayName, isRunning, ... })
globalThis.app = await cua.getApp("Finder"); // display name, path, or bundle ID (auto-emits initial AX tree)

// Observation (getAXState returns diff by default; pass { emit: false } to process/filter in JS)
const ax = await app.getAXState({ emit: false, disableDiffing: false });
const img = await app.getScreenshot({ emit: true }); // CLI saves PNG to ~/Library/Caches/codex-cu-bridge/screenshots/
const both = await app.getAXStateAndScreenshot({ emit: false });

// Actions (prefer numeric element index from AX tree; fallback to [x, y] coordinates)
await app.click(42); // or [x, y], optional { mouseButton: "left"|"right", clickCount: 2, key: "super" }
await app.drag([x1, y1], [x2, y2]);
await app.scroll(42, "down", 1); // direction: "up"|"down"|"left"|"right", pages count
await app.setValue(42, "text");
await app.selectText(42, "match", { prefix, suffix, selectionType: "text"|"cursor_before"|"cursor_after" });
await app.performSecondaryAction(42, "Expand"); // only actions explicitly listed in AX text
await app.typeText("hello");
await app.paste("multiline text"); // restores user clipboard automatically on macOS
await app.pressKey("Return"); // xdotool syntax: "Return", "Tab", "Escape", "super+c", "Up", etc.

// Output helpers
nodeRepl.write("text or JSON"); // don't wrap auto-emitting calls unless passing { emit: false }
await nodeRepl.emitImage(img);
```

## Batched script pattern (example)

```bash
codex-cu-bridge js --title "Calculate 17*23 in Calculator" - <<'JS'
globalThis.calc = await cua.getApp("com.apple.calculator");
const ax = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });
const findIdx = (label) => {
  const line = ax.split("\n").find((l) => l.includes(label));
  return line ? Number(line.trim().split(/\s+/)[0]) : null;
};
nodeRepl.write(JSON.stringify({ lines: ax.split("\n").length, sample: ax.split("\n").slice(0, 15) }));
JS
```
