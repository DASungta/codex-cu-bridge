#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const VERSION = "0.4.1";
const HOME = os.homedir();
const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, ".codex");
const DEFAULT_SKY_CLIENT_BIN = path.join(
  CODEX_HOME,
  "computer-use",
  "Codex Computer Use.app",
  "Contents",
  "SharedSupport",
  "SkyComputerUseClient.app",
  "Contents",
  "MacOS",
  "SkyComputerUseClient",
);
const SELF_PATH = (() => {
  const raw = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(raw);
  } catch {
    return raw;
  }
})();
const SELF_DIR = path.dirname(SELF_PATH);
const REPO_ROOT = path.resolve(SELF_DIR, "..");
const CONFIG_DIR = path.join(HOME, ".config", "codex-cu-bridge");
const ALLOWLIST_PATH = path.join(CONFIG_DIR, "allowlist.json");
const CACHE_DIR = path.join(HOME, "Library", "Caches", "codex-cu-bridge");
const SOCKET_PATH = path.join(CACHE_DIR, "bridge.sock");
const PID_PATH = path.join(CACHE_DIR, "bridge.pid");
const DOCS_CACHE_PATH = path.join(CACHE_DIR, "cua_repl_docs.md");
const SHOTS_DIR = path.join(CACHE_DIR, "screenshots");
const INSPECTOR_SRC_PATH = fs.existsSync(path.join(REPO_ROOT, "native", "sky-menu-inspector.swift"))
  ? path.join(REPO_ROOT, "native", "sky-menu-inspector.swift")
  : path.join(SELF_DIR, "sky-menu-inspector.swift");
const INSPECTOR_BIN_PATH = path.join(CACHE_DIR, "sky-menu-inspector");
const DEFAULT_TURN_IDLE_SEC = Number(process.env.CODEX_CU_TURN_IDLE_SEC ?? "20");
const DEFAULT_IDLE_TIMEOUT_SEC = Number(process.env.CODEX_CU_IDLE_TIMEOUT_SEC ?? "180");

const DEFAULT_ALLOWLIST = {
  mode: "allowlist", // "allowlist" | "ask" | "allow-all"
  persist: "session", // "once" | "session"
  allowedApps: [
    "com.apple.finder",
    "com.apple.Safari",
    "com.google.Chrome",
    "com.apple.calculator",
    "com.apple.TextEdit",
    "com.apple.Preview",
  ],
  deniedApps: [
    "com.apple.systempreferences",
    "com.apple.keychainaccess",
    "com.1password.1password",
    "com.bitwarden.desktop",
  ],
};

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function resolveCodexBinary() {
  const candidates = [
    process.env.CODEX_CU_CODEX_BIN,
    path.join(HOME, ".local", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return "codex";
}

function readConfiguredMcpServerNames() {
  const configPath = path.join(CODEX_HOME, "config.toml");
  const names = new Set();
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    for (const line of raw.split(/\r?\n/u)) {
      const m = /^\s*\[mcp_servers\.([^\s.\]]+)\s*(?:\.|\])/u.exec(line);
      if (m && m[1]) {
        const name = m[1].replace(/^["']|["']$/gu, "");
        if (name && name !== "cua_repl") names.add(name);
      }
    }
  } catch {}
  return [...names];
}

function resolveSkyTurnEndedCommand() {
  const configPath = path.join(CODEX_HOME, "config.toml");
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const m = /^\s*notify\s*=\s*(\[[^\n]+\])/mu.exec(raw);
    if (m && m[1]) {
      const parsed = JSON.parse(m[1]);
      if (
        Array.isArray(parsed) &&
        parsed.length >= 2 &&
        typeof parsed[0] === "string" &&
        parsed[0].includes("SkyComputerUseClient") &&
        fs.existsSync(parsed[0])
      ) {
        return { bin: parsed[0], args: parsed.slice(1).map(String) };
      }
    }
  } catch {}
  if (fs.existsSync(DEFAULT_SKY_CLIENT_BIN)) {
    return { bin: DEFAULT_SKY_CLIENT_BIN, args: ["turn-ended"] };
  }
  return null;
}

function runSkyTurnEndedNotify({ threadId, turnId, waitMs = 1500 }) {
  if (process.platform !== "darwin") {
    return Promise.resolve({ attempted: false, reason: "non_darwin" });
  }
  const cmd = resolveSkyTurnEndedCommand();
  if (!cmd) {
    return Promise.resolve({ attempted: false, reason: "sky_client_not_found" });
  }
  const payload = JSON.stringify({
    type: "agent-turn-complete",
    "thread-id": String(threadId || ""),
    "turn-id": String(turnId || "turn-1"),
    cwd: CODEX_HOME,
    "input-messages": [],
    "last-assistant-message": "",
  });
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let child;
    try {
      child = spawn(cmd.bin, [...cmd.args, payload], {
        cwd: CODEX_HOME,
        stdio: "ignore",
        env: process.env,
      });
    } catch (err) {
      resolve({ attempted: true, ok: false, error: err?.message || String(err) });
      return;
    }
    // Wait briefly for fast XPC completion (~50-200ms); if still pending (e.g. first-time
    // macOS Automation prompt or host missing NSAppleEventsUsageDescription), unref and return.
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.unref();
      } catch {}
      resolve({
        attempted: true,
        ok: false,
        pending: true,
        elapsedMs: Date.now() - startedAt,
      });
    }, waitMs);
    timer.unref();
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        attempted: true,
        ok: false,
        elapsedMs: Date.now() - startedAt,
        error: err?.message || String(err),
      });
    });
    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        attempted: true,
        ok: code === 0,
        code,
        signal,
        elapsedMs: Date.now() - startedAt,
      });
    });
  });
}

function ensureAllowlistFile() {
  ensureDir(CONFIG_DIR);
  if (!fs.existsSync(ALLOWLIST_PATH)) {
    fs.writeFileSync(ALLOWLIST_PATH, JSON.stringify(DEFAULT_ALLOWLIST, null, 2) + "\n", "utf8");
  }
}

function loadAllowlist() {
  ensureAllowlistFile();
  try {
    const parsed = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, "utf8"));
    return {
      mode: ["allowlist", "ask", "allow-all"].includes(parsed.mode) ? parsed.mode : "allowlist",
      persist: parsed.persist === "once" ? "once" : "session",
      allowedApps: Array.isArray(parsed.allowedApps) ? parsed.allowedApps.map(String) : [],
      deniedApps: Array.isArray(parsed.deniedApps) ? parsed.deniedApps.map(String) : [],
    };
  } catch {
    return { ...DEFAULT_ALLOWLIST };
  }
}

function saveAllowlist(policy) {
  ensureDir(CONFIG_DIR);
  fs.writeFileSync(ALLOWLIST_PATH, JSON.stringify(policy, null, 2) + "\n", "utf8");
}

