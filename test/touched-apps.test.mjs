import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  CUA_EXT_BOOTSTRAP,
  applyCumulativeTextSpill,
  buildSanitizedEnv,
  createCuaExtHelpers,
  evaluateEndTurnCleanup,
  expandTargetTokens,
  getRuntimeHints,
  isNotApprovedContent,
  matchesReleaseTarget,
  parseStopUsingLabel,
  resolveMcpJsParams,
  resolvePersistentTmpDir,
  shouldRecordTouchedSurfaceApp,
  spillLargeTextIfNeeded,
  toToml,
  waitForDaemonReady,
} from "../src/bridge.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..");
const BRIDGE_PATH = path.join(REPO_ROOT, "src", "bridge.mjs");
const INSTALL_SH_PATH = path.join(REPO_ROOT, "install.sh");

test("isNotApprovedContent detects Sky denial and APPROVAL_REQUIRED markers", () => {
  assert.equal(
    isNotApprovedContent([{ type: "text", text: "Computer Use was not approved to use Notes" }]),
    true,
  );
  assert.equal(
    isNotApprovedContent([
      { type: "text", text: '[APPROVAL_REQUIRED] Blocked access to "System Settings" (com.apple.systempreferences)' },
    ]),
    true,
  );
  assert.equal(isNotApprovedContent([{ type: "text", text: 'Window: "计算器", App: 计算器.' }]), false);
});

test("shouldRecordTouchedSurfaceApp rejects apps blocked by allowlist or denylist", () => {
  assert.equal(
    shouldRecordTouchedSurfaceApp({
      surfaceAppId: "com.apple.systempreferences",
      elicitations: [
        {
          appId: "com.apple.systempreferences",
          appName: "System Settings",
          decision: "cancel",
          reason: "denied_by_rule:com.apple.systempreferences",
        },
      ],
      rawIsError: true,
      content: [{ type: "text", text: "Computer Use was not approved to use System Settings" }],
      alreadyTouched: false,
    }),
    false,
  );

  assert.equal(
    shouldRecordTouchedSurfaceApp({
      surfaceAppId: "com.apple.Notes",
      elicitations: [
        {
          appId: "com.apple.Notes",
          appName: "Notes",
          decision: "cancel",
          reason: "not_in_allowlist",
        },
      ],
      rawIsError: true,
      content: [{ type: "text", text: "Computer Use was not approved to use Notes" }],
      alreadyTouched: false,
    }),
    false,
  );
});

test("shouldRecordTouchedSurfaceApp rejects cached unapproved errors without new elicitation", () => {
  assert.equal(
    shouldRecordTouchedSurfaceApp({
      surfaceAppId: "com.apple.Notes",
      elicitations: [],
      rawIsError: true,
      content: [{ type: "text", text: "Computer Use was not approved to use Notes" }],
      alreadyTouched: false,
    }),
    false,
  );
});

test("shouldRecordTouchedSurfaceApp accepts approved and previously touched apps", () => {
  assert.equal(
    shouldRecordTouchedSurfaceApp({
      surfaceAppId: "com.apple.calculator",
      elicitations: [
        {
          appId: "com.apple.calculator",
          appName: "Calculator",
          decision: "accept",
          reason: "allowed_by_rule:com.apple.calculator",
        },
      ],
      rawIsError: false,
      content: [{ type: "text", text: 'Window: "计算器", App: 计算器.' }],
      alreadyTouched: false,
    }),
    true,
  );

  // Subsequent warm call on already-approved app (session-persisted, no new elicitation)
  assert.equal(
    shouldRecordTouchedSurfaceApp({
      surfaceAppId: "com.apple.calculator",
      elicitations: [],
      rawIsError: false,
      content: [{ type: "text", text: "ok" }],
      alreadyTouched: true,
    }),
    true,
  );
});

