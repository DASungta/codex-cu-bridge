import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  CUA_EXT_BOOTSTRAP,
  CodexAppServerSession,
  applyCumulativeTextSpill,
  buildAcceptElicitationResponse,
  buildCuaTurnMetadata,
  buildSanitizedEnv,
  clearSessionApprovals,
  clearSessionApprovalsForHomes,
  createCuaExtHelpers,
  createDaemonShutdownCoordinator,
  evaluateEndTurnCleanup,
  expandTargetTokens,
  extractCuaReplCodexHomesFromConfig,
  getRuntimeHints,
  handleInvalidateApprovalsOp,
  handleStopOp,
  isNotApprovedContent,
  matchesReleaseTarget,
  parseStopUsingLabel,
  resolveMcpJsParams,
  resolvePersistentTmpDir,
  resolveSessionApprovalPath,
  runStopCli,
  shouldRecordTouchedSurfaceApp,
  spillLargeTextIfNeeded,
  syncDaemonAllowlistRevocation,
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

  const mrtrErr = getRuntimeHints({
    isError: true,
    content: [{ type: "text", text: "tool call failed for `cua_repl/js`: input_required did not complete within 10 MRTR rounds" }],
  });
  assert.equal(mrtrErr.length, 1);
  assert.match(mrtrErr[0], /MRTR/);
  assert.match(mrtrErr[0], /"persist": "session"/);
});

test("buildCuaTurnMetadata emits structured x-codex-turn-metadata object for node_repl session persistence", () => {
  const meta = buildCuaTurnMetadata({
    threadId: "01a23b52-8d7e-7003-b35e-75e995c04f5f",
    turnId: "860442dd-d842-48c1-8859-92936e681a7b",
  });
  assert.equal(typeof meta["x-codex-turn-metadata"], "object");
  assert.notEqual(meta["x-codex-turn-metadata"], null);
  assert.deepEqual(meta["x-codex-turn-metadata"], {
    session_id: "01a23b52-8d7e-7003-b35e-75e995c04f5f",
    turn_id: "860442dd-d842-48c1-8859-92936e681a7b",
    thread_id: "01a23b52-8d7e-7003-b35e-75e995c04f5f",
  });

  const acceptSession = buildAcceptElicitationResponse(
    { mode: "form", requestedSchema: { type: "object", properties: {} } },
    "session",
  );
  assert.deepEqual(acceptSession, {
    action: "accept",
    _meta: { persist: "session" },
    content: {},
  });

  const acceptOnce = buildAcceptElicitationResponse(
    { mode: "form", requestedSchema: { type: "object", properties: {} } },
    "once",
  );
  assert.deepEqual(acceptOnce, {
    action: "accept",
    content: {},
  });

  // Enum schema: "once" must NEVER pick a session or always option, and must cancel if required choice cannot be met.
  assert.deepEqual(
    buildAcceptElicitationResponse(
      {
        mode: "form",
        requestedSchema: {
          type: "object",
          required: ["decision"],
          properties: {
            decision: { type: "string", enum: ["allow_session", "allow_once", "allow_always"] },
          },
        },
      },
      "once",
    ),
    {
      action: "accept",
      content: { decision: "allow_once" },
    },
  );
  assert.deepEqual(
    buildAcceptElicitationResponse(
      {
        mode: "form",
        requestedSchema: {
          type: "object",
          required: ["decision"],
          properties: {
            decision: { type: "string", enum: ["allow_session", "allow_once", "allow_always"] },
          },
        },
      },
      "session",
    ),
    {
      action: "accept",
      _meta: { persist: "session" },
      content: { decision: "allow_session" },
    },
  );
  assert.deepEqual(
    buildAcceptElicitationResponse(
      {
        mode: "form",
        requestedSchema: {
          type: "object",
          required: ["decision"],
          properties: {
            decision: { type: "string", enum: ["allow_always", "allow_session"] },
          },
        },
      },
      "once",
    ),
    { action: "cancel" },
  );
  assert.deepEqual(
    buildAcceptElicitationResponse(
      {
        mode: "form",
        requestedSchema: {
          type: "object",
          required: ["decision"],
          properties: {
            decision: { type: "string", enum: ["allow_always", "deny"] },
          },
        },
      },
      "session",
    ),
    { action: "cancel" },
  );
  assert.deepEqual(
    buildAcceptElicitationResponse(
      {
        mode: "form",
        requestedSchema: {
          type: "object",
          required: ["decision"],
          properties: {
            decision: {
              type: "string",
              oneOf: [{ const: "allowSession" }, { const: "allowOnce" }, { const: "allowAlways" }],
            },
          },
        },
      },
      "once",
    ),
    {
      action: "accept",
      content: { decision: "allowOnce" },
    },
  );

  assert.deepEqual(buildAcceptElicitationResponse({ mode: "url" }, "session"), { action: "cancel" });
});