function matchPattern(pattern, value) {
  if (!pattern || !value) return false;
  const escaped = pattern
    .trim()
    .toLowerCase()
    .replace(/[.+?^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*/gu, ".*");
  return new RegExp(`^${escaped}$`, "u").test(value.trim().toLowerCase());
}

function matchesAny(patterns, values) {
  for (const pattern of patterns) {
    for (const value of values) {
      if (matchPattern(pattern, value)) return pattern;
    }
  }
  return null;
}

function extractElicitationApp(params) {
  const meta = params && typeof params._meta === "object" && params._meta ? params._meta : {};
  const toolParams = meta.tool_params && typeof meta.tool_params === "object" ? meta.tool_params : {};
  const displayEntries = Array.isArray(meta.tool_params_display) ? meta.tool_params_display : [];
  const displayApp = displayEntries.find((e) => e && (e.name === "app" || e.display_name === "App"))?.value;
  const message = typeof params?.message === "string" ? params.message : "";
  const msgMatch =
    message.match(/Allow (?:Computer Use|ChatGPT) to use ["“]?(.+?)["”]?\?$/iu)?.[1] ?? null;

  const appId =
    (typeof toolParams.app === "string" && toolParams.app.trim()) ||
    (typeof meta.app === "string" && meta.app.trim()) ||
    null;
  const appName =
    (typeof displayApp === "string" && displayApp.trim()) ||
    (typeof meta.app_name === "string" && meta.app_name.trim()) ||
    (typeof meta.appName === "string" && meta.appName.trim()) ||
    (msgMatch && msgMatch.trim()) ||
    appId ||
    "unknown";
  const riskLevel = typeof meta.riskLevel === "string" ? meta.riskLevel : "unknown";
  return { appId, appName, message, riskLevel };
}

function buildAcceptElicitationResponse(params, persistChoice) {
  if (params?.mode === "url") return { action: "cancel" };
  const schema =
    params?.requestedSchema && typeof params.requestedSchema === "object"
      ? params.requestedSchema
      : null;
  const props =
    schema && schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const content = {};
  for (const [key, field] of Object.entries(props)) {
    if (!field || typeof field !== "object") continue;
    const options = Array.isArray(field.oneOf)
      ? field.oneOf.map((o) => String(o.const))
      : Array.isArray(field.enum)
        ? field.enum.map(String)
        : [];
    if (options.length > 0) {
      const preferred =
        persistChoice === "session"
          ? options.find((o) => o.toLowerCase().includes("session")) ??
            options.find((o) => /^(?:once|accept|approve|allow)/iu.test(o))
          : options.find((o) => /^(?:once|accept|approve|allow)/iu.test(o));
      if (preferred !== undefined) content[key] = preferred;
    } else if (field.type === "boolean") {
      content[key] = false;
    } else if (field.default !== undefined && field.default !== null) {
      content[key] = field.default;
    }
  }
  const required = Array.isArray(schema?.required) ? schema.required : [];
  if (required.some((k) => !Object.hasOwn(content, k))) {
    return { action: "cancel" };
  }
  const metaPersist = persistChoice === "session" ? { _meta: { persist: "session" } } : {};
  return {
    action: "accept",
    ...metaPersist,
    ...(schema ? { content } : {}),
  };
}

function isBoilerplateCuaDocs(text) {
  return (
    typeof text === "string" &&
    text.length > 5000 &&
    text.startsWith("## Computer Use") &&
    text.includes("## API") &&
    text.includes("declare const cua")
  );
}

function isInactivityResetResponse(raw) {
  return (raw?.content ?? []).some(
    (item) =>
      item?.type === "text" &&
      typeof item.text === "string" &&
      item.text.includes("Kernel state was reset after inactivity"),
  );
}

function isSelfInitializingCode(code) {
  return /\bcua\.(?:getApp|listApps|getState|listBrowsers|listTabs|getBrowser|getTab|createBrowserTab)\s*\(/u.test(
    String(code || ""),
  );
}

export function isNotApprovedContent(content) {
  return (content ?? []).some(
    (item) =>
      item?.type === "text" &&
      typeof item.text === "string" &&
      /Computer Use was not approved|\[APPROVAL_REQUIRED\]/iu.test(item.text),
  );
}

export function shouldRecordTouchedSurfaceApp({
  surfaceAppId,
  elicitations = [],
  rawIsError = false,
  content = [],
  alreadyTouched = false,
}) {
  const id = typeof surfaceAppId === "string" ? surfaceAppId.trim() : "";
  if (!id) return false;
  const lower = id.toLowerCase();
  const matchesEvent = (e) =>
    (typeof e?.appId === "string" && e.appId.trim().toLowerCase() === lower) ||
    (typeof e?.appName === "string" && e.appName.trim().toLowerCase() === lower);

  const matching = elicitations.filter(matchesEvent);
  if (matching.length > 0) {
    const latest = matching[matching.length - 1];
    return latest.decision === "accept";
  }

  const anyBlocked = elicitations.some((e) => e?.decision !== "accept");
  if (anyBlocked && !alreadyTouched) {
    return false;
  }

  if (rawIsError && !alreadyTouched && isNotApprovedContent(content)) {
    return false;
  }

  return true;
}

function saveScreenshot(base64Data, mimeType) {
  ensureDir(SHOTS_DIR);
  const ext = mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : "png";
  const filename = `shot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`;
  const fullPath = path.join(SHOTS_DIR, filename);
  const buf = Buffer.from(base64Data, "base64");
  fs.writeFileSync(fullPath, buf);
  // Keep at most 50 recent screenshots
  try {
    const files = fs
      .readdirSync(SHOTS_DIR)
      .filter((f) => f.startsWith("shot-"))
      .sort();
    while (files.length > 50) {
      const old = files.shift();
      if (old) fs.rmSync(path.join(SHOTS_DIR, old), { force: true });
    }
  } catch {}
  return { fullPath, bytes: buf.length };
}

class CodexAppServerSession {
  constructor() {
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.threadId = null;
    this.bootPromise = null;
    this.queue = Promise.resolve();
    this.cuaReplStatus = "stopped";
    this.activeElicitations = [];
    this.recentElicitations = [];
    this.touchedApps = new Map();
    this.codexBin = resolveCodexBinary();
    this.startedAt = null;
    this.callCount = 0;
    this.turnSeq = 0;
    this.turnActive = false;
    this.lastTurnEndedAt = null;
  }

  enqueue(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  isAlive() {
    return Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed && this.threadId);
  }

  async ensureStarted() {
    if (this.isAlive()) return;
    if (this.bootPromise) return this.bootPromise;
    this.bootPromise = this._start().finally(() => {
      this.bootPromise = null;
    });
    return this.bootPromise;
  }

  async _start() {
    this.stopChild();
    const disabledServers = readConfiguredMcpServerNames();
    const args = [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
      "-c",
      "features.apps=false",
    ];
    for (const name of disabledServers) {
      args.push("-c", `mcp_servers.${name}.enabled=false`);
    }

    const proc = spawn(this.codexBin, args, {
      cwd: CODEX_HOME,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CODEX_HOME },
    });
    this.proc = proc;
    this.startedAt = new Date().toISOString();
    this.cuaReplStatus = "starting";

    proc.stderr.on("data", () => {
      // Drain stderr to prevent buffer backpressure
    });

    proc.on("exit", (code, signal) => {
      this.cuaReplStatus = "stopped";
      this.threadId = null;
      const err = new Error(`codex app-server exited (code=${code}, signal=${signal})`);
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(err);
      }
      this.pending.clear();
      if (this.proc === proc) this.proc = null;
    });

    this.rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      this._handleMessage(msg);
    });

    await this._request(
      "initialize",
      {
        clientInfo: { name: "codex-cu-bridge", version: VERSION },
        capabilities: { experimentalApi: true },
      },
      15000,
    );
    this._notify("initialized");

    const threadResp = await this._request(
      "thread/start",
      {
        ephemeral: true,
        cwd: CODEX_HOME,
        approvalPolicy: {
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        },
      },
      20000,
    );
    this.threadId = threadResp?.thread?.id ?? null;
    if (!this.threadId) {
      throw new Error("codex app-server thread/start did not return a thread id");
    }
  }

  _send(msg) {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error("codex app-server stdin is not writable");
    }
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  _notify(method, params) {
    const msg = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    this._send(msg);
  }

  _request(method, params, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._send({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _handleMessage(msg) {
    if (msg.method === undefined && msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.method === "mcpServer/startupStatus/updated" && msg.params?.name === "cua_repl") {
      this.cuaReplStatus = msg.params.status || this.cuaReplStatus;
      return;
    }

    if (msg.method === "mcpServer/elicitation/request" && msg.id !== undefined) {
      this._handleElicitation(msg.id, msg.params);
      return;
    }

    // Cancel any other unexpected interactive server requests cleanly
    if (msg.method !== undefined && msg.id !== undefined) {
      try {
        this._send({ jsonrpc: "2.0", id: msg.id, result: { action: "cancel" } });
      } catch {}
    }
  }

  _handleElicitation(id, params) {
    const policy = loadAllowlist();
    const info = extractElicitationApp(params);
    const candidates = [info.appId, info.appName].filter(Boolean);

    const deniedBy = matchesAny(policy.deniedApps, candidates);
    let decision = "cancel";
    let reason = "not_in_allowlist";
    let matchedRule = null;

    if (deniedBy) {
      decision = "cancel";
      reason = `denied_by_rule:${deniedBy}`;
    } else if (policy.mode === "allow-all") {
      decision = "accept";
      reason = "mode:allow-all";
    } else if (policy.mode === "allowlist") {
      matchedRule = matchesAny(policy.allowedApps, candidates);
      if (matchedRule) {
        decision = "accept";
        reason = `allowed_by_rule:${matchedRule}`;
      }
    } else {
      decision = "cancel";
      reason = "mode:ask";
    }

    const event = {
      at: new Date().toISOString(),
      ...info,
      decision,
      reason,
    };
    this.activeElicitations.push(event);
    this.recentElicitations.push(event);
    if (this.recentElicitations.length > 20) this.recentElicitations.shift();
    if (decision === "accept" && (info.appId || info.appName)) {
      const key = info.appId || info.appName;
      this.touchedApps.set(key, {
        appId: info.appId || null,
        appName: info.appName || key,
        lastTouchedAt: event.at,
      });
    }

    const response =
      decision === "accept"
        ? buildAcceptElicitationResponse(params, policy.persist)
        : { action: "cancel" };
    try {
      this._send({ jsonrpc: "2.0", id, result: response });
    } catch {}
  }

  async callJs({ code, title, includeDocs = false, saveImagesOnly = false, timeoutMs = 90000 }) {
    return this.enqueue(async () => {
      await this.ensureStarted();
      this.activeElicitations = [];
      this.callCount += 1;
      if (!this.turnActive) {
        this.turnSeq += 1;
        this.turnActive = true;
      }
      const turnId = `turn-${this.turnSeq || 1}`;
      const turnMeta = JSON.stringify({
        session_id: this.threadId,
        turn_id: turnId,
        thread_id: this.threadId,
      });
      const t0 = Date.now();
      const invokeOnce = () =>
        this._request(
          "mcpServer/tool/call",
          {
            threadId: this.threadId,
            server: "cua_repl",
            tool: "js",
            arguments: {
              code: String(code),
              title: title ? String(title) : "Run Computer Use JS",
            },
            _meta: {
              "x-codex-turn-metadata": turnMeta,
            },
          },
          timeoutMs,
        );

      let raw = await invokeOnce();
      let retriedAfterInactivityReset = false;
      if (isInactivityResetResponse(raw) && isSelfInitializingCode(code)) {
        this.activeElicitations = [];
        retriedAfterInactivityReset = true;
        raw = await invokeOnce();
      }
      const elapsedMs = Date.now() - t0;
      const elicitations = [...this.activeElicitations];
      this.activeElicitations = [];

      const content = [];
      const savedImages = [];
      let docsOmitted = false;

      for (const item of raw?.content ?? []) {
        if (item?.type === "text" && typeof item.text === "string") {
          if (isBoilerplateCuaDocs(item.text)) {
            ensureDir(CACHE_DIR);
            try {
              fs.writeFileSync(DOCS_CACHE_PATH, item.text, "utf8");
            } catch {}
            if (!includeDocs) {
              docsOmitted = true;
              continue;
            }
          }
          content.push({ type: "text", text: item.text });
        } else if (item?.type === "image" && typeof item.data === "string") {
          const saved = saveScreenshot(item.data, item.mimeType || "image/png");
          savedImages.push({ path: saved.fullPath, bytes: saved.bytes, mimeType: item.mimeType || "image/png" });
          if (saveImagesOnly) {
            content.push({
              type: "text",
              text: `[screenshot saved: ${saved.fullPath} (${saved.bytes} bytes)]`,
            });
          } else {
            content.push({
              type: "image",
              data: item.data,
              mimeType: item.mimeType || "image/png",
            });
            content.push({
              type: "text",
              text: `[screenshot saved: ${saved.fullPath}]`,
            });
          }
        } else if (item) {
          content.push(item);
        }
      }

      const blocked = elicitations.filter((e) => e.decision !== "accept");
      if (blocked.length > 0) {
        const lines = blocked.map((b) => {
          const target = b.appId || b.appName;
          return (
            `[APPROVAL_REQUIRED] Blocked access to "${b.appName}"` +
            (b.appId ? ` (${b.appId})` : "") +
            ` [reason=${b.reason}, risk=${b.riskLevel}].\n` +
            `Ask the user for confirmation before operating this app. To allow it, run:\n` +
            `  codex-cu-bridge allow add "${target}"`
          );
        });
        content.push({ type: "text", text: lines.join("\n\n") });
      }

      if (content.length === 0) {
        content.push({
          type: "text",
          text: docsOmitted ? "(ok; initial cua_repl docs cached)" : "(ok)",
        });
      }

      const toolSurface = raw?._meta?.["codex/toolSurface"] ?? null;
      const rawSurfaceAppId = toolSurface?.app?.appId;
      const surfaceAppId = typeof rawSurfaceAppId === "string" ? rawSurfaceAppId.trim() : "";
      const existingTouched = surfaceAppId ? this.touchedApps.get(surfaceAppId) : null;
      if (
        shouldRecordTouchedSurfaceApp({
          surfaceAppId,
          elicitations,
          rawIsError: Boolean(raw?.isError),
          content,
          alreadyTouched: Boolean(existingTouched),
        })
      ) {
        const acceptedMatch = [...elicitations]
          .reverse()
          .find(
            (e) =>
              e.decision === "accept" &&
              ((e.appId && e.appId.trim().toLowerCase() === surfaceAppId.toLowerCase()) ||
                (e.appName && e.appName.trim().toLowerCase() === surfaceAppId.toLowerCase())),
          );
        this.touchedApps.set(surfaceAppId, {
          appId: surfaceAppId,
          appName:
            existingTouched?.appName ||
            acceptedMatch?.appName ||
            toolSurface?.app?.displayName ||
            surfaceAppId,
          lastTouchedAt: new Date().toISOString(),
        });
      }

      return {
        isError: Boolean(raw?.isError) || blocked.length > 0,
        content,
        meta: {
          elapsedMs,
          nodeReplExecutionDurationMs: raw?._meta?.["codex/nodeReplExecutionDurationMs"] ?? null,
          toolSurface,
          docsOmitted,
          retriedAfterInactivityReset,
          savedImages,
          elicitations,
        },
      };
    });
  }

  async endTurn(reason = "Stop") {
    return this.enqueue(async () => {
      if (!this.isAlive() || !this.turnActive) {
        this.turnActive = false;
        return { ended: false, reason: "no_active_turn", threadId: this.threadId };
      }
      const threadId = this.threadId;
      const turnId = `turn-${this.turnSeq || 1}`;
      let cuaReplEnded = false;
      let error = null;
      try {
        await this._request(
          "mcpServer/tool/call",
          {
            threadId,
            server: "cua_repl",
            tool: "turn_ended",
            arguments: {
              hook_event_name: String(reason || "Stop"),
              session_id: threadId,
              turn_id: turnId,
            },
          },
          5000,
        );
        cuaReplEnded = true;
      } catch (err) {
        error = err?.message || String(err);
      }
      const skyNotify = await runSkyTurnEndedNotify({ threadId, turnId, waitMs: 1200 });
      const touchedApps = [...this.touchedApps.values()];
      this.turnActive = false;
      this.lastTurnEndedAt = new Date().toISOString();
      return {
        ended: cuaReplEnded || Boolean(skyNotify?.ok),
        threadId,
        turnId,
        hookEvent: reason,
        cuaReplEnded,
        skyNotify,
        touchedApps,
        ...(error ? { error } : {}),
      };
    });
  }

  async resetJs() {
    return this.enqueue(async () => {
      await this.ensureStarted();
      const raw = await this._request(
        "mcpServer/tool/call",
        {
          threadId: this.threadId,
          server: "cua_repl",
          tool: "js_reset",
          arguments: {},
        },
        15000,
      );
      return {
        isError: Boolean(raw?.isError),
        content: raw?.content ?? [{ type: "text", text: "cua_repl reset." }],
      };
    });
  }

  status() {
    return {
      version: VERSION,
      daemonPid: process.pid,
      codexBin: this.codexBin,
      codexPid: this.proc?.pid ?? null,
      alive: this.isAlive(),
      threadId: this.threadId,
      cuaReplStatus: this.cuaReplStatus,
      turnActive: this.turnActive,
      turnSeq: this.turnSeq,
      lastTurnEndedAt: this.lastTurnEndedAt,
      turnIdleSec: DEFAULT_TURN_IDLE_SEC,
      daemonIdleSec: DEFAULT_IDLE_TIMEOUT_SEC,
      startedAt: this.startedAt,
      callCount: this.callCount,
      allowlistPath: ALLOWLIST_PATH,
      policy: loadAllowlist(),
      touchedApps: [...this.touchedApps.values()],
      recentElicitations: this.recentElicitations.slice(-10),
    };
  }

  stopChild() {
    if (this.rl) {
      try {
        this.rl.close();
      } catch {}
      this.rl = null;
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.kill("SIGTERM");
      } catch {}
    }
    this.threadId = null;
    this.cuaReplStatus = "stopped";
  }
}

// ---------- Local Unix Socket Daemon ----------

function runDaemon() {
  ensureDir(CACHE_DIR);
  ensureAllowlistFile();
  try {
    fs.rmSync(SOCKET_PATH, { force: true });
  } catch {}

  const session = new CodexAppServerSession();
  let idleTimer = null;
  let turnIdleTimer = null;
  let shuttingDown = false;

  function clearTurnIdle() {
    if (turnIdleTimer) {
      clearTimeout(turnIdleTimer);
      turnIdleTimer = null;
    }
  }

  function scheduleTurnIdle() {
    clearTurnIdle();
    if (DEFAULT_TURN_IDLE_SEC > 0 && session.turnActive) {
      turnIdleTimer = setTimeout(() => {
        turnIdleTimer = null;
        session.endTurn("Stop").catch(() => {});
      }, DEFAULT_TURN_IDLE_SEC * 1000);
      turnIdleTimer.unref();
    }
  }

  function bumpIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    if (DEFAULT_IDLE_TIMEOUT_SEC > 0) {
      idleTimer = setTimeout(() => {
        shutdown(0);
      }, DEFAULT_IDLE_TIMEOUT_SEC * 1000);
      idleTimer.unref();
    }
  }
  bumpIdle();

  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        bumpIdle();
        handleClientLine(socket, line);
      }
    });
  });

  async function handleClientLine(socket, line) {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      socket.write(JSON.stringify({ id: null, error: "Invalid JSON" }) + "\n");
      return;
    }
    const id = req.id ?? null;
    try {
      let result;
      if (req.op === "ping") {
        result = { ok: true, pid: process.pid, version: VERSION };
      } else if (req.op === "status") {
        if (req.ensure) await session.ensureStarted();
        result = session.status();
      } else if (req.op === "js") {
        clearTurnIdle();
        try {
          result = await session.callJs(req.params || {});
        } finally {
          bumpIdle();
          scheduleTurnIdle();
        }
      } else if (req.op === "end") {
        clearTurnIdle();
        result = await session.endTurn(req.reason || "Stop");
      } else if (req.op === "reset") {
        clearTurnIdle();
        await session.endTurn("Stop");
        result = await session.resetJs();
      } else if (req.op === "stop") {
        clearTurnIdle();
        const endRes = await Promise.race([
          session.endTurn("Stop"),
          new Promise((r) => setTimeout(() => r({ ended: false, timeout: true }), 2500)),
        ]);
        socket.write(JSON.stringify({ id, result: { stopping: true, turnEnded: endRes } }) + "\n", () => {
          shutdown(0);
        });
        return;
      } else {
        throw new Error(`Unknown op: ${req.op}`);
      }
      if (!socket.destroyed) {
        socket.write(JSON.stringify({ id, result }) + "\n");
      }
    } catch (err) {
      if (!socket.destroyed) {
        socket.write(JSON.stringify({ id, error: err?.message || String(err) }) + "\n");
      }
    }
  }

  async function shutdown(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) clearTimeout(idleTimer);
    clearTurnIdle();
    try {
      await Promise.race([
        session.endTurn("Stop"),
        new Promise((r) => setTimeout(r, 1500)),
      ]);
    } catch {}
    session.stopChild();
    try {
      server.close();
    } catch {}
    try {
      fs.rmSync(SOCKET_PATH, { force: true });
    } catch {}
    try {
      fs.rmSync(PID_PATH, { force: true });
    } catch {}
    process.exit(code);
  }

  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGINT", () => void shutdown(0));

  server.listen(SOCKET_PATH, () => {
    try {
      fs.chmodSync(SOCKET_PATH, 0o600);
    } catch {}
    fs.writeFileSync(PID_PATH, String(process.pid), "utf8");
  });
}