test("shouldRecordTouchedSurfaceApp uses latest matching elicitation decision", () => {
  assert.equal(
    shouldRecordTouchedSurfaceApp({
      surfaceAppId: "com.apple.Notes",
      elicitations: [
        { appId: "com.apple.Notes", appName: "Notes", decision: "cancel", reason: "not_in_allowlist" },
        { appId: "com.apple.Notes", appName: "Notes", decision: "accept", reason: "allowed_by_rule:com.apple.Notes" },
      ],
      rawIsError: false,
      content: [{ type: "text", text: "ok" }],
      alreadyTouched: false,
    }),
    true,
  );

  assert.equal(
    shouldRecordTouchedSurfaceApp({
      surfaceAppId: "com.apple.Notes",
      elicitations: [
        { appId: "com.apple.Notes", appName: "Notes", decision: "accept", reason: "allowed_by_rule:com.apple.Notes" },
        { appId: "com.apple.Notes", appName: "Notes", decision: "cancel", reason: "denied_by_rule:com.apple.Notes" },
      ],
      rawIsError: true,
      content: [{ type: "text", text: "Computer Use was not approved to use Notes" }],
      alreadyTouched: true,
    }),
    false,
  );
});

test("shouldRecordTouchedSurfaceApp ignores empty or blank surfaceAppId", () => {
  assert.equal(shouldRecordTouchedSurfaceApp({ surfaceAppId: "" }), false);
  assert.equal(shouldRecordTouchedSurfaceApp({ surfaceAppId: "   " }), false);
  assert.equal(shouldRecordTouchedSurfaceApp({ surfaceAppId: null }), false);
});

test("getRuntimeHints returns actionable recovery hints for known Sky errors only when isError=true", () => {
  assert.deepEqual(
    getRuntimeHints({ isError: false, content: [{ type: "text", text: "timeoutReached" }] }),
    [],
  );

  const stale = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "The user changed '/System/Applications/TextEdit.app'. Re-query the latest state with `get_app_state` before sending more actions." }],
  });
  assert.equal(stale.length, 1);
  assert.match(stale[0], /getAXState/);

  const stopped = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "This application session has been explicitly stopped by the user for this turn." }],
  });
  assert.equal(stopped.length, 1);
  assert.match(stopped[0], /codex-cu-bridge end/);

  const timedOut = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "Computer Use server error -10005: timeoutReached" }],
  });
  assert.equal(timedOut.length, 1);
  assert.match(timedOut[0], /NSSavePanel/);

  const noWindows = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "Computer Use server error -10005: noWindowsAvailable" }],
  });
  assert.equal(noWindows.length, 1);
  assert.match(noWindows[0], /cuaExt\.wait\(400\)/);
  assert.match(noWindows[0], /pkill -9/);

  const nullIdx = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "coordinate must include finite x and y coordinates" }],
  });
  assert.equal(nullIdx.length, 1);
  assert.match(nullIdx[0], /First Text View/);

  const shotBlocked = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "Screenshot unavailable" }],
  });
  assert.equal(shotBlocked.length, 1);
  assert.match(shotBlocked[0], /Escape/);

  const bareMod = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "keyPressIncludedNoNonModifierKeys" }],
  });
  assert.equal(bareMod.length, 1);
  assert.match(bareMod[0], /setValue/);

  const stuckPipe = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "Sky Computer Use native pipe startup failed" }],
  });
  assert.equal(stuckPipe.length, 1);
  assert.match(stuckPipe[0], /SkyComputerUseService/);

  const browserGate = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "Cannot verify browser access without the current turn" }],
  });
  assert.equal(browserGate.length, 1);
  assert.match(browserGate[0], /Playwright/);

  const forbidden = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "Computer Use is not allowed to use the app 'com.apple.Terminal'" }],
  });
  assert.equal(forbidden.length, 1);
  assert.match(forbidden[0], /restricted targets/i);

  const scErr = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "Error Domain=com.apple.ScreenCaptureKit.SCStreamErrorDomain Code=-3811" }],
  });
  assert.equal(scErr.length, 1);
  assert.match(scErr[0], /cua\.getApp/);
});