test("resolveSessionApprovalPath and clearSessionApprovals report unlink errors distinctly from ENOENT", () => {
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-sessions-"));
  try {
    const sessionsDir = path.join(tmpCodexHome, "computer-use", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const ownId = "01a23b52-8d7e-7003-b35e-75e995c04f5f";
    const otherId = "01a1c0c7-8137-7a80-a13e-b585c4d93dd1";
    const ownFile = resolveSessionApprovalPath(ownId, tmpCodexHome);
    const otherFile = resolveSessionApprovalPath(otherId, tmpCodexHome);
    assert.equal(ownFile, path.join(sessionsDir, `${ownId}.toml`));

    fs.writeFileSync(ownFile, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
    fs.writeFileSync(otherFile, '[apps]\nallowed = ["app.simpledisplay"]\n', "utf8");

    // Injected EACCES failure must return ok=false rather than looking like ENOENT
    let failOnce = true;
    const failingUnlink = (p) => {
      if (failOnce) {
        failOnce = false;
        const err = new Error("permission denied");
        err.code = "EACCES";
        throw err;
      }
      fs.unlinkSync(p);
    };
    const failed = clearSessionApprovals(ownId, tmpCodexHome, { unlinkSync: failingUnlink });
    assert.equal(failed.ok, false);
    assert.equal(failed.removed, false);
    assert.equal(failed.error?.code, "EACCES");
    assert.equal(fs.existsSync(ownFile), true);

    // Retry succeeds and removes only ownFile
    const retried = clearSessionApprovals(ownId, tmpCodexHome, { unlinkSync: failingUnlink });
    assert.equal(retried.ok, true);
    assert.equal(retried.removed, true);
    assert.equal(fs.existsSync(ownFile), false);
    assert.equal(fs.existsSync(otherFile), true);

    // Missing file (ENOENT) is treated as ok=true, removed=false
    const missing = clearSessionApprovals(ownId, tmpCodexHome);
    assert.equal(missing.ok, true);
    assert.equal(missing.removed, false);

    // Blank/null threadId is a safe no-op; path traversal IDs fail closed
    assert.equal(clearSessionApprovals("", tmpCodexHome).ok, true);
    assert.equal(clearSessionApprovals(null, tmpCodexHome).ok, true);
    assert.equal(resolveSessionApprovalPath("../config", tmpCodexHome), null);
    assert.equal(resolveSessionApprovalPath("a/b", tmpCodexHome), null);
    assert.equal(resolveSessionApprovalPath("..", tmpCodexHome), null);
    assert.equal(clearSessionApprovals("../config", tmpCodexHome).ok, false);

    // Multi-home cleanup clears custom ambient CODEX_HOME as well as default home
    const customCodexHome = path.join(tmpCodexHome, "custom-home");
    const customFile = resolveSessionApprovalPath(ownId, customCodexHome);
    fs.mkdirSync(path.dirname(customFile), { recursive: true });
    fs.writeFileSync(customFile, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
    const multi = clearSessionApprovalsForHomes(ownId, [customCodexHome, tmpCodexHome]);
    assert.equal(multi.ok, true);
    assert.equal(multi.removed, true);
    assert.equal(fs.existsSync(customFile), false);
  } finally {
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("extractCuaReplCodexHomesFromConfig discovers custom cua_repl CODEX_HOME across valid TOML forms", () => {
  const sampleToml = `
# Unrelated array with tricky characters before mcp_servers
tags = ["a]b", "c#d", """multi
line [fake_section]"""]

# Top-level override
mcp_servers.cua_repl.env.CODEX_HOME = "/custom/top"

[mcp_servers]
cua_repl.env.CODEX_HOME = "/custom/table-relative"
cua_repl = { env = { CODEX_HOME = "/custom/nested-inline" } }

[mcp_servers.cua_repl]
command = "/bin/node_repl"
env = { HOME = "/Users/tester", CODEX_HOME = "/custom/inline" }
env.CODEX_HOME = '~/custom/dotted'

[mcp_servers."cua_repl".env]
"CODEX_HOME" = '''/custom/section''' # trailing comment
`;
  const homes = extractCuaReplCodexHomesFromConfig(sampleToml, "/Users/tester/.codex", {
    homeDir: "/Users/tester",
  });
  assert.deepEqual(homes, [
    "/custom/top",
    "/custom/table-relative",
    "/custom/nested-inline",
    "/custom/inline",
    "/Users/tester/custom/dotted",
    "/custom/section",
    "/Users/tester/.codex",
  ]);

  // Isolated check for the exact table-relative dotted-key case: [mcp_servers] + cua_repl.env.CODEX_HOME
  const tableRelativeOnly = `[mcp_servers]\ncua_repl.env.CODEX_HOME = "/custom"\n`;
  assert.deepEqual(extractCuaReplCodexHomesFromConfig(tableRelativeOnly, "/ambient"), [
    "/custom",
    "/ambient",
  ]);

  // Nested dotted key inside inline table
  const nestedDotted = `[mcp_servers]\ncua_repl = { env.CODEX_HOME = "/custom-inline-dot" }\n`;
  assert.deepEqual(extractCuaReplCodexHomesFromConfig(nestedDotted, "/ambient"), [
    "/custom-inline-dot",
    "/ambient",
  ]);
});

test("syncDaemonAllowlistRevocation coordinates with daemon and fails closed on revocation errors", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cu-sync-"));
  const sockPath = path.join(tmpDir, "bridge.sock");
  try {
    const noSock = await syncDaemonAllowlistRevocation({ socketPath: sockPath });
    assert.deepEqual(noSock, { synced: false, reason: "daemon_not_running" });

    fs.writeFileSync(sockPath, "", "utf8");
    const connRefused = await syncDaemonAllowlistRevocation({
      socketPath: sockPath,
      sendFn: async () => {
        const err = new Error("connect ECONNREFUSED");
        err.code = "ECONNREFUSED";
        throw err;
      },
    });
    assert.deepEqual(connRefused, { synced: false, reason: "daemon_not_running" });

    const ok = await syncDaemonAllowlistRevocation({
      socketPath: sockPath,
      sendFn: async (payload) => {
        assert.equal(payload.op, "invalidate_approvals");
        return { ok: true, revoked: true };
      },
    });
    assert.equal(ok.synced, true);
    assert.equal(ok.revoked, true);

    await assert.rejects(
      () =>
        syncDaemonAllowlistRevocation({
          socketPath: sockPath,
          sendFn: async () => {
            throw new Error("EACCES: unlink failed");
          },
        }),
      /failed to revoke cached session approvals/i,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function createFakeCodexChild(onMessage) {
  const proc = new EventEmitter();
  proc.pid = Math.floor(10000 + Math.random() * 50000);
  proc.exitCode = null;
  proc.killed = false;
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.sent = [];
  let buf = "";
  proc.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      proc.sent.push(msg);
      onMessage(msg, proc);
    }
  });
  proc.emitJson = (obj) => {
    proc.stdout.write(JSON.stringify(obj) + "\n");
  };
  proc.kill = (sig = "SIGTERM") => {
    proc.killed = true;
    proc.lastSignal = sig;
  };
  proc.triggerExit = (code = 0, signal = null) => {
    proc.exitCode = code;
    proc.emit("exit", code, signal);
  };
  return proc;
}

test("CodexAppServerSession fails closed on unlink error, retries cleanly, and handles mid-call drift & A->B->A restoration", async () => {
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-fake-session-"));
  const prevAmbientEnv = process.env.CODEX_CU_USE_AMBIENT_HOME;
  process.env.CODEX_CU_USE_AMBIENT_HOME = "1";
  try {
    let policy = {
      mode: "allowlist",
      persist: "session",
      requireOwnerAuth: false,
      allowedApps: ["com.apple.calculator"],
      deniedApps: [],
    };
    let injectUnlinkFailure = false;
    const clearCalls = [];
    let elicitationResponses = [];
    let toolCallCount = 0;
    let fakeMode = "normal";

    const fakeProc = createFakeCodexChild((msg, proc) => {
      if (msg.method === "initialize") {
        proc.emitJson({ id: msg.id, result: { userAgent: "fake-codex/0.173.0" } });
      } else if (msg.method === "thread/start") {
        proc.emitJson({ id: msg.id, result: { thread: { id: "thread-revocation-test" } } });
      } else if (msg.method === "mcpServer/tool/call" && msg.params?.tool === "js") {
        toolCallCount += 1;
        assert.equal(typeof msg.params._meta?.["x-codex-turn-metadata"], "object");
        const callId = msg.id;
        if (fakeMode === "normal") {
          const grantFile = resolveSessionApprovalPath("thread-revocation-test", tmpCodexHome);
          if (!fs.existsSync(grantFile)) {
            proc.emitJson({
              method: "mcpServer/elicitation/request",
              id: 100 + toolCallCount,
              params: {
                mode: "form",
                message: 'Allow Computer Use to use "Calculator"?',
                requestedSchema: { type: "object", properties: {} },
                _meta: {
                  tool_params: { app: "com.apple.calculator" },
                  tool_params_display: [{ name: "app", value: "Calculator" }],
                },
              },
            });
            proc._pendingToolCall = { callId, grantFile };
          } else {
            proc.emitJson({ id: callId, result: { content: [{ type: "text", text: "warm-ok" }], isError: false } });
          }
        } else if (fakeMode === "aba_drift") {
          // Policy starts under "ask", temporarily flips to "allow-all" for elicitation, then reverts to "ask"
          policy = { ...policy, mode: "allow-all" };
          proc.emitJson({
            method: "mcpServer/elicitation/request",
            id: 200 + toolCallCount,
            params: {
              mode: "form",
              message: 'Allow Computer Use to use "Calculator"?',
              requestedSchema: { type: "object", properties: {} },
              _meta: {
                tool_params: { app: "com.apple.calculator" },
                tool_params_display: [{ name: "app", value: "Calculator" }],
              },
            },
          });
          proc._pendingToolCall = { callId, revertToAsk: true };
        } else if (fakeMode === "mid_call_restrict") {
          // Simulate CLI `allow deny` arriving while call is running before elicitation #2
          policy = { ...policy, allowedApps: [], deniedApps: ["com.apple.calculator"] };
          session.invalidateSessionApprovals();
          proc.emitJson({
            method: "mcpServer/elicitation/request",
            id: 300 + toolCallCount,
            params: {
              mode: "form",
              message: 'Allow Computer Use to use "Calculator"?',
              requestedSchema: { type: "object", properties: {} },
              _meta: {
                tool_params: { app: "com.apple.calculator" },
                tool_params_display: [{ name: "app", value: "Calculator" }],
              },
            },
          });
          proc._pendingToolCall = { callId };
        }
      } else if (msg.method === undefined && msg.id >= 100 && proc._pendingToolCall) {
        elicitationResponses.push(msg.result);
        const pending = proc._pendingToolCall;
        proc._pendingToolCall = null;
        if (pending.revertToAsk) {
          policy = { ...policy, mode: "ask" };
          // Even if a buggy runtime wrote a grant file anyway, call exit / next call must clear it
          const grantFile = resolveSessionApprovalPath("thread-revocation-test", tmpCodexHome);
          fs.mkdirSync(path.dirname(grantFile), { recursive: true });
          fs.writeFileSync(grantFile, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
        } else if (msg.result?.action === "accept" && msg.result?._meta?.persist === "session" && pending.grantFile) {
          fs.mkdirSync(path.dirname(pending.grantFile), { recursive: true });
          fs.writeFileSync(pending.grantFile, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
        }
        const ok = msg.result?.action === "accept";
        proc.emitJson({
          id: pending.callId,
          result: {
            content: [{ type: "text", text: ok ? "ok" : "Computer Use was not approved to use Calculator" }],
            isError: !ok,
          },
        });
      }
    });

    const session = new CodexAppServerSession({
      spawn: () => fakeProc,
      loadAllowlist: () => policy,
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
      clearSessionApprovalsForHomes: (tid, homes) => {
        clearCalls.push({ tid, homes, failed: injectUnlinkFailure });
        if (injectUnlinkFailure) {
          const err = new Error("EACCES: permission denied");
          err.code = "EACCES";
          return { ok: false, removed: false, paths: [], errors: [{ path: null, error: err }], error: err };
        }
        return clearSessionApprovalsForHomes(tid, homes);
      },
    });

    // 1. Initial call approves and caches Calculator in session file
    const r1 = await session.callJs({ code: 'await cua.getApp("com.apple.calculator");' });
    assert.equal(r1.isError, false);
    assert.equal(r1.meta.elicitations.length, 1);
    const grantPath = resolveSessionApprovalPath("thread-revocation-test", tmpCodexHome);
    assert.equal(fs.existsSync(grantPath), true);

    // 2. Deny Calculator, but inject unlink failure -> MUST fail closed BEFORE dispatching tool call
    policy = { ...policy, allowedApps: [], deniedApps: ["com.apple.calculator"] };
    injectUnlinkFailure = true;
    const callsBeforeFail = toolCallCount;
    await assert.rejects(
      () => session.callJs({ code: 'await cua.getApp("com.apple.calculator");' }),
      /EACCES/,
    );
    assert.equal(toolCallCount, callsBeforeFail);
    assert.equal(fs.existsSync(grantPath), true);

    // 3. Clear unlink failure -> next call under SAME policy MUST retry revocation and block Calculator
    injectUnlinkFailure = false;
    const r3 = await session.callJs({ code: 'await cua.getApp("com.apple.calculator");' });
    assert.equal(fs.existsSync(grantPath), false);
    assert.equal(r3.isError, true);
    assert.equal(r3.meta.elicitations[0].decision, "cancel");
    assert.equal(r3.meta.elicitations[0].reason, "denied_by_rule:com.apple.calculator");

    // 4. Mid-call A->B->A drift: start under "ask", temporarily drift to "allow-all", revert to "ask"
    policy = { ...policy, mode: "ask", allowedApps: [], deniedApps: [] };
    elicitationResponses = [];
    fakeMode = "aba_drift";
    await session.callJs({ code: 'await cua.getApp("com.apple.calculator");' });
    // Drifted elicitation must NOT emit persist: "session"
    assert.equal(elicitationResponses[0]?.action, "accept");
    assert.equal(elicitationResponses[0]?._meta?.persist, undefined);
    // And call exit cleanup + dirty flag must ensure the file is gone before next call under "ask"
    assert.equal(fs.existsSync(grantPath), false);
    assert.equal(session.sessionApprovalsDirty, true);

    // Even if another file appeared before Call 5 under the original "ask" policy, Call 5 must still revoke it
    fs.mkdirSync(path.dirname(grantPath), { recursive: true });
    fs.writeFileSync(grantPath, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
    fakeMode = "normal";
    const r5 = await session.callJs({ code: 'await cua.getApp("com.apple.calculator");' });
    assert.equal(fs.existsSync(grantPath), false);
    assert.equal(r5.isError, true);
    assert.equal(r5.meta.elicitations[0].reason, "mode:ask");

    // 5. Mid-call restriction while running under allowlist
    policy = { ...policy, mode: "allowlist", allowedApps: ["com.apple.calculator"], deniedApps: [] };
    fakeMode = "mid_call_restrict";
    const r6 = await session.callJs({ code: 'await cua.getApp("com.apple.calculator");' });
    assert.equal(r6.isError, true);
    assert.equal(r6.meta.elicitations[0].decision, "cancel");
    assert.equal(r6.meta.elicitations[0].reason, "denied_by_rule:com.apple.calculator");

    session.stopChild();
    fakeProc.triggerExit(0, "SIGTERM");
  } finally {
    if (prevAmbientEnv === undefined) delete process.env.CODEX_CU_USE_AMBIENT_HOME;
    else process.env.CODEX_CU_USE_AMBIENT_HOME = prevAmbientEnv;
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("CodexAppServerSession isolates late exits from retired children during init and after replacement threadId", async () => {
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-child-race-"));
  const prevAmbientEnv = process.env.CODEX_CU_USE_AMBIENT_HOME;
  process.env.CODEX_CU_USE_AMBIENT_HOME = "1";
  try {
    const spawned = [];
    let holdChild2Init = null;

    const session = new CodexAppServerSession({
      spawn: () => {
        const idx = spawned.length + 1;
        const proc = createFakeCodexChild((msg, p) => {
          if (msg.method === "initialize") {
            if (idx === 2) {
              holdChild2Init = () => p.emitJson({ id: msg.id, result: { userAgent: "fake/2" } });
            } else {
              p.emitJson({ id: msg.id, result: { userAgent: `fake/${idx}` } });
            }
          } else if (msg.method === "thread/start") {
            p.emitJson({ id: msg.id, result: { thread: { id: `thread-${idx}` } } });
          }
        });
        spawned.push(proc);
        return proc;
      },
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
    });

    // Boot child 1 -> thread-1
    await session.ensureStarted();
    assert.equal(session.threadId, "thread-1");
    const t1File = resolveSessionApprovalPath("thread-1", tmpCodexHome);
    fs.mkdirSync(path.dirname(t1File), { recursive: true });
    fs.writeFileSync(t1File, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");

    // Retire child 1 (do NOT emit exit yet), start child 2 (holds on initialize)
    session.stopChild();
    assert.equal(fs.existsSync(t1File), false);
    const boot2 = session.ensureStarted();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(typeof holdChild2Init, "function");

    // Late exit from child 1 arrives WHILE child 2's initialize is pending -> must NOT reject child 2
    spawned[0].triggerExit(0, "SIGTERM");
    holdChild2Init();
    await boot2;
    assert.equal(session.threadId, "thread-2");
    assert.equal(session.isAlive(), true);

    // Create thread-2 file, retire child 2, boot child 3 completely to thread-3
    const t2File = resolveSessionApprovalPath("thread-2", tmpCodexHome);
    fs.writeFileSync(t2File, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
    session.stopChild();
    await session.ensureStarted();
    assert.equal(session.threadId, "thread-3");
    const t3File = resolveSessionApprovalPath("thread-3", tmpCodexHome);
    fs.writeFileSync(t3File, '[apps]\nallowed = ["com.apple.finder"]\n', "utf8");

    // Late exit from child 2 arrives AFTER child 3 has thread-3 -> child 3 and thread-3.toml must stay intact!
    spawned[1].triggerExit(0, "SIGTERM");
    assert.equal(session.threadId, "thread-3");
    assert.equal(session.isAlive(), true);
    assert.equal(fs.existsSync(t3File), true);

    session.stopChild();
    assert.equal(fs.existsSync(t3File), false);
    spawned[2].triggerExit(0, "SIGTERM");
  } finally {
    if (prevAmbientEnv === undefined) delete process.env.CODEX_CU_USE_AMBIENT_HOME;
    else process.env.CODEX_CU_USE_AMBIENT_HOME = prevAmbientEnv;
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("CodexAppServerSession warm lifecycle (approve -> warm -> reset -> endTurn) and retry MRTR hint", async () => {
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-lifecycle-"));
  const prevAmbientEnv = process.env.CODEX_CU_USE_AMBIENT_HOME;
  process.env.CODEX_CU_USE_AMBIENT_HOME = "1";
  try {
    const policy = {
      mode: "allowlist",
      persist: "session",
      requireOwnerAuth: false,
      allowedApps: ["com.apple.calculator"],
      deniedApps: [],
    };
    const releasedCalls = [];
    let jsSeq = 0;

    const fakeProc = createFakeCodexChild((msg, proc) => {
      if (msg.method === "initialize") {
        proc.emitJson({ id: msg.id, result: { userAgent: "fake/0.173.0" } });
      } else if (msg.method === "thread/start") {
        proc.emitJson({ id: msg.id, result: { thread: { id: "thread-life-1" } } });
      } else if (msg.method === "mcpServer/tool/call") {
        const tool = msg.params?.tool;
        if (tool === "js") {
          jsSeq += 1;
          if (jsSeq === 1) {
            proc.emitJson({
              method: "mcpServer/elicitation/request",
              id: 501,
              params: {
                mode: "form",
                message: 'Allow Computer Use to use "Calculator"?',
                requestedSchema: { type: "object", properties: {} },
                _meta: {
                  tool_params: { app: "com.apple.calculator" },
                  tool_params_display: [{ name: "app", value: "Calculator" }],
                },
              },
            });
            proc._pendingCallId = msg.id;
          } else if (jsSeq === 2) {
            // Warm call: zero elicitations
            proc.emitJson({
              id: msg.id,
              result: {
                content: [{ type: "text", text: "warm-result" }],
                isError: false,
                _meta: { "codex/toolSurface": { app: { appId: "com.apple.calculator", displayName: "Calculator" } } },
              },
            });
          } else if (jsSeq === 3) {
            // Triggers automatic inactivity-reset retry
            proc.emitJson({
              id: msg.id,
              result: {
                content: [{ type: "text", text: "Kernel state was reset after inactivity." }],
                isError: false,
              },
            });
          } else if (jsSeq === 4) {
            // Retry hits MRTR limit
            proc.emitJson({
              id: msg.id,
              error: { code: -32603, message: "tool call failed for `cua_repl/js`: input_required did not complete within 10 MRTR rounds" },
            });
          }
        } else if (tool === "js_reset") {
          proc.emitJson({ id: msg.id, result: { content: [{ type: "text", text: "reset ok" }], isError: false } });
        } else if (tool === "turn_ended") {
          proc.emitJson({ id: msg.id, result: { content: [{ type: "text", text: "{}" }], isError: false } });
        }
      } else if (msg.method === undefined && msg.id === 501 && proc._pendingCallId) {
        const callId = proc._pendingCallId;
        proc._pendingCallId = null;
        proc.emitJson({
          id: callId,
          result: {
            content: [{ type: "text", text: "cold-result" }],
            isError: false,
            _meta: { "codex/toolSurface": { app: { appId: "com.apple.calculator", displayName: "Calculator" } } },
          },
        });
      }
    });

    const session = new CodexAppServerSession({
      spawn: () => fakeProc,
      loadAllowlist: () => policy,
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
      sleepMs: async () => {},
      releaseViaAxMenu: (opts) => {
        releasedCalls.push(opts);
        return { ok: true, alreadyClean: false, released: ["Calculator"], remaining: [], softwareCursorOnScreen: 0 };
      },
      getNativeSkyMenuState: () => ({ activeApps: [], softwareCursorOnScreen: 0 }),
    });

    const r1 = await session.callJs({ code: 'var c = await cua.getApp("com.apple.calculator");' });
    assert.equal(r1.isError, false);
    assert.equal(r1.meta.elicitations.length, 1);

    const r2 = await session.callJs({ code: 'await c.pressKey("Escape");' });
    assert.equal(r2.isError, false);
    assert.equal(r2.meta.elicitations.length, 0);

    const resetRes = await session.resetJs();
    assert.equal(resetRes.isError, false);
    assert.equal(session.threadId, "thread-life-1");

    const endRes = await session.endTurn("Stop");
    assert.equal(endRes.ended, true);
    assert.equal(endRes.pinkDotCleared, true);
    assert.equal(releasedCalls.length, 1);
    assert.ok(releasedCalls[0].targets.includes("com.apple.calculator"));

    // Inactivity-reset retry hitting MRTR error must receive the [HINT] guidance
    await assert.rejects(
      () => session.callJs({ code: 'await cua.getApp("com.apple.calculator");' }),
      /MRTR.*\[HINT\].*split the script into smaller calls/s,
    );

    session.stopChild();
    fakeProc.triggerExit(0, "SIGTERM");
  } finally {
    if (prevAmbientEnv === undefined) delete process.env.CODEX_CU_USE_AMBIENT_HOME;
    else process.env.CODEX_CU_USE_AMBIENT_HOME = prevAmbientEnv;
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("handleInvalidateApprovalsOp rejects on in-flight timeout (delayed write past waitMs) and succeeds once settled", async () => {
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-inval-timeout-"));
  const prevAmbientEnv = process.env.CODEX_CU_USE_AMBIENT_HOME;
  process.env.CODEX_CU_USE_AMBIENT_HOME = "1";
  try {
    let policy = {
      mode: "allowlist",
      persist: "session",
      requireOwnerAuth: false,
      allowedApps: ["com.apple.calculator"],
      deniedApps: [],
    };
    const grantPath = resolveSessionApprovalPath("thread-delayed", tmpCodexHome);
    let releaseCall = null;

    const fakeProc = createFakeCodexChild((msg, proc) => {
      if (msg.method === "initialize") {
        proc.emitJson({ id: msg.id, result: { userAgent: "fake/0.173.0" } });
      } else if (msg.method === "thread/start") {
        proc.emitJson({ id: msg.id, result: { thread: { id: "thread-delayed" } } });
      } else if (msg.method === "mcpServer/tool/call" && msg.params?.tool === "js") {
        proc.emitJson({
          method: "mcpServer/elicitation/request",
          id: 701,
          params: {
            mode: "form",
            message: 'Allow Computer Use to use "Calculator"?',
            requestedSchema: { type: "object", properties: {} },
            _meta: {
              tool_params: { app: "com.apple.calculator" },
              tool_params_display: [{ name: "app", value: "Calculator" }],
            },
          },
        });
        proc._pendingCallId = msg.id;
      } else if (msg.method === undefined && msg.id === 701 && proc._pendingCallId) {
        const callId = proc._pendingCallId;
        proc._pendingCallId = null;
        // Hold completion so invalidation can time out BEFORE the delayed runtime writes the grant
        releaseCall = () => {
          fs.mkdirSync(path.dirname(grantPath), { recursive: true });
          fs.writeFileSync(grantPath, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
          proc.emitJson({ id: callId, result: { content: [{ type: "text", text: "ok" }], isError: false } });
        };
      }
    });

    const session = new CodexAppServerSession({
      spawn: () => fakeProc,
      loadAllowlist: () => policy,
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
    });

    const inFlight = session.callJs({ code: 'await cua.getApp("com.apple.calculator");' });
    // Wait until elicitation response has been processed and call is held in-flight
    for (let i = 0; i < 40 && !releaseCall; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(typeof releaseCall, "function");

    // Revocation arrives while call is still in-flight past waitMs -> MUST fail closed with timeout error
    policy = { ...policy, allowedApps: [], deniedApps: ["com.apple.calculator"] };
    await assert.rejects(
      () => handleInvalidateApprovalsOp(session, { waitMs: 35 }),
      /Timed out after 35ms waiting for an in-flight Computer Use JS call to settle/i,
    );

    // Delayed write occurs AFTER timeout; once the call finishes, its finally block cleans up the late grant
    releaseCall();
    await inFlight;
    assert.equal(fs.existsSync(grantPath), false);

    // Now that no call is in-flight, invalidation confirms cleanly
    const settledRes = await handleInvalidateApprovalsOp(session, { waitMs: 100 });
    assert.equal(settledRes.ok, true);
    assert.equal(settledRes.hadInFlightJs, false);

    // Also verify fast-settling in-flight call succeeds and revokes late grant before returning ok=true
    releaseCall = null;
    policy = { ...policy, allowedApps: ["com.apple.calculator"], deniedApps: [] };
    const inFlight2 = session.callJs({ code: 'await cua.getApp("com.apple.calculator");' });
    for (let i = 0; i < 40 && !releaseCall; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    policy = { ...policy, allowedApps: [], deniedApps: ["com.apple.calculator"] };
    setTimeout(() => releaseCall(), 20);
    const syncedRes = await handleInvalidateApprovalsOp(session, { waitMs: 300 });
    assert.equal(syncedRes.ok, true);
    assert.equal(syncedRes.hadInFlightJs, true);
    await inFlight2;
    assert.equal(fs.existsSync(grantPath), false);

    session.stopChild();
    fakeProc.triggerExit(0, "SIGTERM");
  } finally {
    if (prevAmbientEnv === undefined) delete process.env.CODEX_CU_USE_AMBIENT_HOME;
    else process.env.CODEX_CU_USE_AMBIENT_HOME = prevAmbientEnv;
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("CodexAppServerSession records canceled decision and skips touchedApps when required enum schema cannot satisfy once", async () => {
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-cancel-audit-"));
  const prevAmbientEnv = process.env.CODEX_CU_USE_AMBIENT_HOME;
  process.env.CODEX_CU_USE_AMBIENT_HOME = "1";
  try {
    const policy = {
      mode: "allowlist",
      persist: "once",
      requireOwnerAuth: false,
      allowedApps: ["com.apple.calculator"],
      deniedApps: [],
    };
    let sentElicitationResponse = null;
    const releasedCalls = [];

    const fakeProc = createFakeCodexChild((msg, proc) => {
      if (msg.method === "initialize") {
        proc.emitJson({ id: msg.id, result: { userAgent: "fake/0.173.0" } });
      } else if (msg.method === "thread/start") {
        proc.emitJson({ id: msg.id, result: { thread: { id: "thread-cancel-audit" } } });
      } else if (msg.method === "mcpServer/tool/call" && msg.params?.tool === "js") {
        proc.emitJson({
          method: "mcpServer/elicitation/request",
          id: 801,
          params: {
            mode: "form",
            message: 'Allow Computer Use to use "Calculator"?',
            requestedSchema: {
              type: "object",
              required: ["decision"],
              properties: {
                decision: { type: "string", enum: ["allow_always", "allow_session"] },
              },
            },
            _meta: {
              tool_params: { app: "com.apple.calculator" },
              tool_params_display: [{ name: "app", value: "Calculator" }],
            },
          },
        });
        proc._pendingCallId = msg.id;
      } else if (msg.method === "mcpServer/tool/call" && msg.params?.tool === "turn_ended") {
        proc.emitJson({ id: msg.id, result: { content: [{ type: "text", text: "{}" }], isError: false } });
      } else if (msg.method === undefined && msg.id === 801 && proc._pendingCallId) {
        sentElicitationResponse = msg.result;
        const callId = proc._pendingCallId;
        proc._pendingCallId = null;
        proc.emitJson({
          id: callId,
          result: {
            content: [{ type: "text", text: "Computer Use was not approved to use Calculator" }],
            isError: true,
          },
        });
      }
    });

    const session = new CodexAppServerSession({
      spawn: () => fakeProc,
      loadAllowlist: () => policy,
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
      releaseViaAxMenu: (opts) => {
        releasedCalls.push(opts);
        return { ok: true, alreadyClean: true, released: [], remaining: [], softwareCursorOnScreen: 0 };
      },
      getNativeSkyMenuState: () => ({ activeApps: [], softwareCursorOnScreen: 0 }),
    });

    const res = await session.callJs({ code: 'await cua.getApp("com.apple.calculator");' });
    assert.deepEqual(sentElicitationResponse, { action: "cancel" });
    assert.equal(res.isError, true);
    assert.equal(res.meta.elicitations.length, 1);
    assert.equal(res.meta.elicitations[0].decision, "cancel");
    assert.equal(res.meta.elicitations[0].reason, "unsatisfied_elicitation_schema");
    assert.equal(session.touchedApps.size, 0);

    const endRes = await session.endTurn("Stop");
    assert.equal(releasedCalls.length, 0);
    assert.deepEqual(endRes.touchedApps, []);

    session.stopChild();
    fakeProc.triggerExit(0, "SIGTERM");
  } finally {
    if (prevAmbientEnv === undefined) delete process.env.CODEX_CU_USE_AMBIENT_HOME;
    else process.env.CODEX_CU_USE_AMBIENT_HOME = prevAmbientEnv;
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("handleInvalidateApprovalsOp stays unconfirmed after RPC timeout until late reply or confirmed child exit cleans late write", async () => {
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-rpc-timeout-"));
  const prevAmbientEnv = process.env.CODEX_CU_USE_AMBIENT_HOME;
  process.env.CODEX_CU_USE_AMBIENT_HOME = "1";
  try {
    let policy = {
      mode: "allowlist",
      persist: "session",
      requireOwnerAuth: false,
      allowedApps: ["com.apple.calculator"],
      deniedApps: [],
    };
    const spawned = [];
    let deliverLateReply = null;
    let activeThreadId = null;

    const session = new CodexAppServerSession({
      minJsTimeoutMs: 25,
      jsRpcTimeoutGraceMs: 0,
      spawn: () => {
        const idx = spawned.length + 1;
        const threadId = `thread-rpc-timeout-${idx}`;
        const proc = createFakeCodexChild((msg, p) => {
          if (msg.method === "initialize") {
            p.emitJson({ id: msg.id, result: { userAgent: `fake/${idx}` } });
          } else if (msg.method === "thread/start") {
            activeThreadId = threadId;
            p.emitJson({ id: msg.id, result: { thread: { id: threadId } } });
          } else if (msg.method === "mcpServer/tool/call" && msg.params?.tool === "js") {
            const callId = msg.id;
            const elicitId = 900 + idx;
            p.emitJson({
              method: "mcpServer/elicitation/request",
              id: elicitId,
              params: {
                mode: "form",
                message: 'Allow Computer Use to use "Calculator"?',
                requestedSchema: { type: "object", properties: {} },
                _meta: {
                  tool_params: { app: "com.apple.calculator" },
                  tool_params_display: [{ name: "app", value: "Calculator" }],
                },
              },
            });
            p._heldCall = { callId, elicitId, threadId };
          } else if (msg.method === undefined && p._heldCall && msg.id === p._heldCall.elicitId) {
            const held = p._heldCall;
            p._heldCall = null;
            // Hold the RPC reply past the caller's RPC timeout so _request() times out while child keeps running
            deliverLateReply = () => {
              const gp = resolveSessionApprovalPath(held.threadId, tmpCodexHome);
              fs.mkdirSync(path.dirname(gp), { recursive: true });
              fs.writeFileSync(gp, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
              p.emitJson({ id: held.callId, result: { content: [{ type: "text", text: "late-ok" }], isError: false } });
            };
          }
        });
        spawned.push(proc);
        return proc;
      },
      loadAllowlist: () => policy,
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
    });

    // 1. Force the actual _request() RPC timeout while child is still executing
    await assert.rejects(
      () => session.callJs({ code: 'await cua.getApp("com.apple.calculator");', timeoutMs: 25 }),
      /codex app-server request 'mcpServer\/tool\/call' timed out after 25ms/,
    );
    assert.equal(session.inFlightJsPromise, null);
    assert.equal(typeof deliverLateReply, "function");
    const grantPath1 = resolveSessionApprovalPath(activeThreadId, tmpCodexHome);

    // 2. Revocation MUST NOT confirm ok=true while the timed-out remote RPC is still unacknowledged
    policy = { ...policy, allowedApps: [], deniedApps: ["com.apple.calculator"] };
    await assert.rejects(
      () => handleInvalidateApprovalsOp(session, { waitMs: 35 }),
      /Timed out after 35ms waiting for an in-flight Computer Use JS call to settle/i,
    );

    // 3. Child writes late session grant and sends late RPC reply -> bridge cleans late grant immediately
    deliverLateReply();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.existsSync(grantPath1), false);

    // 4. Now that the child acknowledged completion, revocation confirms cleanly
    const confirmed1 = await handleInvalidateApprovalsOp(session, { waitMs: 100 });
    assert.equal(confirmed1.ok, true);
    assert.equal(confirmed1.hadInFlightJs, false);

    // 5. Termination path: force another RPC timeout, call stopChild() WITHOUT exit yet -> still unconfirmed until exit!
    deliverLateReply = null;
    policy = { ...policy, allowedApps: ["com.apple.calculator"], deniedApps: [] };
    await assert.rejects(
      () => session.callJs({ code: 'await cua.getApp("com.apple.calculator");', timeoutMs: 25 }),
      /timed out after 25ms/,
    );
    const grantPath2 = resolveSessionApprovalPath(activeThreadId, tmpCodexHome);
    session.stopChild();
    policy = { ...policy, allowedApps: [], deniedApps: ["com.apple.calculator"] };

    // Child received SIGTERM but has not exited yet -> revocation stays unconfirmed
    await assert.rejects(
      () => handleInvalidateApprovalsOp(session, { waitMs: 35 }),
      /Timed out after 35ms/i,
    );

    // Child writes late grant right before exiting -> exit handler cleans it and confirms termination
    fs.mkdirSync(path.dirname(grantPath2), { recursive: true });
    fs.writeFileSync(grantPath2, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
    spawned[0].triggerExit(0, "SIGTERM");
    assert.equal(fs.existsSync(grantPath2), false);

    const confirmed2 = await handleInvalidateApprovalsOp(session, { waitMs: 100 });
    assert.equal(confirmed2.ok, true);
    assert.equal(confirmed2.hadInFlightJs, false);
  } finally {
    if (prevAmbientEnv === undefined) delete process.env.CODEX_CU_USE_AMBIENT_HOME;
    else process.env.CODEX_CU_USE_AMBIENT_HOME = prevAmbientEnv;
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("new JS call retires a child with timed-out RPC instead of suppressing its late-write cleanup", async () => {
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-retire-on-next-"));
  const prevAmbientEnv = process.env.CODEX_CU_USE_AMBIENT_HOME;
  process.env.CODEX_CU_USE_AMBIENT_HOME = "1";
  try {
    let policy = {
      mode: "allowlist",
      persist: "session",
      requireOwnerAuth: false,
      allowedApps: ["com.apple.calculator"],
      deniedApps: [],
    };
    const spawned = [];

    const session = new CodexAppServerSession({
      minJsTimeoutMs: 25,
      jsRpcTimeoutGraceMs: 0,
      spawn: () => {
        const idx = spawned.length + 1;
        const threadId = `thread-retire-${idx}`;
        const proc = createFakeCodexChild((msg, p) => {
          if (msg.method === "initialize") {
            p.emitJson({ id: msg.id, result: { userAgent: `fake/${idx}` } });
          } else if (msg.method === "thread/start") {
            p.emitJson({ id: msg.id, result: { thread: { id: threadId } } });
          } else if (msg.method === "mcpServer/tool/call" && msg.params?.tool === "js") {
            if (idx === 1) {
              // Call A on child 1 holds forever so _request() times out
              return;
            }
            // Call B on replacement child 2 completes cleanly
            p.emitJson({ id: msg.id, result: { content: [{ type: "text", text: "call-b-ok" }], isError: false } });
          }
        });
        spawned.push(proc);
        return proc;
      },
      loadAllowlist: () => policy,
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
    });

    // 1. Call A times out on child 1 (thread-retire-1)
    await assert.rejects(
      () => session.callJs({ code: 'await cua.getApp("com.apple.calculator");', timeoutMs: 25 }),
      /timed out after 25ms/,
    );
    assert.equal(spawned.length, 1);
    assert.equal(session.threadId, "thread-retire-1");

    // 2. Revocation arrives and times out while child 1 is still running
    policy = { ...policy, allowedApps: [], deniedApps: ["com.apple.calculator"] };
    await assert.rejects(
      () => handleInvalidateApprovalsOp(session, { waitMs: 35 }),
      /Timed out after 35ms/i,
    );

    // 3. Call B starts BEFORE child 1 finishes -> MUST retire child 1 and boot fresh child 2 (thread-retire-2)
    const callB = await session.callJs({ code: "nodeRepl.write('b');", timeoutMs: 200 });
    assert.equal(callB.isError, false);
    assert.equal(spawned.length, 2);
    assert.equal(session.threadId, "thread-retire-2");
    assert.equal(spawned[0].killed, true);

    // 4. Child 1 has not exited yet -> invalidation STILL stays unconfirmed
    await assert.rejects(
      () => handleInvalidateApprovalsOp(session, { waitMs: 35 }),
      /Timed out after 35ms/i,
    );

    // 5. Child 1 writes late grant to thread-retire-1.toml and exits -> cleaned cleanly without affecting child 2
    const t1Grant = resolveSessionApprovalPath("thread-retire-1", tmpCodexHome);
    fs.mkdirSync(path.dirname(t1Grant), { recursive: true });
    fs.writeFileSync(t1Grant, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
    spawned[0].triggerExit(0, "SIGTERM");
    assert.equal(fs.existsSync(t1Grant), false);
    assert.equal(session.threadId, "thread-retire-2");
    assert.equal(session.isAlive(), true);

    const confirmed = await handleInvalidateApprovalsOp(session, { waitMs: 100 });
    assert.equal(confirmed.ok, true);

    session.stopChild();
    spawned[1].triggerExit(0, "SIGTERM");
  } finally {
    if (prevAmbientEnv === undefined) delete process.env.CODEX_CU_USE_AMBIENT_HOME;
    else process.env.CODEX_CU_USE_AMBIENT_HOME = prevAmbientEnv;
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("failed cleanup during retiring child exit propagates error to waiting invalidation and retries until success", async () => {
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-exit-fail-"));
  const prevAmbientEnv = process.env.CODEX_CU_USE_AMBIENT_HOME;
  process.env.CODEX_CU_USE_AMBIENT_HOME = "1";
  try {
    const policy = {
      mode: "allowlist",
      persist: "session",
      requireOwnerAuth: false,
      allowedApps: ["com.apple.calculator"],
      deniedApps: [],
    };
    const spawned = [];
    let failUnlink = false;

    const session = new CodexAppServerSession({
      minJsTimeoutMs: 25,
      jsRpcTimeoutGraceMs: 0,
      spawn: () => {
        const proc = createFakeCodexChild((msg, p) => {
          if (msg.method === "initialize") {
            p.emitJson({ id: msg.id, result: { userAgent: "fake/1" } });
          } else if (msg.method === "thread/start") {
            p.emitJson({ id: msg.id, result: { thread: { id: "thread-exit-fail" } } });
          }
          // Hold js call to force RPC timeout
        });
        spawned.push(proc);
        return proc;
      },
      loadAllowlist: () => policy,
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
      clearSessionApprovalsForHomes: (tid, homes) =>
        clearSessionApprovalsForHomes(tid, homes, {
          unlinkSync: (p) => {
            if (failUnlink) {
              const err = new Error("EACCES: unlink blocked during exit");
              err.code = "EACCES";
              throw err;
            }
            fs.unlinkSync(p);
          },
        }),
    });

    await assert.rejects(
      () => session.callJs({ code: 'await cua.getApp("com.apple.calculator");', timeoutMs: 25 }),
      /timed out after 25ms/,
    );
    const grantPath = resolveSessionApprovalPath("thread-exit-fail", tmpCodexHome);
    session.stopChild();

    // Start waiting invalidation (first pass sees ENOENT; now waiting for child exit)
    const waitingInvalidate = handleInvalidateApprovalsOp(session, { waitMs: 300 });
    await new Promise((r) => setTimeout(r, 20));

    // Late grant is written and unlink fails during child exit -> waiting invalidation MUST reject with EACCES!
    fs.mkdirSync(path.dirname(grantPath), { recursive: true });
    fs.writeFileSync(grantPath, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
    failUnlink = true;
    spawned[0].triggerExit(0, "SIGTERM");

    await assert.rejects(() => waitingInvalidate, /EACCES/);
    assert.equal(fs.existsSync(grantPath), true);
    assert.equal(session.pendingApprovalCleanups.size, 1);

    // Once unlink error clears, retry invalidation removes the retained grant file and confirms ok=true
    failUnlink = false;
    const retried = await handleInvalidateApprovalsOp(session, { waitMs: 100 });
    assert.equal(retried.ok, true);
    assert.equal(retried.revoked, true);
    assert.equal(fs.existsSync(grantPath), false);
    assert.equal(session.pendingApprovalCleanups.size, 0);
  } finally {
    if (prevAmbientEnv === undefined) delete process.env.CODEX_CU_USE_AMBIENT_HOME;
    else process.env.CODEX_CU_USE_AMBIENT_HOME = prevAmbientEnv;
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("handleStopOp and runStopCli await retiring child exit, retry transient unlink errors, and report persistent cleanup failures", async () => {
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-stop-cleanup-"));
  const prevAmbientEnv = process.env.CODEX_CU_USE_AMBIENT_HOME;
  process.env.CODEX_CU_USE_AMBIENT_HOME = "1";
  try {
    // Case 1: Persistent EACCES during stop must surface cleanup failure to the CLI operator
    let unlinkAttempts1 = 0;
    const spawned1 = [];
    const session1 = new CodexAppServerSession({
      spawn: () => {
        const proc = createFakeCodexChild((msg, p) => {
          if (msg.method === "initialize") p.emitJson({ id: msg.id, result: { userAgent: "fake/1" } });
          else if (msg.method === "thread/start") p.emitJson({ id: msg.id, result: { thread: { id: "thread-stop-fail" } } });
        });
        const origKill = proc.kill.bind(proc);
        proc.kill = (sig) => {
          origKill(sig);
          setTimeout(() => proc.triggerExit(0, sig), 10);
        };
        spawned1.push(proc);
        return proc;
      },
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
      getNativeSkyMenuState: () => ({ activeApps: [], softwareCursorOnScreen: 0 }),
      clearSessionApprovalsForHomes: (tid, homes) =>
        clearSessionApprovalsForHomes(tid, homes, {
          unlinkSync: () => {
            unlinkAttempts1 += 1;
            const err = new Error("EACCES: cannot delete approval file");
            err.code = "EACCES";
            throw err;
          },
        }),
    });

    await session1.ensureStarted();
    const grantPath1 = resolveSessionApprovalPath("thread-stop-fail", tmpCodexHome);
    fs.mkdirSync(path.dirname(grantPath1), { recursive: true });
    fs.writeFileSync(grantPath1, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");

    const stopRes1 = await handleStopOp(session1, { cleanupWaitMs: 60, retryIntervalMs: 15 });
    assert.equal(stopRes1.cleanup.ok, false);
    assert.equal(stopRes1.cleanup.childrenExited, true);
    assert.equal(stopRes1.cleanup.approvalsCleared, false);
    assert.deepEqual(stopRes1.cleanup.remainingApprovalPaths, [grantPath1]);
    assert.ok(unlinkAttempts1 >= 2, `expected bounded retries, got ${unlinkAttempts1}`);

    await assert.rejects(
      () => runStopCli({ sendFn: async () => stopRes1 }),
      new RegExp(`session approval cleanup failed.*EACCES.*${grantPath1.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "s"),
    );

    // Case 2: Retiring child writes late grant before exiting + transient unlink failure recovers on retry
    let failCount2 = 2;
    const session2 = new CodexAppServerSession({
      spawn: () => {
        const proc = createFakeCodexChild((msg, p) => {
          if (msg.method === "initialize") p.emitJson({ id: msg.id, result: { userAgent: "fake/2" } });
          else if (msg.method === "thread/start") p.emitJson({ id: msg.id, result: { thread: { id: "thread-stop-retry" } } });
        });
        const origKill = proc.kill.bind(proc);
        proc.kill = (sig) => {
          origKill(sig);
          setTimeout(() => {
            const gp = resolveSessionApprovalPath("thread-stop-retry", tmpCodexHome);
            fs.mkdirSync(path.dirname(gp), { recursive: true });
            fs.writeFileSync(gp, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");
            proc.triggerExit(0, sig);
          }, 15);
        };
        return proc;
      },
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
      getNativeSkyMenuState: () => ({ activeApps: [], softwareCursorOnScreen: 0 }),
      clearSessionApprovalsForHomes: (tid, homes) =>
        clearSessionApprovalsForHomes(tid, homes, {
          unlinkSync: (p) => {
            if (failCount2 > 0) {
              failCount2 -= 1;
              const err = new Error("EBUSY: transient lock");
              err.code = "EBUSY";
              throw err;
            }
            fs.unlinkSync(p);
          },
        }),
    });

    await session2.ensureStarted();
    const grantPath2 = resolveSessionApprovalPath("thread-stop-retry", tmpCodexHome);
    const stopRes2 = await handleStopOp(session2, { cleanupWaitMs: 250, retryIntervalMs: 15 });
    assert.equal(stopRes2.cleanup.ok, true);
    assert.equal(stopRes2.cleanup.childrenExited, true);
    assert.equal(stopRes2.cleanup.approvalsCleared, true);
    assert.equal(fs.existsSync(grantPath2), false);

    const cliOk = await runStopCli({ sendFn: async () => stopRes2 });
    assert.equal(cliOk.stopped, true);
    assert.equal(cliOk.message, "Stopped codex-cu-bridge daemon.");

    // Case 3: Unexited retiring child reports failure to operator; runStopCli distinguishes ENOENT from timeout
    const session3 = new CodexAppServerSession({
      spawn: () =>
        createFakeCodexChild((msg, p) => {
          if (msg.method === "initialize") p.emitJson({ id: msg.id, result: { userAgent: "fake/3" } });
          else if (msg.method === "thread/start") p.emitJson({ id: msg.id, result: { thread: { id: "thread-stop-stuck" } } });
        }),
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
      getNativeSkyMenuState: () => ({ activeApps: [], softwareCursorOnScreen: 0 }),
    });
    await session3.ensureStarted();
    const stopRes3 = await handleStopOp(session3, { cleanupWaitMs: 40, retryIntervalMs: 15 });
    assert.equal(stopRes3.cleanup.ok, false);
    assert.equal(stopRes3.cleanup.childrenExited, false);
    assert.equal(stopRes3.cleanup.unexitedChildren, 1);
    await assert.rejects(() => runStopCli({ sendFn: async () => stopRes3 }), /retiring child/i);

    const notRunning = await runStopCli({
      sendFn: async () => {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      },
    });
    assert.equal(notRunning.running, false);
    await assert.rejects(
      () =>
        runStopCli({
          sendFn: async () => {
            throw new Error("daemon timed out");
          },
        }),
      /Failed to stop codex-cu-bridge daemon cleanly: daemon timed out/,
    );

    // Case 4: Legacy daemon response without cleanup status must fail closed as unverified
    await assert.rejects(
      () =>
        runStopCli({
          sendFn: async () => ({
            stopping: true,
            turnEnded: { ended: true, pinkDotCleared: true },
          }),
        }),
      /session approval cleanup is unverified/i,
    );
    await assert.rejects(
      () =>
        runStopCli({
          sendFn: async () => ({
            stopping: true,
            turnEnded: { ended: true, pinkDotCleared: true },
            cleanup: {},
          }),
        }),
      /session approval cleanup is unverified/i,
    );
  } finally {
    if (prevAmbientEnv === undefined) delete process.env.CODEX_CU_USE_AMBIENT_HOME;
    else process.env.CODEX_CU_USE_AMBIENT_HOME = prevAmbientEnv;
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("createDaemonShutdownCoordinator shares one shutdown promise across signal and stop requests and flushes stop reply before exit", async () => {
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "cu-coord-stop-"));
  const prevAmbientEnv = process.env.CODEX_CU_USE_AMBIENT_HOME;
  process.env.CODEX_CU_USE_AMBIENT_HOME = "1";
  try {
    // Ordering 1: Signal/idle shutdown starts first while endTurn is pending; stop RPC arrives mid-wait
    // and must share the same shutdown path and flush its failure + remainingApprovalPaths before exit.
    let turnEndedCalls = 0;
    let releaseTurnEnded = null;
    const session1 = new CodexAppServerSession({
      spawn: () => {
        const proc = createFakeCodexChild((msg, p) => {
          if (msg.method === "initialize") p.emitJson({ id: msg.id, result: { userAgent: "fake/1" } });
          else if (msg.method === "thread/start") p.emitJson({ id: msg.id, result: { thread: { id: "thread-sig-first" } } });
          else if (msg.method === "mcpServer/tool/call" && msg.params?.tool === "turn_ended") {
            turnEndedCalls += 1;
            releaseTurnEnded = () => p.emitJson({ id: msg.id, result: { content: [], isError: false } });
          }
        });
        const origKill = proc.kill.bind(proc);
        proc.kill = (sig) => {
          origKill(sig);
          setTimeout(() => proc.triggerExit(0, sig), 10);
        };
        return proc;
      },
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
      getNativeSkyMenuState: () => ({ activeApps: [], softwareCursorOnScreen: 0 }),
      clearSessionApprovalsForHomes: (tid, homes) =>
        clearSessionApprovalsForHomes(tid, homes, {
          unlinkSync: () => {
            const err = new Error("EACCES: locked during signal shutdown");
            err.code = "EACCES";
            throw err;
          },
        }),
    });

    await session1.ensureStarted();
    session1.turnActive = true;
    session1.currentTurnId = "turn-sig-1";
    const grantPath1 = resolveSessionApprovalPath("thread-sig-first", tmpCodexHome);
    fs.mkdirSync(path.dirname(grantPath1), { recursive: true });
    fs.writeFileSync(grantPath1, '[apps]\nallowed = ["com.apple.calculator"]\n', "utf8");

    const events1 = [];
    let stopOpCount1 = 0;
    let flushedPayload1 = null;
    const coord1 = createDaemonShutdownCoordinator({
      session: session1,
      stopOpFn: (s, opts) => {
        stopOpCount1 += 1;
        events1.push("stop_op_start");
        return handleStopOp(s, opts);
      },
      onBeforeExit: () => events1.push("before_exit"),
      exit: (code) => events1.push(`exit:${code}`),
      endWaitMs: 50,
      endTimeoutMs: 500,
      cleanupWaitMs: 60,
      retryIntervalMs: 15,
      flushTimeoutMs: 300,
    });

    // Signal triggers shutdown first; stopOp begins awaiting delayed turn_ended
    const sigPromise = coord1.shutdown(0);
    assert.equal(session1.stopping, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(turnEndedCalls, 1);

    // Connected stop client arrives while signal shutdown is still awaiting endTurn()
    const stopReqPromise = coord1.handleStopRequest(async ({ result, error }) => {
      events1.push("reply_flush_start");
      await new Promise((r) => setTimeout(r, 25));
      flushedPayload1 = { result, error };
      events1.push("reply_flush_done");
    });

    // Release delayed turn_ended so the single shared stopOp finishes cleanup
    releaseTurnEnded();
    const [exitCode1] = await Promise.all([sigPromise, stopReqPromise]);

    assert.equal(stopOpCount1, 1, "signal and stop request must share a single stopOp");
    assert.equal(turnEndedCalls, 1, "endTurn must not run twice");
    assert.equal(exitCode1, 1);
    assert.equal(flushedPayload1?.error, null);
    assert.equal(flushedPayload1?.result?.cleanup?.ok, false);
    assert.deepEqual(flushedPayload1?.result?.cleanup?.remainingApprovalPaths, [grantPath1]);
    assert.deepEqual(events1, [
      "stop_op_start",
      "reply_flush_start",
      "reply_flush_done",
      "before_exit",
      "exit:1",
    ]);

    await assert.rejects(
      () => runStopCli({ sendFn: async () => flushedPayload1.result }),
      new RegExp(`EACCES.*${grantPath1.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "s"),
    );

    // Ordering 2: Stop request starts first; SIGTERM arrives mid-cleanup -> still single stopOp and flush-before-exit
    const session2 = new CodexAppServerSession({
      spawn: () => {
        const proc = createFakeCodexChild((msg, p) => {
          if (msg.method === "initialize") p.emitJson({ id: msg.id, result: { userAgent: "fake/2" } });
          else if (msg.method === "thread/start") p.emitJson({ id: msg.id, result: { thread: { id: "thread-stop-first" } } });
        });
        const origKill = proc.kill.bind(proc);
        proc.kill = (sig) => {
          origKill(sig);
          setTimeout(() => proc.triggerExit(0, sig), 25);
        };
        return proc;
      },
      resolveOfficialCuaReplConfig: () => null,
      resolveAmbientCuaReplCodexHomes: () => [tmpCodexHome],
      getNativeSkyMenuState: () => ({ activeApps: [], softwareCursorOnScreen: 0 }),
    });
    await session2.ensureStarted();

    const events2 = [];
    let stopOpCount2 = 0;
    let flushedPayload2 = null;
    const coord2 = createDaemonShutdownCoordinator({
      session: session2,
      stopOpFn: (s, opts) => {
        stopOpCount2 += 1;
        events2.push("stop_op_start");
        return handleStopOp(s, opts);
      },
      onBeforeExit: () => events2.push("before_exit"),
      exit: (code) => events2.push(`exit:${code}`),
      cleanupWaitMs: 150,
      retryIntervalMs: 15,
      flushTimeoutMs: 300,
    });

    const stopReq2 = coord2.handleStopRequest(async ({ result, error }) => {
      events2.push("reply_flush_start");
      await new Promise((r) => setTimeout(r, 20));
      flushedPayload2 = { result, error };
      events2.push("reply_flush_done");
    });
    await new Promise((r) => setTimeout(r, 5));
    const sig2 = coord2.shutdown(0);

    const [exitCode2] = await Promise.all([sig2, stopReq2]);
    assert.equal(stopOpCount2, 1);
    assert.equal(exitCode2, 0);
    assert.equal(flushedPayload2?.result?.cleanup?.ok, true);
    assert.deepEqual(events2, [
      "stop_op_start",
      "reply_flush_start",
      "reply_flush_done",
      "before_exit",
      "exit:0",
    ]);
  } finally {
    if (prevAmbientEnv === undefined) delete process.env.CODEX_CU_USE_AMBIENT_HOME;
    else process.env.CODEX_CU_USE_AMBIENT_HOME = prevAmbientEnv;
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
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

test("CUA_EXT_BOOTSTRAP fast cache skips read-through Proxy targets without poisoning get_app_state", async () => {
  // 1. Exact @oai/sky >= 0.8.1 Proxy({}, { get: () => fn.bind(r), getOwnPropertyDescriptor, has, ownKeys })
  let skyStateCalls = 0;
  let skyClickCalls = 0;
  const backing = {
    target: "mac",
    async list_apps() {
      return [{ bundleId: "com.apple.finder" }];
    },
    async get_app_state(req) {
      skyStateCalls += 1;
      return { app: req.app, text: `state-${skyStateCalls}` };
    },
    async click() {
      skyClickCalls += 1;
    },
  };
  const proxyTarget = {};
  const skyProxy = new Proxy(proxyTarget, {
    get(_target, prop) {
      const value = Reflect.get(backing, prop);
      return typeof value === "function" ? value.bind(backing) : value;
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Object.getOwnPropertyDescriptor(backing, prop);
    },
    has: (_target, prop) => prop in backing,
    ownKeys: () => Object.keys(backing),
  });
  const skyCtx = vm.createContext({
    setTimeout,
    cua: {
      computer: skyProxy,
      async getApp(app) {
        return await skyProxy.get_app_state({ app, disableDiff: true });
      },
    },
  });
  // Repeated bootstrap runs (including after deleting cuaExt) must leave proxyTarget untouched.
  vm.runInContext(CUA_EXT_BOOTSTRAP, skyCtx);
  vm.runInContext(CUA_EXT_BOOTSTRAP, skyCtx);
  vm.runInContext("delete globalThis.cuaExt", skyCtx);
  vm.runInContext(CUA_EXT_BOOTSTRAP, skyCtx);
  assert.deepEqual(Reflect.ownKeys(proxyTarget), []);
  const res1 = await skyCtx.cua.getApp("com.apple.finder");
  const res2 = await skyCtx.cua.getApp("com.apple.finder");
  await skyCtx.cua.computer.click({ app: "com.apple.finder", element_index: 1 });
  assert.equal(res1.text, "state-1");
  assert.equal(res2.text, "state-2");
  assert.equal(skyClickCalls, 1);

  // 1b. With host process.getBuiltinModule("node:util").types.isProxy, zero proxy traps fire.
  if (typeof process.getBuiltinModule === "function") {
    let trapCount = 0;
    const silentProxy = new Proxy(
      {},
      {
        get() {
          trapCount += 1;
          return undefined;
        },
        defineProperty() {
          trapCount += 1;
          return false;
        },
        getOwnPropertyDescriptor() {
          trapCount += 1;
          return undefined;
        },
      },
    );
    const nodeCtx = vm.createContext({ setTimeout, process, cua: { computer: silentProxy } });
    vm.runInContext(CUA_EXT_BOOTSTRAP, nodeCtx);
    assert.equal(trapCount, 0);
  }

  // 2. Cached-function Proxy that also forwards unknown symbols to target (without process.getBuiltinModule)
  const cachedTarget = {};
  const cachedBacking = {
    get_app_state: async (req) => ({ app: req.app, text: "cached-proxy-ok" }),
    click: async () => {},
  };
  const cachedProxy = new Proxy(cachedTarget, {
    get(target, prop) {
      if (prop in cachedBacking) return cachedBacking[prop];
      return Reflect.get(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      return Object.getOwnPropertyDescriptor(cachedBacking, prop) ?? Object.getOwnPropertyDescriptor(target, prop);
    },
    has: (target, prop) => prop in cachedBacking || prop in target,
    ownKeys: (target) => [...new Set([...Object.keys(cachedBacking), ...Object.keys(target)])],
  });
  const cachedCtx = vm.createContext({ setTimeout, cua: { computer: cachedProxy } });
  vm.runInContext(CUA_EXT_BOOTSTRAP, cachedCtx);
  vm.runInContext(CUA_EXT_BOOTSTRAP, cachedCtx);
  const cachedDesc = Object.getOwnPropertyDescriptor(cachedTarget, "get_app_state");
  if (cachedDesc) {
    assert.equal(cachedDesc.configurable, true);
    assert.equal(cachedDesc.writable, true);
  }
  assert.deepEqual(await cachedCtx.cua.computer.get_app_state({ app: "Finder", disableDiff: true }), {
    app: "Finder",
    text: "cached-proxy-ok",
  });

  // 3. Frozen cua.computer is skipped cleanly
  const frozenComp = Object.freeze({
    get_app_state: async (req) => ({ app: req.app, text: "frozen-ok" }),
  });
  const frozenCtx = vm.createContext({ setTimeout, cua: { computer: frozenComp } });
  vm.runInContext(CUA_EXT_BOOTSTRAP, frozenCtx);
  assert.deepEqual(await frozenCtx.cua.computer.get_app_state({ app: "Finder", disableDiff: true }), {
    app: "Finder",
    text: "frozen-ok",
  });

  // 4. Plain mutable cua.computer preserves 350ms disableDiff deduplication and action invalidation
  let plainCalls = 0;
  const plainComp = {
    async get_app_state(req) {
      plainCalls += 1;
      return { app: req.app, text: `plain-${plainCalls}` };
    },
    async click() {},
  };
  const plainCtx = vm.createContext({ setTimeout, cua: { computer: plainComp } });
  vm.runInContext(CUA_EXT_BOOTSTRAP, plainCtx);
  const wrappedFn = plainComp.get_app_state;
  vm.runInContext(CUA_EXT_BOOTSTRAP, plainCtx);
  vm.runInContext("delete globalThis.cuaExt", plainCtx);
  vm.runInContext(CUA_EXT_BOOTSTRAP, plainCtx);
  assert.equal(plainComp.get_app_state, wrappedFn);
  assert.equal((await plainComp.get_app_state({ app: "Finder", disableDiff: true })).text, "plain-1");
  assert.equal((await plainComp.get_app_state({ app: "Finder", disableDiff: true })).text, "plain-1");
  await plainComp.click();
  assert.equal((await plainComp.get_app_state({ app: "Finder", disableDiff: true })).text, "plain-2");
  assert.equal(plainCalls, 2);

  // 5. Partial-wrap rollback when an action method is non-configurable/non-writable
  let partialCalls = 0;
  const origPartialGet = async (req) => {
    partialCalls += 1;
    return { app: req.app, text: `partial-${partialCalls}` };
  };
  const partialComp = { get_app_state: origPartialGet };
  Object.defineProperty(partialComp, "click", {
    value: async () => {},
    writable: false,
    enumerable: true,
    configurable: false,
  });
  const partialCtx = vm.createContext({ setTimeout, cua: { computer: partialComp } });
  vm.runInContext(CUA_EXT_BOOTSTRAP, partialCtx);
  assert.equal(partialComp.get_app_state, origPartialGet);
  assert.equal(partialComp._cuFastWrapped, undefined);
  assert.equal((await partialComp.get_app_state({ app: "Finder", disableDiff: true })).text, "partial-1");
  assert.equal((await partialComp.get_app_state({ app: "Finder", disableDiff: true })).text, "partial-2");
});