// ---------- Daemon Client Helper ----------

function sendToDaemonRaw(payload, timeoutMs = 95000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(SOCKET_PATH);
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`codex-cu-bridge daemon timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    socket.on("connect", () => {
      socket.write(JSON.stringify({ id: 1, ...payload }) + "\n");
    });
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      const line = buf.slice(0, idx).trim();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.end();
      try {
        const msg = JSON.parse(line);
        if (msg.error) reject(new Error(msg.error));
        else resolve(msg.result);
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function ensureDaemonAndCall(payload, timeoutMs = 95000) {
  try {
    return await sendToDaemonRaw(payload, timeoutMs);
  } catch (err) {
    if (err.code !== "ENOENT" && err.code !== "ECONNREFUSED") {
      throw err;
    }
  }

  ensureDir(CACHE_DIR);
  const child = spawn(process.execPath, [SELF_PATH, "daemon"], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();

  const deadline = Date.now() + 8000;
  let lastErr;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 80));
    try {
      await sendToDaemonRaw({ op: "ping" }, 1500);
      return await sendToDaemonRaw(payload, timeoutMs);
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to start codex-cu-bridge daemon: ${lastErr?.message || "timeout"}`);
}

// ---------- macOS Menu Bar UI Release Helper (via cua-driver) ----------