test("buildSanitizedEnv strips API keys and harness secrets while preserving safe locale/home vars", () => {
  const sanitized = buildSanitizedEnv({
    env: {
      PATH: "/usr/bin:/bin",
      USER: "tester",
      LANG: "en_US.UTF-8",
      OPENAI_API_KEY: "sk-secret",
      ANTHROPIC_API_KEY: "ant-secret",
      CLAUDE_CODE_SESSION_ID: "sess-123",
      GITHUB_TOKEN: "ghp_secret",
      SECRET_FOO: "bar",
    },
    home: "/Users/tester",
    codexHome: "/Users/tester/.codex-isolated",
    tmpDir: "/tmp/cu-test",
  });
  assert.equal(sanitized.HOME, "/Users/tester");
  assert.equal(sanitized.CODEX_HOME, "/Users/tester/.codex-isolated");
  assert.equal(sanitized.TMPDIR, "/tmp/cu-test");
  assert.equal(sanitized.PATH, "/usr/bin:/bin");
  assert.equal(sanitized.LANG, "en_US.UTF-8");
  assert.equal(sanitized.USER, "tester");
  assert.equal(sanitized.OPENAI_API_KEY, undefined);
  assert.equal(sanitized.ANTHROPIC_API_KEY, undefined);
  assert.equal(sanitized.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(sanitized.GITHUB_TOKEN, undefined);
  assert.equal(sanitized.SECRET_FOO, undefined);

  // Default TMPDIR ignores deleted/ephemeral host TMPDIR and resolves to an existing writable dir
  const defaultSanitized = buildSanitizedEnv({
    env: {
      PATH: "/usr/bin:/bin",
      TMPDIR: "/tmp/codex-cu-nonexistent-ephemeral-run-dir",
    },
    home: "/Users/tester",
    codexHome: "/Users/tester/.codex-isolated",
  });
  assert.notEqual(defaultSanitized.TMPDIR, "/tmp/codex-cu-nonexistent-ephemeral-run-dir");
  assert.ok(fs.statSync(defaultSanitized.TMPDIR).isDirectory());
});

test("resolvePersistentTmpDir creates persistent fallback dir and ignores stale host TMPDIR", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cu-tmpdir-"));
  const fallbackDir = path.join(base, "persistent-tmp");
  try {
    const resolved = resolvePersistentTmpDir({
      fallbackDir,
      env: { TMPDIR: path.join(base, "deleted-run-dir") },
    });
    assert.equal(resolved, fallbackDir);
    assert.ok(fs.statSync(fallbackDir).isDirectory());
    assert.equal(fs.statSync(fallbackDir).mode & 0o777, 0o700);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("waitForDaemonReady retries only readiness ping and fails cleanly on timeout", async () => {
  let attempts = 0;
  await waitForDaemonReady(
    async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("ENOENT");
    },
    { timeoutMs: 1000, intervalMs: 10 },
  );
  assert.equal(attempts, 3);

  await assert.rejects(
    () =>
      waitForDaemonReady(
        async () => {
          throw new Error("ECONNREFUSED");
        },
        { timeoutMs: 60, intervalMs: 15 },
      ),
    /Failed to start codex-cu-bridge daemon: ECONNREFUSED/,
  );
});

test("toToml serializes nested objects, arrays, booleans, quotes, newlines, and DEL escapes", () => {
  const out = toToml({
    enabled: true,
    args: ["--flag", "line1\nline2", 'say "hi"'],
    env: {
      DEL_CHAR: "a\u007fb",
      UNDEF: undefined,
    },
  });
  assert.equal(
    out,
    '{ "enabled" = true, "args" = ["--flag", "line1\\nline2", "say \\"hi\\""], "env" = { "DEL_CHAR" = "a\\u007Fb" } }',
  );
  assert.throws(() => toToml(null), /TOML/);
});

test("spillLargeTextIfNeeded leaves small text inline and spills >32KB or >800 lines with 0600 mode", () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "cu-spill-"));
  try {
    const small = spillLargeTextIfNeeded("hello\nworld", { outDir: tmpOut });
    assert.equal(small.spilled, false);
    assert.equal(small.text, "hello\nworld");

    const bigLines = Array.from({ length: 850 }, (_, i) => `line-${i}`).join("\n");
    const spilled = spillLargeTextIfNeeded(bigLines, { outDir: tmpOut });
    assert.equal(spilled.spilled, true);
    assert.ok(spilled.path && fs.existsSync(spilled.path));
    assert.equal(fs.statSync(spilled.path).mode & 0o777, 0o600);
    assert.match(spilled.text, /truncated 785 lines/);
    assert.match(spilled.text, /\[HINT\]/);

    const bigBytes = "x".repeat(33000);
    const spilledBytes = spillLargeTextIfNeeded(bigBytes, { outDir: tmpOut });
    assert.equal(spilledBytes.spilled, true);

    const bypassed = spillLargeTextIfNeeded(bigLines, { fullOutput: true, outDir: tmpOut });
    assert.equal(bypassed.spilled, false);
    assert.equal(bypassed.text, bigLines);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("createCuaExtHelpers provides queryAX, findIndex, and Unicode-safe typeSafe routing", async () => {
  const cuaExt = createCuaExtHelpers();
  const sampleAx = [
    'Window: "Main", App: TextEdit.',
    "\t0 群组",
    '\t\t1 按钮 "Ignored"',
    'Window: "Save Panel", App: TextEdit.',
    "\t2 群组",
    '\t\t3 按钮 ID: CancelButton "Cancel"',
    '\t\t4 文本 "Unrelated"',
    "\t\t5 群组",
    '\t\t\t6 按钮 ID: OKButton "Save"',
  ].join("\n");

  const filtered = cuaExt.queryAX(sampleAx, "Save|Cancel");
  assert.equal(
    filtered,
    [
      'Window: "Save Panel", App: TextEdit.',
      "\t2 群组",
      '\t\t3 按钮 ID: CancelButton "Cancel"',
      "\t\t5 群组",
      '\t\t\t6 按钮 ID: OKButton "Save"',
    ].join("\n"),
  );
  assert.equal(cuaExt.findIndex(sampleAx, "ID: OKButton"), 6);
  assert.equal(cuaExt.findIndex(sampleAx, "Save Panel"), null);
  assert.equal(cuaExt.findIndex(sampleAx, "missing | cancelbutton | ignored"), 1);
  assert.equal(cuaExt.findIndex(sampleAx, "ignored|save"), 1);
  assert.equal(cuaExt.findIndex(sampleAx, "cancelbutton|okbutton"), 3);

  const finderAx = [
    'Window: "sandbox", App: Finder.',
    '\t40 outline ID: ListView',
    '\t\t46 row Value: "名称',
    '修改日期',
    '大小',
    '种类"',
    '\t\t47 row',
    '\t\t\t48 文本 Value: "alpha.txt"',
  ].join("\n");
  assert.equal(
    cuaExt.queryAX(finderAx, "alpha.txt"),
    [
      'Window: "sandbox", App: Finder.',
      '\t40 outline ID: ListView',
      '\t\t47 row',
      '\t\t\t48 文本 Value: "alpha.txt"',
    ].join("\n"),
  );
  assert.equal(
    cuaExt.queryAX(finderAx, "修改日期"),
    [
      'Window: "sandbox", App: Finder.',
      '\t40 outline ID: ListView',
      '\t\t46 row Value: "名称',
      '修改日期',
    ].join("\n"),
  );

  const recorded = [];
  const mockApp = {
    typeText: async (t) => recorded.push(["typeText", t]),
    paste: async (t) => recorded.push(["paste", t]),
    pressKey: async (k) => recorded.push(["pressKey", k]),
  };
  await cuaExt.typeSafe(mockApp, "Hello 世界\nNext\t🚀");
  assert.deepEqual(recorded, [
    ["typeText", "Hello "],
    ["paste", "世界"],
    ["pressKey", "Return"],
    ["typeText", "Next"],
    ["pressKey", "Tab"],
    ["paste", "🚀"],
  ]);

  await cuaExt.wait(5);
  const replCtx = vm.createContext({ setTimeout });
  vm.runInContext(CUA_EXT_BOOTSTRAP, replCtx);
  assert.equal(typeof replCtx.cuaExt?.wait, "function");
  assert.equal(typeof replCtx.cuaExt?.waitFor, "function");
  assert.equal(typeof replCtx.cuaExt?.queryAX, "function");
  vm.runInContext("delete globalThis.cuaExt", replCtx);
  assert.equal(vm.runInContext("typeof globalThis.cuaExt", replCtx), "undefined");
  vm.runInContext(CUA_EXT_BOOTSTRAP, replCtx);
  assert.equal(typeof replCtx.cuaExt?.findIndex, "function");
  assert.equal(typeof replCtx.cuaExt?.typeSafe, "function");
  assert.equal(typeof replCtx.cuaExt?.waitFor, "function");

  let immediateCalls = 0;
  const immediateApp = {
    getAXState: async () => {
      immediateCalls += 1;
      return 'Window: "Save"\n\t9 按钮 ID: OKButton "Save"';
    },
  };
  const immRes = await replCtx.cuaExt.waitFor(immediateApp, "ID: OKButton", { timeoutMs: 400, intervalMs: 50 });
  assert.equal(immRes.found, true);
  assert.equal(immRes.index, 9);
  assert.equal(immediateCalls, 1);

  let delayedCalls = 0;
  const delayedApp = {
    getAXState: async () => {
      delayedCalls += 1;
      if (delayedCalls < 3) return 'Window: "Main"\n\t1 按钮 "Open"';
      return 'Window: "GoToWindow"\n\t14 文本栏 ID: PathTextField';
    },
  };
  const delayedRes = await cuaExt.waitFor(delayedApp, "ID: PathTextField", { timeoutMs: 800, intervalMs: 50 });
  assert.equal(delayedRes.found, true);
  assert.equal(delayedRes.index, 14);
  assert.equal(delayedCalls, 3);

  const headerOnlyApp = {
    getAXState: async () => 'Window: "Save Panel", App: TextEdit.',
  };
  const headerRes = await cuaExt.waitFor(headerOnlyApp, "Save Panel", { timeoutMs: 200, intervalMs: 50 });
  assert.equal(headerRes.found, true);
  assert.equal(headerRes.index, null);

  const missingApp = {
    getAXState: async () => 'Window: "Main"\n\t1 按钮 "Cancel"',
  };
  const missRes = await cuaExt.waitFor(missingApp, "ID: PathTextField", { timeoutMs: 120, intervalMs: 50 });
  assert.equal(missRes.found, false);
  assert.equal(missRes.index, null);

  let initWaitCalls = 0;
  const delayedPanelApp = {
    getAXState: async () => {
      initWaitCalls += 1;
      return 'Window: "Main"\n\t7 按钮 "保存", ID: OKButton';
    },
  };
  const initT0 = Date.now();
  const initRes = await cuaExt.waitFor(delayedPanelApp, "Save|保存", {
    initialDelayMs: 60,
    timeoutMs: 250,
    intervalMs: 40,
  });
  assert.equal(initRes.found, true);
  assert.equal(initRes.index, 7);
  assert.equal(initWaitCalls, 1);
  assert.ok(Date.now() - initT0 >= 45);
});

test("resolveMcpJsParams defaults saveImagesOnly to true and preserves explicit false", () => {
  const defaulted = resolveMcpJsParams({ code: "1+1", title: "Test" });
  assert.equal(defaulted.saveImagesOnly, true);
  assert.equal(defaulted.includeDocs, false);
  assert.equal(defaulted.fullOutput, false);
  assert.equal(defaulted.timeoutMs, 120000);

  const explicitFalse = resolveMcpJsParams({
    code: "1+1",
    save_images_only: false,
    include_docs: true,
    full_output: true,
    timeout_ms: 45000,
  });
  assert.equal(explicitFalse.saveImagesOnly, false);
  assert.equal(explicitFalse.includeDocs, true);
  assert.equal(explicitFalse.fullOutput, true);
  assert.equal(explicitFalse.timeoutMs, 45000);
});

test("applyCumulativeTextSpill enforces combined budget across multiple text items", () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "cu-cumspill-"));
  try {
    const budget = { usedBytes: 0, usedLines: 0 };
    const firstChunk = Array.from({ length: 500 }, (_, i) => `first-${i}`).join("\n");
    const secondChunk = Array.from({ length: 400 }, (_, i) => `second-${i}`).join("\n");

    const r1 = applyCumulativeTextSpill(firstChunk, budget, { maxBytes: 32768, maxLines: 800, outDir: tmpOut });
    assert.equal(r1.spilled, false);

    const r2 = applyCumulativeTextSpill(secondChunk, budget, { maxBytes: 32768, maxLines: 800, outDir: tmpOut });
    assert.equal(r2.spilled, true);
    assert.ok(r2.path && fs.existsSync(r2.path));
    assert.match(r2.text, /\[HINT\]/);

    const r3 = applyCumulativeTextSpill(secondChunk, budget, { fullOutput: true, maxBytes: 32768, maxLines: 800, outDir: tmpOut });
    assert.equal(r3.spilled, false);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("CLI doctor --json, hook stop, and install.sh --hooks work in an isolated HOME", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-home-"));
  try {
    const geminiDir = path.join(tmpHome, ".gemini", "config");
    const claudeDir = path.join(tmpHome, ".claude");
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    const geminiHooksPath = path.join(geminiDir, "hooks.json");
    const claudeSettingsPath = path.join(claudeDir, "settings.json");
    fs.writeFileSync(geminiHooksPath, JSON.stringify({ "existing-hook": { PreToolUse: [] } }, null, 2));
    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify({ permissions: { allow: ["Bash"] }, hooks: { PreToolUse: [{ matcher: "*", hooks: [] }] } }, null, 2),
    );

    const env = { ...process.env, HOME: tmpHome };
    const docRes = spawnSync(process.execPath, [BRIDGE_PATH, "doctor", "--json"], { env, encoding: "utf8" });
    assert.equal(docRes.status, 0, docRes.stderr);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.version, "0.5.1");
    assert.ok(docJson.platform && docJson.codexCli && docJson.policy && Array.isArray(docJson.recommendations));

    const hookRes = spawnSync(process.execPath, [BRIDGE_PATH, "hook", "stop"], {
      env,
      input: JSON.stringify({ terminationReason: "NO_TOOL_CALL" }),
      encoding: "utf8",
    });
    assert.equal(hookRes.status, 0, hookRes.stderr);
    assert.equal(hookRes.stdout.trim(), "{}");

    const inst1 = spawnSync("bash", [INSTALL_SH_PATH, "--hooks"], { env, encoding: "utf8" });
    assert.equal(inst1.status, 0, inst1.stderr);
    const inst2 = spawnSync("bash", [INSTALL_SH_PATH, "--hooks"], { env, encoding: "utf8" });
    assert.equal(inst2.status, 0, inst2.stderr);

    assert.ok(fs.existsSync(`${geminiHooksPath}.bak`));
    assert.ok(fs.existsSync(`${claudeSettingsPath}.bak`));
    const geminiHooks = JSON.parse(fs.readFileSync(geminiHooksPath, "utf8"));
    assert.ok(geminiHooks["existing-hook"]);
    assert.match(geminiHooks["codex-cu-bridge-cleanup"].Stop[0].command, /hook stop$/);

    const claudeSettings = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
    assert.deepEqual(claudeSettings.permissions.allow, ["Bash"]);
    assert.equal(claudeSettings.hooks.PreToolUse.length, 1);
    assert.equal(claudeSettings.hooks.Stop.length, 1);
    assert.match(claudeSettings.hooks.Stop[0].hooks[0].command, /hook stop$/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("parseStopUsingLabel and matchesReleaseTarget handle EN/ZH labels without generic bundle collisions", () => {
  assert.equal(parseStopUsingLabel("Stop Using Windows App"), "Windows App");
  assert.equal(parseStopUsingLabel("Stop Using 计算器"), "计算器");
  assert.equal(parseStopUsingLabel("停止使用 访达"), "访达");
  assert.equal(parseStopUsingLabel("停止使用Windows App"), "Windows App");
  assert.equal(parseStopUsingLabel("No Active Sessions"), null);

  const rdpTokens = expandTargetTokens("com.microsoft.rdc.macos");
  assert.ok(rdpTokens.includes("windows app"));
  assert.ok(!rdpTokens.includes("macos"));

  assert.equal(matchesReleaseTarget("Windows App", ["com.microsoft.rdc.macos"]), true);
  assert.equal(matchesReleaseTarget("计算器", ["com.apple.calculator"]), true);
  assert.equal(matchesReleaseTarget("访达", ["Finder"]), true);
  assert.equal(matchesReleaseTarget("Safari", ["com.microsoft.rdc.macos"]), false);
  assert.equal(matchesReleaseTarget("a", ["calculator"]), false);
});

test("evaluateEndTurnCleanup reports verified pinkDotCleared state without false positives", () => {
  // 1. Successful silent AX menu release
  const axOk = evaluateEndTurnCleanup({
    platform: "darwin",
    hadActiveTurn: true,
    cuaReplEnded: true,
    touchedApps: [{ appId: "com.apple.calculator", appName: "Calculator" }],
    axRelease: {
      ok: true,
      alreadyClean: false,
      released: ["计算器"],
      remaining: [],
      softwareCursorOnScreen: 0,
    },
  });
  assert.equal(axOk.ended, true);
  assert.equal(axOk.pinkDotCleared, true);
  assert.equal(axOk.method, "ax_menu_press");
  assert.deepEqual(axOk.released, ["计算器"]);
  assert.equal(axOk.softwareCursorOnScreen, 0);

  // 2. Host lacks Accessibility -> MUST NOT falsely claim pinkDotCleared or ended
  const axBlocked = evaluateEndTurnCleanup({
    platform: "darwin",
    hadActiveTurn: true,
    cuaReplEnded: true,
    touchedApps: [{ appId: "com.microsoft.rdc.macos", appName: "Windows App" }],
    axRelease: {
      ok: false,
      reason: "ax_not_trusted",
      released: [],
      remaining: [],
      softwareCursorOnScreen: 1,
    },
  });
  assert.equal(axBlocked.ended, false);
  assert.equal(axBlocked.pinkDotCleared, false);
  assert.equal(axBlocked.reason, "ax_not_trusted");
  assert.equal(axBlocked.softwareCursorOnScreen, 1);
  assert.match(axBlocked.hint, /Accessibility/);

  // 3. Unrelated native ChatGPT session still active while our target was cleared
  const partialKeepOther = evaluateEndTurnCleanup({
    platform: "darwin",
    hadActiveTurn: true,
    cuaReplEnded: true,
    touchedApps: [{ appId: "com.apple.calculator", appName: "Calculator" }],
    axRelease: {
      ok: true,
      alreadyClean: false,
      released: ["计算器"],
      remaining: ["Safari"],
      softwareCursorOnScreen: 1,
    },
  });
  assert.equal(partialKeepOther.ended, true);
  assert.equal(partialKeepOther.pinkDotCleared, true);
  assert.deepEqual(partialKeepOther.remainingActiveApps, ["Safari"]);

  // 4. Session touched no apps (e.g. only listApps or allowlist probes)
  const noTouched = evaluateEndTurnCleanup({
    platform: "darwin",
    hadActiveTurn: true,
    cuaReplEnded: true,
    touchedApps: [],
    menuState: { activeApps: [], softwareCursorOnScreen: 0 },
  });
  assert.equal(noTouched.ended, true);
  assert.equal(noTouched.pinkDotCleared, true);
  assert.equal(noTouched.method, "noop");

  // 5. Lingering app cleaned up even after turnActive was already cleared by idle timer
  const lingeringAfterIdle = evaluateEndTurnCleanup({
    platform: "darwin",
    hadActiveTurn: false,
    cuaReplEnded: false,
    touchedApps: [{ appId: "com.microsoft.rdc.macos", appName: "Windows App" }],
    axRelease: {
      ok: true,
      alreadyClean: false,
      released: ["Windows App"],
      remaining: [],
      softwareCursorOnScreen: 0,
    },
  });
  assert.equal(lingeringAfterIdle.ended, true);
  assert.equal(lingeringAfterIdle.pinkDotCleared, true);
  assert.equal(lingeringAfterIdle.method, "ax_menu_press");
});
