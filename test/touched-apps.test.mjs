import test from "node:test";
import assert from "node:assert/strict";
import { isNotApprovedContent, shouldRecordTouchedSurfaceApp } from "../src/bridge.mjs";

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