const APP_RELEASE_ALIASES = {
  "com.apple.finder": ["finder", "访达"],
  "com.apple.safari": ["safari", "safari浏览器"],
  "com.apple.calculator": ["calculator", "计算器"],
  "com.apple.textedit": ["textedit", "文本编辑"],
  "com.apple.preview": ["preview", "预览"],
  "com.apple.notes": ["notes", "备忘录"],
  "com.apple.terminal": ["terminal", "终端"],
  "com.apple.systempreferences": ["system settings", "系统设置"],
  "com.google.chrome": ["chrome", "google chrome"],
  "com.t3tools.t3code": ["t3 code", "t3 code (nightly)"],
  "com.t3tools.*": ["t3 code", "t3 code (nightly)"],
};

function resolveCuaDriverBin() {
  const candidates = [
    process.env.CUA_DRIVER_BIN,
    path.join(HOME, ".local", "bin", "cua-driver"),
    "/opt/homebrew/bin/cua-driver",
    "/usr/local/bin/cua-driver",
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {}
  }
  return "cua-driver";
}

function ensureMenuInspectorBin() {
  ensureDir(CACHE_DIR);
  const srcExists = fs.existsSync(INSPECTOR_SRC_PATH);
  let binFresh = false;
  try {
    fs.accessSync(INSPECTOR_BIN_PATH, fs.constants.X_OK);
    if (!srcExists) {
      binFresh = true;
    } else {
      binFresh = fs.statSync(INSPECTOR_BIN_PATH).mtimeMs >= fs.statSync(INSPECTOR_SRC_PATH).mtimeMs;
    }
  } catch {}
  if (binFresh) return INSPECTOR_BIN_PATH;
  if (srcExists) {
    execFileSync("swiftc", ["-O", INSPECTOR_SRC_PATH, "-o", INSPECTOR_BIN_PATH], {
      timeout: 30000,
      stdio: "ignore",
    });
    return INSPECTOR_BIN_PATH;
  }
  throw new Error(`Missing sky-menu-inspector binary and source at ${INSPECTOR_SRC_PATH}`);
}

function runMenuInspector(args) {
  const bin = ensureMenuInspectorBin();
  const out = execFileSync(bin, args, { encoding: "utf8", timeout: 15000 });
  return JSON.parse(out.trim());
}

function cuaDriverCall(tool, argsObj) {
  const bin = resolveCuaDriverBin();
  const argv = ["call", tool];
  if (argsObj !== undefined) argv.push(JSON.stringify(argsObj));
  try {
    const out = execFileSync(bin, argv, { encoding: "utf8", timeout: 20000 });
    return JSON.parse(out.trim());
  } catch (err) {
    const detail = (err?.stdout || err?.stderr || err?.message || String(err)).toString().trim();
    throw new Error(`cua-driver ${tool} failed: ${detail}`);
  }
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getSoftwareCursorOnScreenCount() {
  try {
    const res = cuaDriverCall("list_windows", { app: "ChatGPT Computer Use" });
    return (res.windows || []).filter((w) => w.title === "Software Cursor" && w.is_on_screen).length;
  } catch {
    return null;
  }
}

function expandTargetTokens(target) {
  const raw = String(target || "").trim();
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const tokens = new Set([lower]);
  if (APP_RELEASE_ALIASES[lower]) {
    for (const a of APP_RELEASE_ALIASES[lower]) tokens.add(a.toLowerCase());
  }
  for (const [k, aliases] of Object.entries(APP_RELEASE_ALIASES)) {
    if (matchPattern(k, lower) || aliases.some((a) => a.toLowerCase() === lower)) {
      for (const a of aliases) tokens.add(a.toLowerCase());
    }
  }
  if (lower.includes(".")) {
    const parts = lower.split(".").filter((p) => p && p !== "*");
    const last = parts[parts.length - 1];
    if (last && last.length >= 2) tokens.add(last);
  }
  return [...tokens];
}

function matchesReleaseTarget(menuAppLabel, targetList) {
  if (!targetList || targetList.length === 0) return true;
  const label = String(menuAppLabel || "").trim().toLowerCase();
  if (!label) return false;
  for (const target of targetList) {
    for (const token of expandTargetTokens(target)) {
      if (label === token || label.includes(token) || token.includes(label)) {
        return true;
      }
    }
  }
  return false;
}

function parseStopUsingLabel(text) {
  const s = String(text || "").trim();
  const en = /Stop\s+Using\s*(.+)$/iu.exec(s);
  if (en && en[1]) return en[1].trim();
  const zh = /停止使用\s*(.+)$/u.exec(s);
  if (zh && zh[1]) return zh[1].trim();
  return null;
}

async function releaseComputerUse({ apps = [], all = false, touchedOnly = false, dryRun = false, forceUi = false, debug = false } = {}) {
  if (process.platform !== "darwin") {
    return { ok: false, reason: "macos_only" };
  }

  let endRes = null;
  let touched = [];
  try {
    const st = await sendToDaemonRaw({ op: "status", ensure: false }, 3000);
    if (Array.isArray(st?.touchedApps)) touched = st.touchedApps;
  } catch {}

  if (!dryRun) {
    try {
      endRes = await sendToDaemonRaw({ op: "end", reason: "Stop" }, 8000);
      if (Array.isArray(endRes?.touchedApps) && endRes.touchedApps.length > 0) {
        touched = endRes.touchedApps;
      }
      if (endRes?.threadId && !endRes?.skyNotify?.ok) {
        endRes.callerSkyNotify = await runSkyTurnEndedNotify({
          threadId: endRes.threadId,
          turnId: endRes.turnId,
          waitMs: 1200,
        });
      }
    } catch {
      endRes = { ended: false, reason: "daemon_not_running" };
    }

    if (!forceUi && (endRes?.skyNotify?.ok || endRes?.callerSkyNotify?.ok)) {
      await sleepMs(300);
      const swCount = getSoftwareCursorOnScreenCount();
      if (swCount === 0) {
        return {
          ok: true,
          method: "sky_notify",
          released: touched.map((t) => t.appName || t.appId),
          remaining: [],
          softwareCursorOnScreen: 0,
          endResult: endRes,
        };
      }
    }
  }

  let targets = [];
  if (Array.isArray(apps) && apps.length > 0) {
    targets = apps.map(String);
  } else if (!all && touched.length > 0) {
    targets = touched.flatMap((t) => [t.appId, t.appName].filter(Boolean));
  } else if (touchedOnly && touched.length === 0) {
    return {
      ok: true,
      method: "noop",
      reason: "no_touched_apps",
      released: [],
      remaining: [],
      softwareCursorOnScreen: getSoftwareCursorOnScreenCount(),
    };
  }

  let icon = runMenuInspector(["icon"]);
  if (!icon?.found) {
    throw new Error("Could not locate OpenAI (com.openai.codex) menu bar icon.");
  }

  ensureDir(CACHE_DIR);
  const tmpPng = path.join(CACHE_DIR, `release-shot-${process.pid}.png`);
  const session = `codex_cu_release_${process.pid}`;
  const released = [];
  let remaining = [];
  let alreadyClean = false;

  cuaDriverCall("start_session", { session });
  try {
    const resolvePrimaryIconCoords = async () => {
      let curIcon = runMenuInspector(["icon"]);
      const st0 = cuaDriverCall("get_desktop_state", { session, max_image_dimension: 0, screenshot_out_file: tmpPng });
      const scaleX = st0.screenshot_width / st0.screen_width;
      const scaleY = st0.screenshot_height / st0.screen_height;
      if (!curIcon?.primaryVisible) {
        // Reveal auto-hidden menu bar on full-screen primary Space by touching top edge
        const revealX = Math.max(20, Math.min(st0.screenshot_width - 20, Math.round((curIcon?.centerX ?? 700) * scaleX)));
        cuaDriverCall("move_cursor", {
          session,
          delivery_mode: "foreground",
          target: { kind: "desktop", display_id: "primary" },
          x: revealX,
          y: 0,
        });
        await sleepMs(600);
        curIcon = runMenuInspector(["icon"]);
      }
      if (!curIcon?.found) {
        throw new Error("OpenAI (com.openai.codex) menu bar icon is not visible.");
      }
      const st = cuaDriverCall("get_desktop_state", { session, max_image_dimension: 0, screenshot_out_file: tmpPng });
      const sx = st.screenshot_width / st.screen_width;
      const sy = st.screenshot_height / st.screen_height;
      return {
        st,
        scaleX: sx,
        scaleY: sy,
        iconX: Math.max(1, Math.min(st.screenshot_width - 1, Math.round(curIcon.centerX * sx))),
        iconY: Math.max(1, Math.min(st.screenshot_height - 1, Math.round(curIcon.centerY * sy))),
      };
    };

    const snap = () => {
      const st = cuaDriverCall("get_desktop_state", { session, max_image_dimension: 0, screenshot_out_file: tmpPng });
      const scaleX = st.screenshot_width / st.screen_width;
      const scaleY = st.screenshot_height / st.screen_height;
      return {
        st,
        scaleX,
        scaleY,
        iconX: Math.max(1, Math.min(st.screenshot_width - 1, Math.round(icon.centerX * scaleX))),
        iconY: Math.max(1, Math.min(st.screenshot_height - 1, Math.round(icon.centerY * scaleY))),
      };
    };

    const closeMenuIfOpen = async (iconX, iconY) => {
      try {
        const { st } = snap();
        cuaDriverCall("click", {
          session,
          capture_id: st.capture_id,
          target: { kind: "desktop", display_id: "primary" },
          x: iconX,
          y: iconY,
        });
        await sleepMs(200);
      } catch {}
    };

    const readMenuOcr = (stMenu, iconX, scaleX, scaleY) => {
      const menuCropX = Math.max(0, Math.round(iconX - 80 * scaleX));
      const menuCropY = Math.round(24 * scaleY);
      const menuCropW = Math.min(Math.round(520 * scaleX), stMenu.screenshot_width - menuCropX);
      const menuCropH = Math.min(Math.round(140 * scaleY), stMenu.screenshot_height - menuCropY);
      return runMenuInspector([
        "ocr",
        tmpPng,
        String(menuCropX),
        String(menuCropY),
        String(menuCropW),
        String(menuCropH),
      ]);
    };

    const readSubmenuItems = (stSub, iconX, scaleX, scaleY) => {
      const subCropX = Math.max(0, Math.round(iconX - 60 * scaleX));
      const subCropY = Math.round(24 * scaleY);
      const subCropW = Math.min(Math.round(1200 * scaleX), stSub.screenshot_width - subCropX);
      const subCropH = Math.min(Math.round(450 * scaleY), stSub.screenshot_height - subCropY);
      const subOcr = runMenuInspector([
        "ocr",
        tmpPng,
        String(subCropX),
        String(subCropY),
        String(subCropW),
        String(subCropH),
      ]);
      const items = [];
      for (const it of subOcr.items || []) {
        const appLabel = parseStopUsingLabel(it.text);
        if (appLabel) {
          items.push({ appLabel, text: it.text, cx: Math.round(it.cx), cy: Math.round(it.cy) });
        }
      }
      return { subOcr, items };
    };

    for (let iter = 0; iter < 8; iter++) {
      const { st: st0, scaleX, scaleY, iconX, iconY } = await resolvePrimaryIconCoords();
      cuaDriverCall("click", {
        session,
        capture_id: st0.capture_id,
        target: { kind: "desktop", display_id: "primary" },
        x: iconX,
        y: iconY,
      });
      await sleepMs(450);

      let { st: stMenu } = snap();
      let menuOcr = readMenuOcr(stMenu, iconX, scaleX, scaleY);
      let cuRow = (menuOcr.items || []).find((it) => /Computer\s*Use/iu.test(String(it.text || "")));
      const menuLooksOpen = (ocrRes) =>
        (ocrRes.items || []).some((it) =>
          /\b(?:Pinned|Unread|Recents|Settings|Quit|New)\b/iu.test(String(it.text || "")),
        );

      // If the popover happened to be open already, the first click closed it — retry once.
      if (!cuRow && !menuLooksOpen(menuOcr)) {
        await sleepMs(200);
        cuaDriverCall("click", {
          session,
          capture_id: stMenu.capture_id,
          target: { kind: "desktop", display_id: "primary" },
          x: iconX,
          y: iconY,
        });
        await sleepMs(450);
        ({ st: stMenu } = snap());
        menuOcr = readMenuOcr(stMenu, iconX, scaleX, scaleY);
        cuRow = (menuOcr.items || []).find((it) => /Computer\s*Use/iu.test(String(it.text || "")));
      }

      if (!cuRow) {
        if (iter === 0) alreadyClean = true;
        remaining = [];
        if (menuLooksOpen(menuOcr)) {
          await closeMenuIfOpen(iconX, iconY);
        }
        break;
      }

      // Hover over "Computer Use" row to expand submenu
      cuaDriverCall("move_cursor", {
        session,
        delivery_mode: "foreground",
        target: { kind: "desktop", display_id: "primary" },
        x: Math.round(cuRow.cx),
        y: Math.round(cuRow.cy),
      });
      await sleepMs(650);

      let { st: stSub } = snap();
      let { subOcr, items: stopItems } = readSubmenuItems(stSub, iconX, scaleX, scaleY);
      if (stopItems.length === 0) {
        await sleepMs(450);
        ({ st: stSub } = snap());
        ({ subOcr, items: stopItems } = readSubmenuItems(stSub, iconX, scaleX, scaleY));
      }
      if (debug) {
        console.error("[release debug] cuRow:", JSON.stringify(cuRow));
        console.error("[release debug] subOcr top items:", JSON.stringify((subOcr.items || []).filter((i) => i.y < 320)));
      }

      if (dryRun) {
        remaining = stopItems.map((s) => s.appLabel);
        await closeMenuIfOpen(iconX, iconY);
        return {
          ok: true,
          dryRun: true,
          method: "ui_inspect",
          targets: targets.length > 0 ? targets : ["*"],
          activeApps: remaining,
          matchingApps: stopItems.filter((s) => matchesReleaseTarget(s.appLabel, targets)).map((s) => s.appLabel),
          softwareCursorOnScreen: getSoftwareCursorOnScreenCount(),
        };
      }

      const match = stopItems.find((s) => matchesReleaseTarget(s.appLabel, targets));
      if (!match) {
        remaining = stopItems.map((s) => s.appLabel);
        await closeMenuIfOpen(iconX, iconY);
        break;
      }

      cuaDriverCall("click", {
        session,
        capture_id: stSub.capture_id,
        target: { kind: "desktop", display_id: "primary" },
        x: match.cx,
        y: match.cy,
      });
      released.push(match.appLabel);
      await sleepMs(600);
    }
  } finally {
    try {
      cuaDriverCall("end_session", { session });
    } catch {}
    try {
      fs.rmSync(tmpPng, { force: true });
    } catch {}
  }

  return {
    ok: true,
    method: alreadyClean ? "already_clean" : "cua_driver_ui",
    alreadyClean,
    targets: targets.length > 0 ? targets : ["*"],
    released,
    remaining,
    softwareCursorOnScreen: getSoftwareCursorOnScreenCount(),
    ...(endRes ? { endResult: endRes } : {}),
  };
}

// ---------- Stdio MCP Server ----------

const MCP_INSTRUCTIONS = `codex-cu: Bridge to macOS Codex Sky Computer Use (cua_repl) via codex app-server (zero Codex LLM tokens).

Workflow (minimize round trips — batch multiple actions into ONE \`js\` call!):
1. Discover running apps: \`const apps = await cua.listApps({emit:false}); nodeRepl.write(JSON.stringify(apps.filter(a=>a.isRunning).map(a=>({name:a.displayName,id:a.id}))));\`
2. Bind an app (persists across calls): \`var app = await cua.getApp("Finder");\` (accepts display name or bundle ID; automatically emits initial AX tree).
3. Batch actions + observation in ONE \`js\` call:
   - \`await app.click(idxOrXY)\`, \`await app.setValue(idx, val)\`, \`await app.typeText(txt)\`, \`await app.paste(txt)\`, \`await app.pressKey("Return"|"super+c")\`, \`await app.scroll(idxOrXY, "down", 1)\`, \`await app.performSecondaryAction(idx, action)\`
   - End with \`await app.getAXState()\` (diffed AX tree) or \`await app.getScreenshot()\` (only when visuals are needed; pass \`save_images_only: true\` if you only need a file path).
4. Use \`var\` (not \`let\`/\`const\`) for bindings you want to reuse across calls, or \`globalThis.app = ...\`.
5. Apps not in ~/.config/codex-cu-bridge/allowlist.json are cancelled with [APPROVAL_REQUIRED]; ask the user before adding them via CLI \`codex-cu-bridge allow add "<bundleId>"\`.
6. When finished with desktop actions, call \`end_turn\` (or CLI \`codex-cu-bridge end\`) to immediately dismiss the active Computer Use overlay/status in Codex.`;

const MCP_TOOLS = [
  {
    name: "js",
    description:
      "Execute JavaScript in the persistent Codex Sky Computer Use runtime (cua_repl). Batch discovery, multiple UI actions, loops, and final getAXState() into ONE call. State persists across calls (use `var` or `globalThis`).",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "JavaScript snippet using `cua`, bound `app` objects, `nodeRepl.write(...)`, and `await nodeRepl.emitImage(...)`.",
        },
        title: {
          type: "string",
          description: "Short present-progressive description of the action (e.g. 'Inspecting Finder window').",
        },
        include_docs: {
          type: "boolean",
          description: "Include the full 19KB cua_repl first-use API documentation (default false to keep responses compact).",
        },
        save_images_only: {
          type: "boolean",
          description: "Save emitted screenshots to disk and return file paths instead of inline base64 images (default false).",
        },
        timeout_ms: {
          type: "integer",
          description: "Execution timeout in ms (default 90000).",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "end_turn",
    description:
      "Notify Codex Computer Use (cua_repl.turn_ended + SkyComputerUseClient turn-ended) that this task/turn finished (preserves JS bindings).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "release",
    description:
      "Dismiss Codex Computer Use's macOS menu bar pink dot and Software Cursor overlay. Tries SkyComputerUseClient turn-ended first; if still active (e.g. inside Antigravity.app), clicks Stop Using in the OpenAI menu bar via cua-driver.",
    inputSchema: {
      type: "object",
      properties: {
        apps: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of app display names or bundle IDs to stop (defaults to apps touched by this session, or all if none recorded).",
        },
        all: {
          type: "boolean",
          description: "Release all active Stop Using entries in the OpenAI menu bar (default false).",
        },
        dry_run: {
          type: "boolean",
          description: "Only inspect active Stop Using items without clicking (default false).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "js_reset",
    description: "Reset persistent JavaScript bindings in cua_repl without closing native apps.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "allowlist",
    description:
      "Inspect the current App allowlist policy (~/.config/codex-cu-bridge/allowlist.json). Read-only from MCP; use CLI `codex-cu-bridge allow add <app>` after user confirmation.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "status",
    description: "Return bridge daemon status, codex app-server / cua_repl readiness, and recent App approval decisions.",
    inputSchema: {
      type: "object",
      properties: {
        ensure_started: {
          type: "boolean",
          description: "Start the underlying codex app-server if not running yet (default false).",
        },
      },
      additionalProperties: false,
    },
  },
];

function runMcpServer() {
  ensureAllowlistFile();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  function reply(msg) {
    process.stdout.write(JSON.stringify(msg) + "\n");
  }

  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params } = req;
    if (id === undefined) {
      // Notification (e.g. notifications/initialized)
      return;
    }
    try {
      if (method === "initialize") {
        const protocolVersion =
          typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
        reply({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "codex-cu-bridge", version: VERSION },
            instructions: MCP_INSTRUCTIONS,
          },
        });
      } else if (method === "ping") {
        reply({ jsonrpc: "2.0", id, result: {} });
      } else if (method === "tools/list") {
        reply({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
      } else if (method === "tools/call") {
        const name = params?.name;
        const args = params?.arguments || {};
        if (name === "js") {
          if (typeof args.code !== "string" || !args.code.trim()) {
            throw new Error("Missing required string parameter `code`.");
          }
          const res = await ensureDaemonAndCall(
            {
              op: "js",
              params: {
                code: args.code,
                title: args.title,
                includeDocs: Boolean(args.include_docs),
                saveImagesOnly: Boolean(args.save_images_only),
                timeoutMs: Number(args.timeout_ms || 90000),
              },
            },
            Number(args.timeout_ms || 90000) + 10000,
          );
          reply({
            jsonrpc: "2.0",
            id,
            result: {
              content: res.content,
              isError: res.isError,
            },
          });
        } else if (name === "end_turn") {
          let res;
          try {
            res = await sendToDaemonRaw({ op: "end", reason: "Stop" }, 8000);
            if (res?.threadId && !res?.skyNotify?.ok) {
              res.callerSkyNotify = await runSkyTurnEndedNotify({
                threadId: res.threadId,
                turnId: res.turnId,
                waitMs: 1200,
              });
            }
          } catch {
            res = { ended: false, reason: "daemon_not_running" };
          }
          reply({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(res) }],
            },
          });
        } else if (name === "release") {
          const res = await releaseComputerUse({
            apps: Array.isArray(args.apps) ? args.apps : [],
            all: Boolean(args.all),
            dryRun: Boolean(args.dry_run),
          });
          reply({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
            },
          });
        } else if (name === "js_reset") {
          const res = await ensureDaemonAndCall({ op: "reset" }, 20000);
          reply({
            jsonrpc: "2.0",
            id,
            result: { content: res.content, isError: res.isError },
          });
        } else if (name === "allowlist") {
          const policy = loadAllowlist();
          reply({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ path: ALLOWLIST_PATH, ...policy }, null, 2),
                },
              ],
            },
          });
        } else if (name === "status") {
          const st = await ensureDaemonAndCall(
            { op: "status", ensure: Boolean(args.ensure_started) },
            25000,
          );
          reply({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(st, null, 2) }],
            },
          });
        } else {
          reply({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Unknown tool: ${name}` },
          });
        }
      } else {
        reply({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    } catch (err) {
      reply({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `codex-cu-bridge error: ${err?.message || String(err)}` }],
        },
      });
    }
  });
  rl.on("close", () => {
    sendToDaemonRaw({ op: "end", reason: "Stop" }, 2000).catch(() => {});
  });
}

// ---------- CLI ----------

function printUsage() {
  console.log(`codex-cu-bridge v${VERSION} — Codex Sky Computer Use (cua_repl) bridge via codex app-server

Usage:
  codex-cu-bridge mcp                       Run stdio MCP server (for Antigravity / Claude / T3 Code)
  codex-cu-bridge js <code>                 Execute JS in persistent cua_repl (pass '-' to read stdin)
    --file <path>                           Read JS code from file
    --title <text>                          Short description for this run
    --include-docs                          Include full 19KB cua_repl docs on first call
    --json                                  Emit raw JSON result including timing metadata
  codex-cu-bridge end                       Notify cua_repl + SkyComputerUseClient turn-ended
  codex-cu-bridge release [app...]          Dismiss macOS CU pink dot & Software Cursor (uses cua-driver UI fallback when needed)
    --all                                   Release all active Stop Using entries (default: apps touched by this session)
    --touched-only                          Only release apps touched by this session; do nothing if none recorded
    --dry-run                               List active Stop Using items without clicking
    --force-ui                              Skip Sky notify short-circuit and verify/release via OpenAI menu bar
  codex-cu-bridge reset                     Reset persistent JS bindings in cua_repl
  codex-cu-bridge status [--start]          Show daemon, codex app-server, and allowlist status
  codex-cu-bridge docs                      Print cached cua_repl API documentation
  codex-cu-bridge allow list                Show current App allowlist policy
  codex-cu-bridge allow add <app>           Allow an App (bundle ID, display name, or glob like com.t3tools.*)
  codex-cu-bridge allow remove <app>        Remove an App from allowedApps
  codex-cu-bridge allow deny <app>          Add an App to deniedApps (always blocked)
  codex-cu-bridge allow undeny <app>        Remove an App from deniedApps
  codex-cu-bridge allow mode <mode>         Set mode: allowlist | ask | allow-all
  codex-cu-bridge stop                      End CU turn and stop background bridge daemon`);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function runCli(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printUsage();
    return;
  }

  if (cmd === "daemon") {
    runDaemon();
    return;
  }
  if (cmd === "mcp") {
    runMcpServer();
    return;
  }

  if (cmd === "allow") {
    const [sub, value] = rest;
    const policy = loadAllowlist();
    if (!sub || sub === "list") {
      console.log(JSON.stringify({ path: ALLOWLIST_PATH, ...policy }, null, 2));
      return;
    }
    if (sub === "add" && value) {
      if (!policy.allowedApps.includes(value)) policy.allowedApps.push(value);
      policy.deniedApps = policy.deniedApps.filter((x) => x.toLowerCase() !== value.toLowerCase());
      saveAllowlist(policy);
      console.log(`Added "${value}" to allowedApps (${ALLOWLIST_PATH})`);
      return;
    }
    if (sub === "remove" && value) {
      policy.allowedApps = policy.allowedApps.filter((x) => x.toLowerCase() !== value.toLowerCase());
      saveAllowlist(policy);
      console.log(`Removed "${value}" from allowedApps (${ALLOWLIST_PATH})`);
      return;
    }
    if (sub === "deny" && value) {
      if (!policy.deniedApps.includes(value)) policy.deniedApps.push(value);
      policy.allowedApps = policy.allowedApps.filter((x) => x.toLowerCase() !== value.toLowerCase());
      saveAllowlist(policy);
      console.log(`Added "${value}" to deniedApps (${ALLOWLIST_PATH})`);
      return;
    }
    if (sub === "undeny" && value) {
      policy.deniedApps = policy.deniedApps.filter((x) => x.toLowerCase() !== value.toLowerCase());
      saveAllowlist(policy);
      console.log(`Removed "${value}" from deniedApps (${ALLOWLIST_PATH})`);
      return;
    }
    if (sub === "mode" && ["allowlist", "ask", "allow-all"].includes(value)) {
      policy.mode = value;
      saveAllowlist(policy);
      console.log(`Set allowlist mode to "${value}" (${ALLOWLIST_PATH})`);
      return;
    }
    console.error("Invalid allow subcommand. Run `codex-cu-bridge --help`.");
    process.exit(1);
  }

  if (cmd === "end") {
    try {
      const res = await sendToDaemonRaw({ op: "end", reason: "Stop" }, 8000);
      if (res?.threadId && !res?.skyNotify?.ok) {
        res.callerSkyNotify = await runSkyTurnEndedNotify({
          threadId: res.threadId,
          turnId: res.turnId,
          waitMs: 1200,
        });
      }
      console.log(JSON.stringify(res));
    } catch {
      console.log(JSON.stringify({ ended: false, reason: "daemon_not_running" }));
    }
    return;
  }

  if (cmd === "release") {
    const apps = [];
    let all = false;
    let touchedOnly = false;
    let dryRun = false;
    let forceUi = false;
    let debug = false;
    for (const arg of rest) {
      if (arg === "--all") all = true;
      else if (arg === "--touched-only") touchedOnly = true;
      else if (arg === "--dry-run") dryRun = true;
      else if (arg === "--force-ui") forceUi = true;
      else if (arg === "--debug") debug = true;
      else if (!arg.startsWith("-")) apps.push(arg);
    }
    const res = await releaseComputerUse({ apps, all, touchedOnly, dryRun, forceUi, debug });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "stop") {
    try {
      const res = await sendToDaemonRaw({ op: "stop" }, 6000);
      const te = res?.turnEnded;
      if (te?.threadId && !te?.skyNotify?.ok) {
        await runSkyTurnEndedNotify({
          threadId: te.threadId,
          turnId: te.turnId,
          waitMs: 1200,
        });
      }
      console.log("Stopped codex-cu-bridge daemon.");
    } catch {
      console.log("codex-cu-bridge daemon is not running.");
    }
    return;
  }

  if (cmd === "status") {
    const start = rest.includes("--start");
    try {
      const st = start
        ? await ensureDaemonAndCall({ op: "status", ensure: true }, 25000)
        : await sendToDaemonRaw({ op: "status", ensure: false }, 5000);
      console.log(JSON.stringify(st, null, 2));
    } catch {
      console.log(
        JSON.stringify(
          {
            running: false,
            allowlistPath: ALLOWLIST_PATH,
            policy: loadAllowlist(),
          },
          null,
          2,
        ),
      );
    }
    return;
  }

  if (cmd === "docs") {
    if (!fs.existsSync(DOCS_CACHE_PATH)) {
      await ensureDaemonAndCall({
        op: "js",
        params: { code: "await cua.listApps({emit:false});", title: "Cache docs", includeDocs: true },
      });
    }
    if (fs.existsSync(DOCS_CACHE_PATH)) {
      process.stdout.write(fs.readFileSync(DOCS_CACHE_PATH, "utf8") + "\n");
    } else {
      console.error("Docs cache not available.");
      process.exit(1);
    }
    return;
  }

  if (cmd === "reset") {
    const res = await ensureDaemonAndCall({ op: "reset" }, 20000);
    for (const item of res.content || []) {
      if (item.type === "text") console.log(item.text);
    }
    if (res.isError) process.exit(1);
    return;
  }

  if (cmd === "js") {
    let code = null;
    let title = undefined;
    let includeDocs = false;
    let asJson = false;
    let timeoutMs = 90000;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--file" && rest[i + 1]) {
        code = fs.readFileSync(rest[++i], "utf8");
      } else if (a === "--title" && rest[i + 1]) {
        title = rest[++i];
      } else if (a === "--include-docs") {
        includeDocs = true;
      } else if (a === "--json") {
        asJson = true;
      } else if (a === "--timeout-ms" && rest[i + 1]) {
        timeoutMs = Number(rest[++i]);
      } else if (a === "-") {
        code = await readStdin();
      } else if (code === null) {
        code = a;
      }
    }
    if (!code) {
      if (!process.stdin.isTTY) {
        code = await readStdin();
      } else {
        console.error("Missing JS code. Example: codex-cu-bridge js 'await cua.listApps()'");
        process.exit(1);
      }
    }
    const res = await ensureDaemonAndCall(
      {
        op: "js",
        params: { code, title, includeDocs, saveImagesOnly: true, timeoutMs },
      },
      timeoutMs + 10000,
    );
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      for (const item of res.content || []) {
        if (item.type === "text") console.log(item.text);
      }
    }
    if (res.isError) process.exit(1);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  process.exit(1);
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === SELF_PATH;
  } catch {
    return path.resolve(process.argv[1]) === SELF_PATH;
  }
}

if (isDirectExecution()) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
