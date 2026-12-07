#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const VERSION = "0.5.1";
const HOME = os.homedir();
const AMBIENT_CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, ".codex");
const DEFAULT_SKY_CLIENT_BIN = path.join(
  AMBIENT_CODEX_HOME,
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
const ISOLATED_CODEX_HOME = path.join(CACHE_DIR, "codex-home");
const ISOLATED_WORK_DIR = path.join(CACHE_DIR, "work");
const ISOLATED_TMP_DIR = path.join(CACHE_DIR, "tmp");
const SOCKET_PATH = path.join(CACHE_DIR, "bridge.sock");
const PID_PATH = path.join(CACHE_DIR, "bridge.pid");
const DOCS_CACHE_PATH = path.join(CACHE_DIR, "cua_repl_docs.md");
const SHOTS_DIR = path.join(CACHE_DIR, "screenshots");
const OUTPUTS_DIR = path.join(CACHE_DIR, "outputs");
const OPENAI_TEAM_ID = "2DC432GLL2";
const MAX_INLINE_TEXT_BYTES = Number(process.env.CODEX_CU_MAX_OUTPUT_BYTES ?? "32768");
const MAX_INLINE_TEXT_LINES = Number(process.env.CODEX_CU_MAX_OUTPUT_LINES ?? "800");
const INSPECTOR_SRC_PATH = fs.existsSync(path.join(REPO_ROOT, "native", "sky-menu-inspector.swift"))
  ? path.join(REPO_ROOT, "native", "sky-menu-inspector.swift")
  : path.join(SELF_DIR, "sky-menu-inspector.swift");
const INSPECTOR_BIN_PATH = path.join(CACHE_DIR, "sky-menu-inspector");
const DEFAULT_TURN_IDLE_SEC = Number(process.env.CODEX_CU_TURN_IDLE_SEC ?? "20");
const DEFAULT_IDLE_TIMEOUT_SEC = Number(process.env.CODEX_CU_IDLE_TIMEOUT_SEC ?? "180");

const DEFAULT_ALLOWLIST = {
  mode: "allowlist", // "allowlist" | "ask" | "allow-all"
  persist: "session", // "once" | "session"
  requireOwnerAuth: false,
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

function ensureDir(dir, mode = undefined) {
  fs.mkdirSync(dir, { recursive: true, ...(mode ? { mode } : {}) });
}

const signatureCache = new Map();

function readPlistValue(appPath, key) {
  try {
    const res = spawnSync(
      "/usr/bin/plutil",
      ["-extract", key, "raw", path.join(appPath, "Contents", "Info.plist")],
      { encoding: "utf8", timeout: 4000 },
    );
    const value = (res.stdout || "").trim();
    return res.status === 0 && value ? value : null;
  } catch {
    return null;
  }
}

function discoverChatGptApps() {
  const defaults = [
    "/Applications/ChatGPT.app",
    path.join(HOME, "Applications", "ChatGPT.app"),
  ];
  let spotlightApps = [];
  if (process.platform === "darwin") {
    try {
      const res = spawnSync(
        "/usr/bin/mdfind",
        ['kMDItemCFBundleIdentifier == "com.openai.codex"'],
        { encoding: "utf8", timeout: 4000 },
      );
      if (res.status === 0) {
        spotlightApps = (res.stdout || "")
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.endsWith(".app"));
      }
    } catch {}
  }
  const seen = new Set();
  const out = [];
  for (const app of [...defaults, ...spotlightApps]) {
    if (!app || seen.has(app)) continue;
    seen.add(app);
    try {
      if (fs.existsSync(app)) out.push(app);
    } catch {}
  }
  return out;
}

function verifyOpenAiSignature(binaryPath) {
  if (!binaryPath || !fs.existsSync(binaryPath)) {
    return { ok: false, binaryPath: binaryPath || null, teamId: null, identifier: null, error: "Binary not found" };
  }
  let canonical = binaryPath;
  let mtimeMs = 0;
  try {
    canonical = fs.realpathSync(binaryPath);
    mtimeMs = fs.statSync(canonical).mtimeMs;
  } catch {}
  if (/\.(?:js|mjs|cjs|sh)$/iu.test(canonical)) {
    return {
      ok: null,
      skipped: true,
      reason: "script_wrapper",
      binaryPath: canonical,
      teamId: null,
      identifier: null,
    };
  }
  const cacheKey = `${canonical}:${mtimeMs}`;
  if (signatureCache.has(cacheKey)) {
    return signatureCache.get(cacheKey);
  }
  let result;
  if (process.platform !== "darwin") {
    result = { ok: false, binaryPath: canonical, teamId: null, identifier: null, error: "non_darwin" };
  } else {
    const verify = spawnSync("/usr/bin/codesign", ["--verify", "--strict", canonical], {
      encoding: "utf8",
      timeout: 30000,
    });
    if (verify.status !== 0) {
      const reason = (verify.stderr || verify.stdout || verify.error?.message || "codesign --verify failed")
        .trim()
        .split("\n")[0];
      result = { ok: false, binaryPath: canonical, teamId: null, identifier: null, error: reason };
    } else {
      const details = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=2", canonical], {
        encoding: "utf8",
        timeout: 30000,
      });
      const text = `${details.stdout || ""}\n${details.stderr || ""}`;
      const teamMatch = /(?:^|\n)TeamIdentifier=([^\r\n]+)/u.exec(text);
      const idMatch = /(?:^|\n)Identifier=([^\r\n]+)/u.exec(text);
      const teamId = teamMatch?.[1]?.trim() || null;
      const identifier = idMatch?.[1]?.trim() || null;
      const ok = details.status === 0 && teamId === OPENAI_TEAM_ID;
      result = {
        ok,
        binaryPath: canonical,
        teamId,
        identifier,
        ...(ok ? {} : { error: `Unexpected TeamIdentifier (${teamId || "none"}, expected ${OPENAI_TEAM_ID})` }),
      };
    }
  }
  signatureCache.set(cacheKey, result);
  return result;
}

function resolveOfficialCuaReplConfig() {
  const cacheBase = path.join(AMBIENT_CODEX_HOME, "plugins", "cache", "openai-bundled", "unified-computer-use");
  if (!fs.existsSync(cacheBase)) return null;

  const apps = discoverChatGptApps();
  const candidates = [];
  for (const app of apps) {
    const ver = readPlistValue(app, "CFBundleShortVersionString");
    if (ver) candidates.push(path.join(cacheBase, ver, ".mcp.json"));
  }
  try {
    const dirs = fs
      .readdirSync(cacheBase, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const d of dirs) {
      candidates.push(path.join(cacheBase, d, ".mcp.json"));
    }
  } catch {}

  for (const cfgPath of [...new Set(candidates)]) {
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const cuaRepl = parsed?.mcpServers?.cua_repl;
      if (!cuaRepl || typeof cuaRepl.command !== "string" || !fs.existsSync(cuaRepl.command)) continue;
      // Preserve official args (including --require-browser-access) and command intact.
      const server = {
        ...cuaRepl,
        enabled: true,
        cwd: ISOLATED_WORK_DIR,
        env: {
          ...(cuaRepl.env && typeof cuaRepl.env === "object" ? cuaRepl.env : {}),
          HOME,
          CODEX_HOME: AMBIENT_CODEX_HOME,
        },
      };
      return {
        configPath: cfgPath,
        server,
        nodeReplPath: cuaRepl.command,
      };
    } catch {}
  }
  return null;
}

export function toToml(value) {
  if (value === null || value === undefined) {
    throw new Error("TOML has no null/undefined value");
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => toToml(item)).join(", ")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    return `{ ${entries.map(([k, v]) => `${JSON.stringify(k)} = ${toToml(v)}`).join(", ")} }`;
  }
  return JSON.stringify(value).replaceAll("\u007f", "\\u007F");
}

const SAFE_PASSTHROUGH_ENV_KEYS = [
  "PATH",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "SHELL",
  "TERM",
  "__CF_USER_TEXT_ENCODING",
  "XPC_FLAGS",
  "XPC_SERVICE_NAME",
  "Apple_PubSub_Socket_Render",
  "DISPLAY",
];

function isWritableDir(dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim()) return false;
  try {
    const st = fs.statSync(dirPath);
    if (!st.isDirectory()) return false;
    fs.accessSync(dirPath, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolvePersistentTmpDir({
  fallbackDir = ISOLATED_TMP_DIR,
  env = process.env,
} = {}) {
  if (fallbackDir) {
    try {
      ensureDir(fallbackDir, 0o700);
      if (isWritableDir(fallbackDir)) return fallbackDir;
    } catch {}
  }
  const candidates = [env?.TMPDIR, os.tmpdir(), "/tmp"];
  for (const dir of candidates) {
    if (isWritableDir(dir)) return dir;
  }
  return "/tmp";
}

export function buildSanitizedEnv({
  env = process.env,
  home = HOME,
  codexHome = AMBIENT_CODEX_HOME,
  tmpDir,
} = {}) {
  const clean = {};
  for (const key of SAFE_PASSTHROUGH_ENV_KEYS) {
    const val = env?.[key];
    if (typeof val === "string" && val.length > 0) {
      clean[key] = val;
    }
  }
  clean.HOME = home;
  clean.CODEX_HOME = codexHome;
  clean.TMPDIR = tmpDir ?? resolvePersistentTmpDir({ env });
  clean.NO_COLOR = "1";
  clean.CLICOLOR = "0";
  return clean;
}

function isExecutableAvailable(bin) {
  if (!bin) return false;
  if (bin.includes(path.sep)) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  try {
    const res = spawnSync("/usr/bin/which", [bin], { encoding: "utf8", timeout: 2000 });
    return res.status === 0 && Boolean((res.stdout || "").trim());
  } catch {
    return false;
  }
}

function resolveCodexBinary() {
  const appCodexCandidates = [];
  for (const app of discoverChatGptApps()) {
    appCodexCandidates.push(
      path.join(app, "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"),
      path.join(app, "Contents", "Resources", "codex"),
    );
  }
  const candidates = [
    process.env.CODEX_CU_CODEX_BIN,
    path.join(HOME, ".local", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    ...appCodexCandidates,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return "codex";
}

function normalizeCodexHomeCandidate(rawPath, homeDir = HOME) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return path.join(homeDir, trimmed.slice(2));
  return trimmed;
}

function setNestedTomlValue(root, pathParts, value) {
  if (!Array.isArray(pathParts) || pathParts.length === 0) return;
  let cur = root;
  for (let i = 0; i < pathParts.length - 1; i++) {
    const k = pathParts[i];
    if (!cur[k] || typeof cur[k] !== "object" || Array.isArray(cur[k])) {
      cur[k] = Object.create(null);
    }
    cur = cur[k];
  }
  const last = pathParts[pathParts.length - 1];
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    cur[last] &&
    typeof cur[last] === "object" &&
    !Array.isArray(cur[last])
  ) {
    Object.assign(cur[last], value);
  } else {
    cur[last] = value;
  }
}

function parseTomlSubset(src) {
  const text = String(src || "");
  const len = text.length;
  let i = 0;

  const skipSpaces = () => {
    while (i < len && (text[i] === " " || text[i] === "\t")) i += 1;
  };
  const skipLineRest = () => {
    while (i < len && text[i] !== "\n") i += 1;
    if (i < len && text[i] === "\n") i += 1;
  };
  const skipTrivia = () => {
    while (i < len) {
      const ch = text[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i += 1;
      } else if (ch === "#") {
        skipLineRest();
      } else {
        break;
      }
    }
  };
  const parseBasicString = (allowMultiline = true) => {
    const multiline = allowMultiline && text.startsWith('"""', i);
    i += multiline ? 3 : 1;
    if (multiline) {
      if (text[i] === "\r" && text[i + 1] === "\n") i += 2;
      else if (text[i] === "\n") i += 1;
    }
    let out = "";
    while (i < len) {
      if (multiline && text.startsWith('"""', i)) {
        // Handle up to 2 extra quotes before closing """
        let q = 0;
        while (text[i + 3 + q] === '"' && q < 2) q += 1;
        out += '"'.repeat(q);
        i += 3 + q;
        return out;
      }
      const ch = text[i];
      if (!multiline && ch === '"') {
        i += 1;
        return out;
      }
      if (!multiline && (ch === "\n" || ch === "\r")) {
        return null;
      }
      if (ch === "\\") {
        i += 1;
        if (i >= len) return null;
        const esc = text[i];
        if (multiline && (esc === "\n" || esc === "\r" || esc === " " || esc === "\t")) {
          while (i < len && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) {
            i += 1;
          }
          continue;
        }
        i += 1;
        if (esc === '"') out += '"';
        else if (esc === "\\") out += "\\";
        else if (esc === "b") out += "\b";
        else if (esc === "f") out += "\f";
        else if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else if (esc === "u") {
          const hex = text.slice(i, i + 4);
          if (/^[0-9a-fA-F]{4}$/u.test(hex)) {
            out += String.fromCodePoint(parseInt(hex, 16));
            i += 4;
          }
        } else if (esc === "U") {
          const hex = text.slice(i, i + 8);
          if (/^[0-9a-fA-F]{8}$/u.test(hex)) {
            const cp = parseInt(hex, 16);
            if (cp <= 0x10ffff) out += String.fromCodePoint(cp);
            i += 8;
          }
        } else {
          out += esc;
        }
      } else {
        out += ch;
        i += 1;
      }
    }
    return null;
  };
  const parseLiteralString = (allowMultiline = true) => {
    const multiline = allowMultiline && text.startsWith("'''", i);
    i += multiline ? 3 : 1;
    if (multiline) {
      if (text[i] === "\r" && text[i + 1] === "\n") i += 2;
      else if (text[i] === "\n") i += 1;
    }
    let out = "";
    while (i < len) {
      if (multiline && text.startsWith("'''", i)) {
        let q = 0;
        while (text[i + 3 + q] === "'" && q < 2) q += 1;
        out += "'".repeat(q);
        i += 3 + q;
        return out;
      }
      const ch = text[i];
      if (!multiline && ch === "'") {
        i += 1;
        return out;
      }
      if (!multiline && (ch === "\n" || ch === "\r")) {
        return null;
      }
      out += ch;
      i += 1;
    }
    return null;
  };
  const parseKeySegment = () => {
    skipSpaces();
    if (i >= len) return null;
    if (text[i] === '"') return parseBasicString(false);
    if (text[i] === "'") return parseLiteralString(false);
    const start = i;
    while (i < len && /[A-Za-z0-9_-]/u.test(text[i])) i += 1;
    return i > start ? text.slice(start, i) : null;
  };
  const parseKeyPath = () => {
    const parts = [];
    const first = parseKeySegment();
    if (first === null) return null;
    parts.push(first);
    for (;;) {
      skipSpaces();
      if (text[i] !== ".") break;
      i += 1;
      const next = parseKeySegment();
      if (next === null) return null;
      parts.push(next);
    }
    return parts;
  };
  const parseInlineTable = () => {
    i += 1; // skip '{'
    const obj = Object.create(null);
    for (;;) {
      skipTrivia();
      if (i >= len) return obj;
      if (text[i] === "}") {
        i += 1;
        return obj;
      }
      const keyPath = parseKeyPath();
      if (!keyPath) {
        while (i < len && text[i] !== "}" && text[i] !== ",") i += 1;
        if (text[i] === ",") i += 1;
        continue;
      }
      skipSpaces();
      if (text[i] !== "=") {
        while (i < len && text[i] !== "}" && text[i] !== ",") i += 1;
        if (text[i] === ",") i += 1;
        continue;
      }
      i += 1;
      skipSpaces();
      const val = parseValue();
      setNestedTomlValue(obj, keyPath, val);
      skipTrivia();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "}") {
        i += 1;
        return obj;
      }
      while (i < len && text[i] !== "}" && text[i] !== ",") i += 1;
      if (text[i] === ",") i += 1;
    }
  };
  const parseArray = () => {
    i += 1; // skip '['
    const arr = [];
    for (;;) {
      skipTrivia();
      if (i >= len) return arr;
      if (text[i] === "]") {
        i += 1;
        return arr;
      }
      const val = parseValue();
      arr.push(val);
      skipTrivia();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "]") {
        i += 1;
        return arr;
      }
      while (i < len && text[i] !== "]" && text[i] !== ",") i += 1;
      if (text[i] === ",") i += 1;
    }
  };
  const parseValue = () => {
    skipSpaces();
    if (i >= len) return null;
    const ch = text[i];
    if (ch === '"') return parseBasicString(true);
    if (ch === "'") return parseLiteralString(true);
    if (ch === "{") return parseInlineTable();
    if (ch === "[") return parseArray();
    const start = i;
    while (i < len && !/[\r\n#,\]}]/u.test(text[i])) i += 1;
    return text.slice(start, i).trim();
  };

  const root = Object.create(null);
  const extractedCodexHomes = [];
  const collectFromValue = (prefix, val) => {
    const target = ["mcp_servers", "cua_repl", "env", "CODEX_HOME"];
    if (prefix.length > target.length) return;
    for (let k = 0; k < prefix.length; k++) {
      if (prefix[k] !== target[k]) return;
    }
    let cur = val;
    for (let k = prefix.length; k < target.length; k++) {
      if (!cur || typeof cur !== "object" || Array.isArray(cur)) return;
      cur = cur[target[k]];
    }
    if (typeof cur === "string") {
      extractedCodexHomes.push(cur);
    }
  };

  let currentTablePath = [];
  while (i < len) {
    skipTrivia();
    if (i >= len) break;
    if (text[i] === "[") {
      const isArrayTable = text[i + 1] === "[";
      i += isArrayTable ? 2 : 1;
      const tablePath = parseKeyPath();
      skipSpaces();
      if (isArrayTable && text.startsWith("]]", i)) i += 2;
      else if (!isArrayTable && text[i] === "]") i += 1;
      else skipLineRest();
      if (tablePath) currentTablePath = tablePath;
      continue;
    }
    const keyPath = parseKeyPath();
    if (!keyPath) {
      skipLineRest();
      continue;
    }
    skipSpaces();
    if (text[i] !== "=") {
      skipLineRest();
      continue;
    }
    i += 1;
    skipSpaces();
    const val = parseValue();
    const fullPath = [...currentTablePath, ...keyPath];
    setNestedTomlValue(root, fullPath, val);
    collectFromValue(fullPath, val);
  }

  return { root, extractedCodexHomes };
}

export function extractCuaReplCodexHomesFromConfig(
  configTomlText,
  fallbackCodexHome = AMBIENT_CODEX_HOME,
  { homeDir = HOME } = {},
) {
  const found = [];
  const add = (candidate) => {
    const norm = normalizeCodexHomeCandidate(candidate, homeDir);
    if (norm && !found.includes(norm)) found.push(norm);
  };
  const { root, extractedCodexHomes } = parseTomlSubset(configTomlText);
  for (const h of extractedCodexHomes) add(h);
  add(root?.mcp_servers?.cua_repl?.env?.CODEX_HOME);
  add(fallbackCodexHome);
  return found;
}

function readRawOfficialCuaReplEnvCodexHome(ambientCodexHome = AMBIENT_CODEX_HOME) {
  const cacheBase = path.join(ambientCodexHome, "plugins", "cache", "openai-bundled", "unified-computer-use");
  if (!fs.existsSync(cacheBase)) return [];
  const homes = [];
  try {
    const dirs = fs
      .readdirSync(cacheBase, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    for (const d of dirs) {
      const cfgPath = path.join(cacheBase, d, ".mcp.json");
      if (!fs.existsSync(cfgPath)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
        const candidate = parsed?.mcpServers?.cua_repl?.env?.CODEX_HOME;
        const norm = normalizeCodexHomeCandidate(candidate);
        if (norm && !homes.includes(norm)) homes.push(norm);
      } catch {}
    }
  } catch {}
  return homes;
}

export function resolveAmbientCuaReplCodexHomes(ambientCodexHome = AMBIENT_CODEX_HOME) {
  let configText = "";
  try {
    configText = fs.readFileSync(path.join(ambientCodexHome, "config.toml"), "utf8");
  } catch {}
  const fromConfig = extractCuaReplCodexHomesFromConfig(configText, ambientCodexHome);
  const fromPlugin = readRawOfficialCuaReplEnvCodexHome(ambientCodexHome);
  const combined = [];
  for (const h of [...fromConfig, ...fromPlugin, ambientCodexHome]) {
    const norm = normalizeCodexHomeCandidate(h);
    if (norm && !combined.includes(norm)) combined.push(norm);
  }
  return combined;
}

function readConfiguredMcpServerNames() {
  const configPath = path.join(AMBIENT_CODEX_HOME, "config.toml");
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
  const configPath = path.join(AMBIENT_CODEX_HOME, "config.toml");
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

function ensureAllowlistFile() {
  ensureDir(CONFIG_DIR);
  if (!fs.existsSync(ALLOWLIST_PATH)) {
    fs.writeFileSync(ALLOWLIST_PATH, JSON.stringify(DEFAULT_ALLOWLIST, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
  }
}

function loadAllowlist() {
  ensureAllowlistFile();
  try {
    const parsed = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, "utf8"));
    return {
      mode: ["allowlist", "ask", "allow-all"].includes(parsed.mode) ? parsed.mode : "allowlist",
      persist: parsed.persist === "once" ? "once" : "session",
      requireOwnerAuth: Boolean(parsed.requireOwnerAuth),
      allowedApps: Array.isArray(parsed.allowedApps) ? parsed.allowedApps.map(String) : [],
      deniedApps: Array.isArray(parsed.deniedApps) ? parsed.deniedApps.map(String) : [],
    };
  } catch {
    return { ...DEFAULT_ALLOWLIST };
  }
}

function saveAllowlist(policy) {
  ensureDir(CONFIG_DIR);
  fs.writeFileSync(ALLOWLIST_PATH, JSON.stringify(policy, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(ALLOWLIST_PATH, 0o600);
  } catch {}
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

export function buildAcceptElicitationResponse(params, persistChoice) {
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
      const isAlwaysOption = (o) => /(?:always|forever|permanent|global)/iu.test(o);
      const isSessionOption = (o) =>
        !isAlwaysOption(o) && /(?:^|[_-])session(?:$|[_-])|session$/iu.test(o.trim());
      const isSingleUseOption = (o) =>
        !isAlwaysOption(o) &&
        !isSessionOption(o) &&
        /^(?:once|(?:accept|approve|allow)(?:[_-]?once)?)$/iu.test(o.trim());
      const preferred =
        persistChoice === "session"
          ? options.find(isSessionOption) ?? options.find(isSingleUseOption)
          : options.find(isSingleUseOption);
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

export function buildCuaTurnMetadata({ threadId, turnId } = {}) {
  return {
    "x-codex-turn-metadata": {
      session_id: threadId,
      turn_id: turnId,
      thread_id: threadId,
    },
  };
}

export function resolveSessionApprovalPath(threadId, codexHome = AMBIENT_CODEX_HOME) {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  if (!id || !/^[A-Za-z0-9._-]+$/u.test(id) || id === "." || id === ".." || id.includes("..")) {
    return null;
  }
  return path.join(codexHome, "computer-use", "sessions", `${id}.toml`);
}

export function clearSessionApprovals(
  threadId,
  codexHome = AMBIENT_CODEX_HOME,
  { unlinkSync = fs.unlinkSync } = {},
) {
  if (threadId === null || threadId === undefined || String(threadId).trim() === "") {
    return { ok: true, removed: false, path: null };
  }
  const filePath = resolveSessionApprovalPath(threadId, codexHome);
  if (!filePath) {
    return {
      ok: false,
      removed: false,
      path: null,
      error: new Error(`Invalid session threadId for approval cleanup: ${String(threadId)}`),
    };
  }
  try {
    unlinkSync(filePath);
    return { ok: true, removed: true, path: filePath };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { ok: true, removed: false, path: filePath };
    }
    return { ok: false, removed: false, path: filePath, error: err };
  }
}

export function clearSessionApprovalsForHomes(
  threadId,
  codexHomes = [AMBIENT_CODEX_HOME],
  opts = {},
) {
  const uniqueHomes = [...new Set((codexHomes || [AMBIENT_CODEX_HOME]).filter(Boolean))];
  if (uniqueHomes.length === 0) uniqueHomes.push(AMBIENT_CODEX_HOME);
  const paths = [];
  const errors = [];
  let removed = false;
  for (const home of uniqueHomes) {
    const res = clearSessionApprovals(threadId, home, opts);
    if (res.path) paths.push(res.path);
    if (res.removed) removed = true;
    if (!res.ok) errors.push({ path: res.path, error: res.error });
  }
  if (errors.length > 0) {
    const first = errors[0];
    const msg = errors
      .map((e) => `${e.path || "invalid_thread_id"}: ${e.error?.message || String(e.error)}`)
      .join("; ");
    return {
      ok: false,
      removed,
      paths,
      errors,
      error: new Error(`Failed to revoke cached Computer Use session approvals (${msg})`),
      cause: first.error,
    };
  }
  return { ok: true, removed, paths, errors: [] };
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

function _cuaExtQueryAX(axText, query, opts = {}) {
  const raw = String(axText ?? "");
  if (!raw) return "";
  const lines = raw.split(/\r?\n/u);
  const maxMatches = Number(opts?.maxMatches ?? 80);
  let matcher;
  if (query instanceof RegExp) {
    matcher = (line) => {
      if (query.global || query.sticky) query.lastIndex = 0;
      return query.test(line);
    };
  } else {
    const terms = String(query ?? "")
      .split("|")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (terms.length === 0) {
      return lines.slice(0, maxMatches).join("\n");
    }
    matcher = (line) => {
      const lower = line.toLowerCase();
      return terms.some((t) => lower.includes(t));
    };
  }

  const isWindowHeader = (line) => /^Window:/iu.test(line.trim());
  const isElementLine = (line) => /^[\t ]*\d+\s/u.test(line);
  const depthOf = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return 999999;
    if (isWindowHeader(line)) return -1;
    const tabMatch = /^(\t+)/u.exec(line);
    if (tabMatch) return tabMatch[1].length;
    const spaceMatch = /^( +)/u.exec(line);
    if (spaceMatch) return spaceMatch[1].length;
    return 0;
  };

  // Track the owning element/window line so multi-line Value: continuations at column 0 keep full ancestry.
  const ownerOf = new Array(lines.length).fill(-1);
  let currentOwner = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isWindowHeader(line) || isElementLine(line)) {
      currentOwner = i;
      ownerOf[i] = i;
    } else {
      ownerOf[i] = currentOwner;
    }
  }

  const matchedIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() && matcher(lines[i])) {
      matchedIndices.push(i);
      if (matchedIndices.length >= maxMatches) break;
    }
  }
  if (matchedIndices.length === 0) return "";

  const keep = new Set();
  for (const idx of matchedIndices) {
    keep.add(idx);
    const ownerIdx = ownerOf[idx];
    const anchorIdx = ownerIdx >= 0 ? ownerIdx : idx;
    keep.add(anchorIdx);
    let minDepth = depthOf(lines[anchorIdx]);
    for (let j = anchorIdx - 1; j >= 0; j--) {
      const line = lines[j];
      if (!line.trim() || (!isWindowHeader(line) && !isElementLine(line))) continue;
      const d = depthOf(line);
      if (d < minDepth) {
        keep.add(j);
        minDepth = d;
      }
      if (isWindowHeader(line)) break;
    }
  }

  return lines.filter((_, i) => keep.has(i)).join("\n");
}

function _cuaExtFindIndex(axText, matcher) {
  const lines = String(axText ?? "").split(/\r?\n/u);
  let pred;
  if (typeof matcher === "function") {
    pred = matcher;
  } else if (matcher instanceof RegExp) {
    pred = (line) => {
      if (matcher.global || matcher.sticky) matcher.lastIndex = 0;
      return matcher.test(line);
    };
  } else {
    const raw = String(matcher ?? "");
    if (!raw) return null;
    if (raw.includes("|")) {
      const terms = raw
        .split("|")
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
      if (terms.length === 0) return null;
      pred = (line) => {
        const lower = line.toLowerCase();
        return terms.some((t) => lower.includes(t));
      };
    } else {
      pred = (line) => line.includes(raw);
    }
  }
  for (const line of lines) {
    const m = /^\s*(\d+)\b/u.exec(line);
    if (!m) continue;
    if (pred(line)) return Number(m[1]);
  }
  return null;
}

function _cuaExtSplitSegments(text) {
  const raw = String(text ?? "");
  if (!raw) return [];
  const steps = [];
  const controlParts = raw.split(/(\r\n|\n|\r|\t)/u);
  for (const part of controlParts) {
    if (!part) continue;
    if (part === "\r\n" || part === "\n" || part === "\r") {
      steps.push({ kind: "key", key: "Return" });
    } else if (part === "\t") {
      steps.push({ kind: "key", key: "Tab" });
    } else {
      const runs = part.match(/[\x20-\x7e]+|[^\x20-\x7e]+/gu) || [];
      for (const run of runs) {
        if (/^[\x20-\x7e]+$/u.test(run)) {
          steps.push({ kind: "typeText", text: run });
        } else {
          steps.push({ kind: "paste", text: run });
        }
      }
    }
  }
  return steps;
}

async function _cuaExtTypeSafe(app, text) {
  if (!app) throw new TypeError("typeSafe requires an app handle");
  const steps = _cuaExtSplitSegments(text);
  for (const step of steps) {
    if (step.kind === "key") {
      await app.pressKey(step.key);
    } else if (step.kind === "typeText") {
      await app.typeText(step.text);
    } else {
      await app.paste(step.text);
    }
  }
  return steps.length;
}

function _cuaExtWait(ms = 350) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

async function _cuaExtWaitFor(app, matcher, opts = {}) {
  if (!app || typeof app.getAXState !== "function") {
    throw new TypeError("waitFor requires an app handle");
  }
  const initialDelayMs = Math.max(0, Number(opts?.initialDelayMs ?? 0));
  if (initialDelayMs > 0) {
    await _cuaExtWait(initialDelayMs);
  }
  const timeoutMs = Math.max(100, Number(opts?.timeoutMs ?? 2500));
  const intervalMs = Math.max(50, Number(opts?.intervalMs ?? 150));
  const disableDiffing = opts?.disableDiffing !== false;
  const deadline = Date.now() + timeoutMs;
  const matchesRaw = (ax) => {
    const text = String(ax ?? "");
    if (typeof matcher === "function") {
      return text.split(/\r?\n/u).some((line) => matcher(line));
    }
    if (matcher instanceof RegExp) {
      if (matcher.global || matcher.sticky) matcher.lastIndex = 0;
      return matcher.test(text);
    }
    const raw = String(matcher ?? "");
    if (!raw) return false;
    if (raw.includes("|")) {
      const terms = raw
        .split("|")
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
      const lower = text.toLowerCase();
      return terms.some((t) => lower.includes(t));
    }
    return text.includes(raw);
  };
  let lastAx = "";
  for (;;) {
    lastAx = String(await app.getAXState({ emit: false, disableDiffing }));
    const idx = _cuaExtFindIndex(lastAx, matcher);
    if (idx !== null) {
      return { found: true, index: idx, ax: lastAx };
    }
    if (matchesRaw(lastAx)) {
      return { found: true, index: null, ax: lastAx };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { found: false, index: null, ax: lastAx };
    }
    await _cuaExtWait(Math.min(intervalMs, Math.max(50, remaining)));
  }
}

function _cuaExtInstallFastCache() {
  const comp = globalThis.cua?.computer;
  if (!comp || (typeof comp !== "object" && typeof comp !== "function")) return;
  const seen = (_cuaExtInstallFastCache._seen ??= new WeakSet());
  if (seen.has(comp)) return;
  seen.add(comp);

  try {
    // @oai/sky >= 0.8.1 (unified-computer-use 26.1201+) exposes `cua.computer` as a read-through
    // Proxy({}, { get, getOwnPropertyDescriptor, has, ownKeys }) with no `set`/`defineProperty` traps.
    // Bare assignment `comp.get_app_state = fn` delegates a partial `{ value: fn }` descriptor to `{}`,
    // creating a non-writable, non-configurable own data property that breaks Proxy `[[Get]]` invariants.
    const isProxy = globalThis.process?.getBuiltinModule?.("node:util")?.types?.isProxy;
    if (typeof isProxy === "function" && isProxy(comp)) return;
    if (comp._cuFastWrapped === true) return;
    if (!Reflect.isExtensible(comp)) return;

    const probeFn1 = comp.get_app_state;
    const probeFn2 = comp.get_app_state;
    if (typeof probeFn1 !== "function" || probeFn1 !== probeFn2) return;

    const probeKey = Symbol("cuFastProbe");
    const probeVal = Symbol("cuFastMarker");
    const probeDefined = Reflect.defineProperty(comp, probeKey, {
      value: probeVal,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    const probeEchoed = probeDefined && comp[probeKey] === probeVal;
    try {
      Reflect.deleteProperty(comp, probeKey);
    } catch {}
    if (!probeEchoed) return;

    const applied = [];
    const rollback = () => {
      for (let i = applied.length - 1; i >= 0; i -= 1) {
        const { key, desc } = applied[i];
        try {
          if (desc) {
            Reflect.defineProperty(comp, key, desc);
          } else {
            Reflect.deleteProperty(comp, key);
          }
        } catch {}
      }
      applied.length = 0;
    };
    const wrapMethod = (key, makeWrapper) => {
      const prev1 = comp[key];
      const prev2 = comp[key];
      if (typeof prev1 !== "function" || prev1 !== prev2) return false;
      const desc = Object.getOwnPropertyDescriptor(comp, key);
      if (desc && (!("value" in desc) || !desc.writable || !desc.configurable)) return false;
      const wrapped = makeWrapper(prev1.bind(comp));
      const defined = Reflect.defineProperty(comp, key, {
        value: wrapped,
        writable: true,
        enumerable: desc ? desc.enumerable : true,
        configurable: true,
      });
      if (!defined) return false;
      applied.push({ key, desc: desc ?? null });
      if (comp[key] !== wrapped) {
        rollback();
        return false;
      }
      return true;
    };

    let actionSeq = 0;
    const lastByApp = new Map();
    const okGetAppState = wrapMethod("get_app_state", (origGetAppState) => async (req, ...rest) => {
      const appKey = typeof req?.app === "string" ? req.app.trim().toLowerCase() : "";
      const cached = appKey ? lastByApp.get(appKey) : null;
      if (
        req?.disableDiff === true &&
        cached &&
        cached.seq === actionSeq &&
        Date.now() - cached.at <= 350
      ) {
        return cached.value;
      }
      const seqAtCall = actionSeq;
      let value;
      try {
        value = await origGetAppState(req, ...rest);
      } catch (err) {
        const msg = String(err?.message || err || "");
        if (/timeoutReached|SCStreamErrorDomain|-3811/iu.test(msg)) {
          await _cuaExtWait(600);
          value = await origGetAppState(req, ...rest);
        } else {
          throw err;
        }
      }
      if (seqAtCall === actionSeq && value && typeof value === "object") {
        const entry = { value, at: Date.now(), seq: seqAtCall };
        if (appKey) lastByApp.set(appKey, entry);
        if (typeof value.app === "string" && value.app.trim()) {
          lastByApp.set(value.app.trim().toLowerCase(), entry);
        }
      }
      return value;
    });
    if (!okGetAppState) return;

    for (const m of [
      "click",
      "press_key",
      "type_text",
      "paste",
      "set_value",
      "scroll",
      "drag",
      "perform_secondary_action",
      "select_text",
    ]) {
      if (typeof comp[m] === "function") {
        const okAction = wrapMethod(m, (orig) => (...args) => {
          actionSeq += 1;
          lastByApp.clear();
          return orig(...args);
        });
        if (!okAction) {
          rollback();
          return;
        }
      }
    }

    Reflect.defineProperty(comp, "_cuFastWrapped", {
      value: true,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // Best-effort cache optimization only; never fail user code on proxied or hardened runtimes.
  }
}

export function createCuaExtHelpers() {
  return {
    queryAX: _cuaExtQueryAX,
    findIndex: _cuaExtFindIndex,
    splitTypeSafeSegments: _cuaExtSplitSegments,
    typeSafe: _cuaExtTypeSafe,
    wait: _cuaExtWait,
    waitFor: _cuaExtWaitFor,
  };
}

export const CUA_EXT_BOOTSTRAP =
  `globalThis.cuaExt ??= (() => {\n` +
  `  ${_cuaExtQueryAX.toString()}\n` +
  `  ${_cuaExtFindIndex.toString()}\n` +
  `  ${_cuaExtSplitSegments.toString()}\n` +
  `  ${_cuaExtTypeSafe.toString()}\n` +
  `  ${_cuaExtWait.toString()}\n` +
  `  ${_cuaExtWaitFor.toString()}\n` +
  `  ${_cuaExtInstallFastCache.toString()}\n` +
  `  return { queryAX: _cuaExtQueryAX, findIndex: _cuaExtFindIndex, typeSafe: _cuaExtTypeSafe, wait: _cuaExtWait, waitFor: _cuaExtWaitFor, _installFastCache: _cuaExtInstallFastCache };\n` +
  `})();\n` +
  `globalThis.cuaExt._installFastCache?.();\n`;

export function spillLargeTextIfNeeded(
  text,
  {
    fullOutput = false,
    maxBytes = MAX_INLINE_TEXT_BYTES,
    maxLines = MAX_INLINE_TEXT_LINES,
    outDir = OUTPUTS_DIR,
  } = {},
) {
  const raw = String(text ?? "");
  if (fullOutput) return { spilled: false, text: raw };
  const bytes = Buffer.byteLength(raw, "utf8");
  const lines = raw.split(/\r?\n/u);
  if (bytes <= maxBytes && lines.length <= maxLines) {
    return { spilled: false, text: raw };
  }
  ensureDir(outDir);
  const filename = `out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`;
  const fullPath = path.join(outDir, filename);
  fs.writeFileSync(fullPath, raw, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(fullPath, 0o600);
  } catch {}
  try {
    const files = fs
      .readdirSync(outDir)
      .filter((f) => f.startsWith("out-") && f.endsWith(".txt"))
      .sort();
    while (files.length > 50) {
      const old = files.shift();
      if (old) fs.rmSync(path.join(outDir, old), { force: true });
    }
  } catch {}

  const headCount = 40;
  const tailCount = 25;
  const omitted = Math.max(0, lines.length - headCount - tailCount);
  let preview;
  if (lines.length > headCount + tailCount) {
    preview =
      lines.slice(0, headCount).join("\n") +
      `\n... [truncated ${omitted} lines (${bytes} bytes total); full output saved to: ${fullPath}] ...\n` +
      lines.slice(-tailCount).join("\n");
  } else {
    const headBytes = raw.slice(0, Math.min(4096, raw.length));
    preview =
      headBytes +
      `\n... [truncated (${bytes} bytes total, ${lines.length} lines); full output saved to: ${fullPath}] ...`;
  }
  preview +=
    `\n[HINT] Output exceeded inline limit. Filter AX trees in JS with \`getAXState({ emit: false })\` and \`cuaExt.queryAX(ax, "keyword")\` (or pass \`--full-output\` if needed).`;
  return { spilled: true, path: fullPath, bytes, lines: lines.length, text: preview };
}

export function applyCumulativeTextSpill(
  text,
  budget = { usedBytes: 0, usedLines: 0 },
  {
    fullOutput = false,
    maxBytes = MAX_INLINE_TEXT_BYTES,
    maxLines = MAX_INLINE_TEXT_LINES,
    outDir = OUTPUTS_DIR,
  } = {},
) {
  const remainingBytes = Math.max(2048, maxBytes - (budget.usedBytes || 0));
  const remainingLines = Math.max(80, maxLines - (budget.usedLines || 0));
  const spilled = spillLargeTextIfNeeded(text, {
    fullOutput,
    maxBytes: remainingBytes,
    maxLines: remainingLines,
    outDir,
  });
  budget.usedBytes = (budget.usedBytes || 0) + Buffer.byteLength(spilled.text, "utf8");
  budget.usedLines = (budget.usedLines || 0) + spilled.text.split(/\r?\n/u).length;
  return spilled;
}

export function getRuntimeHints({ isError = false, content = [] } = {}) {
  if (!isError) return [];
  const joined = (content ?? [])
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
  if (!joined) return [];

  const hints = [];
  if (/Re-query the latest state with `get_app_state`/iu.test(joined)) {
    hints.push(
      "[HINT] Stale AX state: call `await app.getAXState({ emit: false, disableDiffing: true })` at the start of the script before sending actions.",
    );
  }
  if (/explicitly stopped by the user for this turn/iu.test(joined)) {
    hints.push(
      "[HINT] Sky ended this app's session for the current turn (common after closing an NSSavePanel or switching apps). Run `codex-cu-bridge end` to start a fresh turn, then retry.",
    );
  }
  if (/noWindowsAvailable|timeoutReached|js execution timed out;\s*kernel reset/iu.test(joined)) {
    hints.push(
      "[HINT] AppKit/Sky timed out or reported noWindowsAvailable (common with NSSavePanel/Shift+Cmd+G or chaining Cmd+N/Shift+Cmd+T/setValue/Cmd+S without settling). Pause 350–500 ms (`await cuaExt.wait(400)`) between document/sheet shortcuts, navigate Save panels via ColumnView or PathTextField, and if `cua.getApp()` itself times out, force-kill the wedged app (`pkill -9 -x <App>`) and reopen.",
    );
  }
  if (/coordinate must include finite x and y coordinates|elementIndex must be an integer/iu.test(joined)) {
    hints.push(
      "[HINT] Passed null/undefined element index to click()/setValue(). Guard lookups first (note: empty TextEdit areas omit the 'ID:' prefix — match 'First Text View').",
    );
  }
  if (/elementHasNoFrame/iu.test(joined)) {
    hints.push(
      "[HINT] Target AX element has a 0x0 frame (e.g., hidden AllClear/Delete toggle in Calculator). Use keyboard shortcuts like pressKey('Escape') / typeText() or verify visibility before clicking.",
    );
  }
  if (/Screenshot unavailable/iu.test(joined)) {
    hints.push(
      "[HINT] Screenshot blocked by an open menu or overlay. Dismiss menus with pressKey('Escape') or performSecondaryAction(0, 'Cancel') before getScreenshot().",
    );
  }
  if (/keyPressIncludedNoNonModifierKeys/iu.test(joined)) {
    hints.push(
      "[HINT] pressKey() requires a non-modifier key. To enter text or /paths reliably under Chinese IME, use AX setValue() or paste() instead of bare modifier toggles.",
    );
  }
  if (/SCStreamErrorDomain|-3811/iu.test(joined)) {
    hints.push(
      "[HINT] ScreenCaptureKit stream interrupted (common after window mode/size transitions). Re-acquire the app handle via `await cua.getApp(\"<bundleId>\")` and retry.",
    );
  }
  if (/Sky Computer Use (?:native pipe|service) startup (?:request )?failed/iu.test(joined)) {
    hints.push(
      "[HINT] SkyComputerUseService pipe is stuck or unavailable. Run `codex-cu-bridge doctor` or restart the helper with `pkill -f MacOS/SkyComputerUseService` (it auto-relaunches on the next call).",
    );
  }
  if (/Cannot verify browser access|requires caller identity/iu.test(joined)) {
    hints.push(
      "[HINT] Codex's turn-scoped browser plugin requires an interactive ChatGPT turn. Use Playwright / Chrome DevTools MCP for web DOM, or automate the browser window via `await cua.getApp(\"com.google.Chrome\")` / `\"com.apple.Safari\"`.",
    );
  }
  if (/not allowed to use the app/iu.test(joined)) {
    hints.push(
      "[HINT] Sky blocks restricted targets (such as Terminal or ChatGPT itself) for safety.",
    );
  }
  if (/input_required did not complete within \d+ MRTR rounds/iu.test(joined)) {
    hints.push(
      '[HINT] Codex CLI hit its per-call MCP elicitation round limit (MRTR). Ensure ~/.config/codex-cu-bridge/allowlist.json uses "persist": "session" (the default), or split the script into smaller calls if it requires repeated approvals.',
    );
  }
  return hints;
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

export class CodexAppServerSession {
  constructor(deps = {}) {
    this._spawn = deps.spawn ?? spawn;
    this._loadAllowlist = deps.loadAllowlist ?? loadAllowlist;
    this._clearSessionApprovalsForHomes =
      deps.clearSessionApprovalsForHomes ?? clearSessionApprovalsForHomes;
    this._resolveOfficialCuaReplConfig =
      deps.resolveOfficialCuaReplConfig ?? resolveOfficialCuaReplConfig;
    this._resolveAmbientCuaReplCodexHomes =
      deps.resolveAmbientCuaReplCodexHomes ?? resolveAmbientCuaReplCodexHomes;
    this._resolveCodexBinary = deps.resolveCodexBinary ?? resolveCodexBinary;
    this._verifyOpenAiSignature = deps.verifyOpenAiSignature ?? verifyOpenAiSignature;
    this._sleepMs = deps.sleepMs ?? sleepMs;
    this._releaseViaAxMenu = deps.releaseViaAxMenu ?? releaseViaAxMenu;
    this._getNativeSkyMenuState = deps.getNativeSkyMenuState ?? getNativeSkyMenuState;
    this._minJsTimeoutMs = deps.minJsTimeoutMs ?? 5000;
    this._jsRpcTimeoutGraceMs = deps.jsRpcTimeoutGraceMs ?? 15000;

    this.activeChild = null;
    this.retiringChildren = new Set();
    this.pendingApprovalCleanups = new Map();
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.threadId = null;
    this.bootPromise = null;
    this.queue = Promise.resolve();
    this.cuaReplStatus = "stopped";
    this.activeElicitations = [];
    this.recentElicitations = [];
    this.touchedApps = new Map();
    this.codexBin = this._resolveCodexBinary();
    this.startedAt = null;
    this.callCount = 0;
    this.turnSeq = 0;
    this.currentTurnId = null;
    this.lastTurnId = null;
    this.turnActive = false;
    this.lastTurnEndedAt = null;
    this.isolationMode = "unknown";
    this.cuaReplConfigPath = null;
    this.sessionApprovalCodexHomes = [AMBIENT_CODEX_HOME];
    this.unexpectedModelEvents = 0;
    this.cuaExtInstalled = false;
    this.inFlightJsPromise = null;
    this.lastPolicyFingerprint = null;
    this.policyGeneration = 0;
    this.sessionApprovalsDirty = false;
    this.activeCallPolicy = null;
    this.stopping = false;
    this.stopCleanupStarted = false;
  }

  enqueue(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  isAlive() {
    return Boolean(
      this.activeChild &&
        this.proc === this.activeChild.proc &&
        this.proc &&
        this.proc.exitCode === null &&
        !this.proc.killed &&
        this.threadId &&
        this.cuaReplStatus !== "failed",
    );
  }

  async ensureStarted() {
    if (this.stopping) {
      throw new Error("codex-cu-bridge session is stopping");
    }
    if (this.isAlive()) return;
    if (this.bootPromise) return this.bootPromise;
    this.bootPromise = this._start().finally(() => {
      this.bootPromise = null;
    });
    return this.bootPromise;
  }

  _collectPendingJsPromises() {
    const promises = [];
    if (this.inFlightJsPromise) {
      promises.push(this.inFlightJsPromise);
    }
    if (this.activeChild?.remoteJsCalls?.size) {
      for (const entry of this.activeChild.remoteJsCalls.values()) {
        promises.push(entry.promise);
      }
    }
    for (const child of this.retiringChildren) {
      if (child?.remoteJsCalls?.size) {
        for (const entry of child.remoteJsCalls.values()) {
          promises.push(entry.promise);
        }
      }
    }
    return promises;
  }

  async waitForInFlightJs(maxWaitMs = 1200) {
    const pending = this._collectPendingJsPromises();
    if (pending.length === 0) return { hadInFlight: false, settled: true };
    let timer = null;
    const settled = await Promise.race([
      Promise.all(pending).then(
        () => true,
        () => true,
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), maxWaitMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    return { hadInFlight: true, settled };
  }

  _clearOrTrackApprovalCleanup(threadId, codexHomes = this.sessionApprovalCodexHomes) {
    if (!threadId) {
      return { ok: true, removed: false, paths: [], errors: [] };
    }
    const homes = [...new Set((codexHomes || this.sessionApprovalCodexHomes).filter(Boolean))];
    const key = `${threadId}\0${homes.join("\0")}`;
    const res = this._clearSessionApprovalsForHomes(threadId, homes);
    if (res.ok) {
      this.pendingApprovalCleanups.delete(key);
    } else {
      this.pendingApprovalCleanups.set(key, { threadId, codexHomes: homes });
      this.sessionApprovalsDirty = true;
    }
    return res;
  }

  _clearPendingApprovalTargets(extraTargets = []) {
    const targets = [];
    const seen = new Set();
    const addTarget = (threadId, codexHomes) => {
      if (!threadId) return;
      const homes = [...new Set((codexHomes || this.sessionApprovalCodexHomes).filter(Boolean))];
      const key = `${threadId}\0${homes.join("\0")}`;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push({ threadId, codexHomes: homes });
    };
    for (const t of extraTargets) {
      addTarget(t.threadId, t.codexHomes);
    }
    for (const pending of this.pendingApprovalCleanups.values()) {
      addTarget(pending.threadId, pending.codexHomes);
    }
    if (targets.length === 0) {
      return { ok: true, removed: false, paths: [], errors: [] };
    }
    let removed = false;
    const paths = [];
    const errors = [];
    let firstError = null;
    for (const t of targets) {
      const res = this._clearOrTrackApprovalCleanup(t.threadId, t.codexHomes);
      if (res.removed) removed = true;
      if (Array.isArray(res.paths)) paths.push(...res.paths);
      if (!res.ok) {
        if (!firstError) firstError = res.error;
        if (Array.isArray(res.errors)) errors.push(...res.errors);
      }
    }
    if (firstError) {
      return {
        ok: false,
        removed,
        paths: [...new Set(paths)],
        errors,
        error: firstError,
      };
    }
    return { ok: true, removed, paths: [...new Set(paths)], errors: [] };
  }

  _markRemoteJsCallsDirty() {
    if (this.activeChild?.remoteJsCalls?.size) {
      for (const entry of this.activeChild.remoteJsCalls.values()) {
        entry.needsCleanup = true;
      }
    }
    for (const child of this.retiringChildren) {
      if (child?.remoteJsCalls?.size) {
        for (const entry of child.remoteJsCalls.values()) {
          entry.needsCleanup = true;
        }
      }
    }
  }

  invalidateSessionApprovals() {
    this.policyGeneration += 1;
    this.sessionApprovalsDirty = true;
    this._markRemoteJsCallsDirty();
    const extraTargets = [];
    if (this.activeChild?.threadId) {
      extraTargets.push({ threadId: this.activeChild.threadId, codexHomes: this.activeChild.codexHomes });
    } else if (this.threadId) {
      extraTargets.push({ threadId: this.threadId, codexHomes: this.sessionApprovalCodexHomes });
    }
    for (const retiring of this.retiringChildren) {
      if (retiring?.threadId) {
        extraTargets.push({ threadId: retiring.threadId, codexHomes: retiring.codexHomes });
      }
    }
    return this._clearPendingApprovalTargets(extraTargets);
  }

  _resolveChildRemoteJsCalls(child) {
    if (!child || !child.remoteJsCalls) return;
    for (const entry of child.remoteJsCalls.values()) {
      entry.resolve();
    }
    child.remoteJsCalls.clear();
  }

  _rejectChildPending(child, err) {
    if (!child || !child.pending) return;
    for (const { reject, timer } of child.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    child.pending.clear();
  }

  async _start() {
    this.stopChild();
    this.cuaExtInstalled = false;
    this.codexBin = this._resolveCodexBinary();

    const officialCua =
      process.env.CODEX_CU_USE_AMBIENT_HOME === "1" ? null : this._resolveOfficialCuaReplConfig();

    let spawnCwd;
    let spawnEnv;
    let args;
    let codexHomes;

    if (officialCua) {
      ensureDir(ISOLATED_CODEX_HOME, 0o700);
      ensureDir(ISOLATED_WORK_DIR, 0o700);
      fs.writeFileSync(path.join(ISOLATED_CODEX_HOME, "config.toml"), "", {
        encoding: "utf8",
        mode: 0o600,
      });

      if (process.env.CODEX_CU_VERIFY_SIGNATURES !== "0" && process.platform === "darwin") {
        const replSig = this._verifyOpenAiSignature(officialCua.nodeReplPath);
        if (!replSig.ok) {
          throw new Error(
            `Refusing unverified node_repl (${officialCua.nodeReplPath}): ${replSig.error || "invalid signature"}. Run 'codex-cu-bridge doctor' to inspect.`,
          );
        }
        const nodePath = officialCua.server?.env?.NODE_REPL_NODE_PATH;
        if (nodePath) {
          const nodeSig = this._verifyOpenAiSignature(nodePath);
          if (!nodeSig.ok) {
            throw new Error(
              `Refusing unverified node binary (${nodePath}): ${nodeSig.error || "invalid signature"}. Run 'codex-cu-bridge doctor' to inspect.`,
            );
          }
        }
      }

      const disabledProvider =
        '{ name = "Direct dispatch disabled", base_url = "http://127.0.0.1:9/v1", wire_api = "responses", request_max_retries = 0, stream_max_retries = 0, supports_websockets = false, requires_openai_auth = false }';
      args = [
        "-c",
        'model_provider="direct_disabled"',
        "-c",
        'model="direct-disabled"',
        "-c",
        `model_providers.direct_disabled=${disabledProvider}`,
        "-c",
        "thread_unload_delay_secs=0",
        "-c",
        "features.apps=false",
        "-c",
        "features.plugins=false",
        "-c",
        "features.hooks=false",
        "-c",
        "features.memories=false",
        "-c",
        "features.shell_tool=false",
        "-c",
        "features.multi_agent=false",
        "-c",
        "analytics.enabled=false",
        "-c",
        'history.persistence="none"',
        "-c",
        "plugins={}",
        "-c",
        `mcp_servers=${toToml({ cua_repl: officialCua.server })}`,
        "app-server",
      ];
      spawnCwd = ISOLATED_WORK_DIR;
      spawnEnv = buildSanitizedEnv({ codexHome: ISOLATED_CODEX_HOME });
      this.isolationMode = "isolated";
      this.cuaReplConfigPath = officialCua.configPath;
      codexHomes = [officialCua.server?.env?.CODEX_HOME || AMBIENT_CODEX_HOME];
    } else {
      const disabledServers = readConfiguredMcpServerNames();
      args = [
        "app-server",
        "-c",
        "thread_unload_delay_secs=0",
        "-c",
        "features.apps=false",
        "-c",
        "features.hooks=false",
        "-c",
        "features.memories=false",
        "-c",
        'history.persistence="none"',
      ];
      for (const name of disabledServers) {
        args.push("-c", `mcp_servers.${name}.enabled=false`);
      }
      spawnCwd = AMBIENT_CODEX_HOME;
      spawnEnv = buildSanitizedEnv({ codexHome: AMBIENT_CODEX_HOME });
      this.isolationMode = "ambient";
      this.cuaReplConfigPath = null;
      codexHomes = this._resolveAmbientCuaReplCodexHomes(AMBIENT_CODEX_HOME);
    }

    const proc = this._spawn(this.codexBin, args, {
      cwd: spawnCwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: spawnEnv,
    });
    let resolveExit;
    const exitPromise = new Promise((res) => {
      resolveExit = res;
    });
    const child = {
      proc,
      rl: null,
      threadId: null,
      codexHomes,
      pending: new Map(),
      remoteJsCalls: new Map(),
      exited: false,
      exitPromise,
      resolveExit,
    };
    this.activeChild = child;
    this.proc = proc;
    this.sessionApprovalCodexHomes = codexHomes;
    this.startedAt = new Date().toISOString();
    this.cuaReplStatus = "starting";
    let stderrTail = "";

    proc.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048);
    });

    proc.on("exit", (code, signal) => {
      child.exited = true;
      this.retiringChildren.delete(child);
      const cleanedStderr = stderrTail
        .replace(/\u001b\[[0-9;]*m/gu, "")
        .trim()
        .split("\n")
        .slice(-6)
        .join("\n")
        .slice(-500);
      const suffix = cleanedStderr ? `\n${cleanedStderr}` : "";
      const err = new Error(`codex app-server exited (code=${code}, signal=${signal})${suffix}`);
      this._rejectChildPending(child, err);
      const retiredThreadId = child.threadId;
      if (retiredThreadId) {
        const cleanRes = this._clearOrTrackApprovalCleanup(retiredThreadId, child.codexHomes);
        if (cleanRes.ok) {
          child.threadId = null;
        }
      }
      this._resolveChildRemoteJsCalls(child);
      child.resolveExit();
      if (this.activeChild !== child) {
        return;
      }
      this.activeChild = null;
      this.proc = null;
      this.rl = null;
      this.cuaReplStatus = "stopped";
      this.threadId = null;
      this.lastPolicyFingerprint = null;
      this.sessionApprovalsDirty = this.pendingApprovalCleanups.size > 0;
      this.activeCallPolicy = null;
    });

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    child.rl = rl;
    this.rl = rl;
    rl.on("line", (line) => {
      if (this.activeChild !== child) return;
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      this._handleMessage(child, msg);
    });

    await this._request(
      "initialize",
      {
        clientInfo: { name: "codex-cu-bridge", version: VERSION },
        capabilities: { experimentalApi: true },
      },
      15000,
      child,
    );
    if (this.activeChild !== child) {
      throw new Error("codex app-server was replaced during initialization");
    }
    this._notify("initialized", undefined, child);

    const threadResp = await this._request(
      "thread/start",
      {
        ephemeral: true,
        cwd: spawnCwd,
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
      child,
    );
    const newThreadId = threadResp?.thread?.id ?? null;
    if (!newThreadId) {
      throw new Error("codex app-server thread/start did not return a thread id");
    }
    if (this.stopping || this.activeChild !== child) {
      this._clearOrTrackApprovalCleanup(newThreadId, child.codexHomes);
      throw new Error(
        this.stopping
          ? "codex-cu-bridge session stopped during thread/start"
          : "codex app-server was replaced during thread/start",
      );
    }
    child.threadId = newThreadId;
    this.threadId = newThreadId;
  }

  _send(msg, child = this.activeChild) {
    if (!child || !child.proc || !child.proc.stdin.writable) {
      throw new Error("codex app-server stdin is not writable");
    }
    child.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  _notify(method, params, child = this.activeChild) {
    const msg = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    this._send(msg, child);
  }

  _request(method, params, timeoutMs = 60000, child = this.activeChild, { trackRemoteJs = false } = {}) {
    return new Promise((resolve, reject) => {
      if (!child || !child.proc || !child.proc.stdin.writable) {
        reject(new Error("codex app-server stdin is not writable"));
        return;
      }
      const id = this.nextId++;
      let remoteEntry = null;
      if (trackRemoteJs && child.remoteJsCalls) {
        let resolveRemote;
        const promise = new Promise((res) => {
          resolveRemote = res;
        });
        remoteEntry = { promise, resolve: resolveRemote, needsCleanup: false };
        child.remoteJsCalls.set(id, remoteEntry);
      }
      const timer = setTimeout(() => {
        child.pending.delete(id);
        reject(new Error(`codex app-server request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      child.pending.set(id, { resolve, reject, timer });
      try {
        this._send({ jsonrpc: "2.0", id, method, params }, child);
      } catch (err) {
        clearTimeout(timer);
        child.pending.delete(id);
        if (remoteEntry && child.remoteJsCalls) {
          child.remoteJsCalls.delete(id);
          remoteEntry.resolve();
        }
        reject(err);
      }
    });
  }

  _handleMessage(child, msg) {
    if (this.activeChild !== child) return;

    if (msg.method === undefined && msg.id !== undefined) {
      const remoteEntry = child.remoteJsCalls?.get(msg.id);
      if (remoteEntry) {
        child.remoteJsCalls.delete(msg.id);
        if ((this.sessionApprovalsDirty || remoteEntry.needsCleanup) && child.threadId) {
          this._clearOrTrackApprovalCleanup(child.threadId, child.codexHomes);
        }
        remoteEntry.resolve();
      }
      const entry = child.pending.get(msg.id);
      if (!entry) return;
      child.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (typeof msg.method === "string" && (msg.method.startsWith("turn/") || msg.method.startsWith("item/"))) {
      this.unexpectedModelEvents += 1;
      const err = new Error(`Zero-token tripwire triggered: unexpected model activity (${msg.method})`);
      this._rejectChildPending(child, err);
      this.stopChild();
      return;
    }

    if (msg.method === "mcpServer/startupStatus/updated" && msg.params?.name === "cua_repl") {
      this.cuaReplStatus = msg.params.status || this.cuaReplStatus;
      return;
    }

    if (msg.method === "mcpServer/elicitation/request" && msg.id !== undefined) {
      this._handleElicitation(child, msg.id, msg.params);
      return;
    }

    // Cancel any other unexpected interactive server requests cleanly
    if (msg.method !== undefined && msg.id !== undefined) {
      try {
        this._send({ jsonrpc: "2.0", id: msg.id, result: { action: "cancel" } }, child);
      } catch {}
    }
  }

  _handleElicitation(child, id, params) {
    if (this.activeChild !== child) return;
    const policy = this._loadAllowlist();
    const liveFingerprint = JSON.stringify(policy);
    const drifted = Boolean(
      this.activeCallPolicy &&
        (liveFingerprint !== this.activeCallPolicy.fingerprint ||
          this.policyGeneration !== this.activeCallPolicy.generation),
    );
    let revocationFailed = false;
    if (drifted) {
      this.policyGeneration += 1;
      this.sessionApprovalsDirty = true;
      this._markRemoteJsCallsDirty();
      if (child?.threadId) {
        const revoke = this._clearOrTrackApprovalCleanup(child.threadId, child.codexHomes);
        if (!revoke.ok) {
          revocationFailed = true;
        }
      }
    }

    const info = extractElicitationApp(params);
    const candidates = [info.appId, info.appName].filter(Boolean);

    const deniedBy = matchesAny(policy.deniedApps, candidates);
    let policyDecision = "cancel";
    let reason = "not_in_allowlist";
    let matchedRule = null;

    if (revocationFailed) {
      policyDecision = "cancel";
      reason = "revocation_failed";
    } else if (deniedBy) {
      policyDecision = "cancel";
      reason = `denied_by_rule:${deniedBy}`;
    } else if (policy.mode === "allow-all") {
      policyDecision = "accept";
      reason = "mode:allow-all";
    } else if (policy.mode === "allowlist") {
      matchedRule = matchesAny(policy.allowedApps, candidates);
      if (matchedRule) {
        policyDecision = "accept";
        reason = `allowed_by_rule:${matchedRule}`;
      }
    } else {
      policyDecision = "cancel";
      reason = "mode:ask";
    }

    // Build response first so audit logs and touchedApps always reflect the actual emitted action.
    // Never persist a "session" grant when policy drifted, approvals are dirty, or no active call owns this elicitation.
    const effectivePersist =
      drifted || !this.activeCallPolicy || this.sessionApprovalsDirty ? "once" : policy.persist;
    const response =
      policyDecision === "accept"
        ? buildAcceptElicitationResponse(params, effectivePersist)
        : { action: "cancel" };
    const actualDecision = response?.action === "accept" ? "accept" : "cancel";
    if (policyDecision === "accept" && actualDecision !== "accept") {
      reason = "unsatisfied_elicitation_schema";
    }

    const event = {
      at: new Date().toISOString(),
      ...info,
      decision: actualDecision,
      reason,
    };
    this.activeElicitations.push(event);
    this.recentElicitations.push(event);
    if (this.recentElicitations.length > 20) this.recentElicitations.shift();
    if (actualDecision === "accept" && (info.appId || info.appName)) {
      const key = info.appId || info.appName;
      this.touchedApps.set(key, {
        appId: info.appId || null,
        appName: info.appName || key,
        lastTouchedAt: event.at,
      });
    }

    try {
      this._send({ jsonrpc: "2.0", id, result: response }, child);
    } catch {}
  }

  async callJs({
    code,
    title,
    includeDocs = false,
    saveImagesOnly = false,
    fullOutput = false,
    timeoutMs = 120000,
  }) {
    return this.enqueue(async () => {
      if (this.stopping) {
        throw new Error("codex-cu-bridge session is stopping");
      }
      // Never reuse a child that still has an unacknowledged timed-out remote JS call;
      // retire it so any late write from the timed-out call stays isolated to the retired thread.
      if (this.activeChild?.remoteJsCalls?.size > 0) {
        this.stopChild();
      }
      await this.ensureStarted();
      const child = this.activeChild;
      const syncCallPolicy = () => {
        const policy = this._loadAllowlist();
        const policyFingerprint = JSON.stringify(policy);
        const needsRevoke =
          this.pendingApprovalCleanups.size > 0 ||
          this.sessionApprovalsDirty ||
          (this.lastPolicyFingerprint !== null && this.lastPolicyFingerprint !== policyFingerprint);
        if (needsRevoke) {
          const extraTargets = [];
          if (child?.threadId) {
            extraTargets.push({ threadId: child.threadId, codexHomes: child.codexHomes });
          } else if (this.threadId) {
            extraTargets.push({ threadId: this.threadId, codexHomes: this.sessionApprovalCodexHomes });
          }
          const revoke = this._clearPendingApprovalTargets(extraTargets);
          if (!revoke.ok) {
            throw revoke.error;
          }
          this.sessionApprovalsDirty = false;
          this.policyGeneration += 1;
        }
        this.lastPolicyFingerprint = policyFingerprint;
        const snapshot = {
          policy,
          fingerprint: policyFingerprint,
          generation: this.policyGeneration,
        };
        this.activeCallPolicy = snapshot;
        return snapshot;
      };

      let callPolicy = syncCallPolicy();
      let resolveInFlightCall;
      const inFlightCall = new Promise((resolve) => {
        resolveInFlightCall = resolve;
      });
      this.inFlightJsPromise = inFlightCall;
      try {
        this.activeElicitations = [];
        this.callCount += 1;
        if (!this.turnActive || !this.currentTurnId) {
          this.turnSeq += 1;
          this.turnActive = true;
          this.currentTurnId = crypto.randomUUID();
          this.lastTurnId = this.currentTurnId;
        }
        const turnId = this.currentTurnId;
        const turnMeta = buildCuaTurnMetadata({
          threadId: this.threadId,
          turnId,
        });
        const t0 = Date.now();
        const effectiveTimeoutMs = Math.max(this._minJsTimeoutMs, Math.round(Number(timeoutMs) || 120000));
        const invokeOnce = async (scriptCode) => {
          if (this.stopping) {
            throw new Error("codex-cu-bridge session is stopping");
          }
          try {
            return await this._request(
              "mcpServer/tool/call",
              {
                threadId: this.threadId,
                server: "cua_repl",
                tool: "js",
                arguments: {
                  code: String(scriptCode),
                  title: title ? String(title) : "Run Computer Use JS",
                  timeout_ms: effectiveTimeoutMs,
                },
                _meta: turnMeta,
              },
              effectiveTimeoutMs + this._jsRpcTimeoutGraceMs,
              child,
              { trackRemoteJs: true },
            );
          } catch (err) {
            if (this.cuaReplStatus === "failed") {
              this.stopChild();
            }
            if (/input_required did not complete within \d+ MRTR rounds/iu.test(err?.message || "")) {
              const hint = getRuntimeHints({ isError: true, content: [{ type: "text", text: err.message }] })[0];
              if (hint) {
                throw new Error(`${err.message}\n${hint}`);
              }
            }
            throw err;
          }
        };

        // Always prepend CUA_EXT_BOOTSTRAP (idempotent via ??=) so kernel/inactivity/js_reset never drops cuaExt.
        let raw = await invokeOnce(CUA_EXT_BOOTSTRAP + String(code));
        let retriedAfterInactivityReset = false;
        if (isInactivityResetResponse(raw)) {
          this.cuaExtInstalled = false;
          if (isSelfInitializingCode(code)) {
            callPolicy = syncCallPolicy();
            this.activeElicitations = [];
            retriedAfterInactivityReset = true;
            raw = await invokeOnce(CUA_EXT_BOOTSTRAP + String(code));
          }
        } else if (
          raw?.isError &&
          /Sky Computer Use (?:native pipe|service) startup (?:request )?failed/iu.test(
            JSON.stringify(raw?.content ?? []),
          )
        ) {
          await this._sleepMs(1200);
          callPolicy = syncCallPolicy();
          this.activeElicitations = [];
          raw = await invokeOnce(CUA_EXT_BOOTSTRAP + String(code));
        }
        if (raw?.isError && /kernel reset/iu.test(JSON.stringify(raw?.content ?? []))) {
          this.cuaExtInstalled = false;
        } else if (!raw?.isError && !isInactivityResetResponse(raw)) {
          this.cuaExtInstalled = true;
        }
        const elapsedMs = Date.now() - t0;
        const elicitations = [...this.activeElicitations];
        this.activeElicitations = [];

        const content = [];
        const savedImages = [];
        const spilledOutputs = [];
        let docsOmitted = false;
        const inlineBudget = { usedBytes: 0, usedLines: 0 };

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
            const spilled = applyCumulativeTextSpill(item.text, inlineBudget, { fullOutput });
            if (spilled.spilled) {
              spilledOutputs.push({ path: spilled.path, bytes: spilled.bytes, lines: spilled.lines });
            }
            content.push({ type: "text", text: spilled.text });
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

        const runtimeHints = getRuntimeHints({
          isError: Boolean(raw?.isError),
          content,
        });
        if (runtimeHints.length > 0) {
          content.push({ type: "text", text: runtimeHints.join("\n") });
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
            spilledOutputs,
            elicitations,
          },
        };
      } finally {
        if (this.activeChild === child) {
          this.activeCallPolicy = null;
          let driftedAtExit = this.sessionApprovalsDirty || this.policyGeneration !== callPolicy.generation;
          if (!driftedAtExit) {
            try {
              driftedAtExit = JSON.stringify(this._loadAllowlist()) !== callPolicy.fingerprint;
            } catch {
              driftedAtExit = true;
            }
          }
          if (driftedAtExit) {
            this.sessionApprovalsDirty = true;
            this._markRemoteJsCallsDirty();
            if (child?.threadId) {
              this._clearOrTrackApprovalCleanup(child.threadId, child.codexHomes);
            }
          }
        }
        if (this.inFlightJsPromise === inFlightCall) {
          this.inFlightJsPromise = null;
        }
        resolveInFlightCall();
      }
    });
  }

  async endTurn(reason = "Stop", { skipCleanup = false, waitMs = 2500 } = {}) {
    await this.waitForInFlightJs(1200);
    return this.enqueue(async () => {
      if (this.stopCleanupStarted) {
        return {
          ended: false,
          pinkDotCleared: false,
          method: "aborted",
          reason: "stopping",
          touchedApps: [...this.touchedApps.values()],
        };
      }
      const hadActiveTurn = Boolean(this.isAlive() && this.turnActive);
      const threadId = this.threadId;
      const turnId = this.currentTurnId || this.lastTurnId || null;
      let cuaReplEnded = false;
      let error = null;

      if (hadActiveTurn) {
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
        this.turnActive = false;
        this.currentTurnId = null;
        this.lastTurnEndedAt = new Date().toISOString();
      } else {
        this.turnActive = false;
        this.currentTurnId = null;
      }

      const touchedApps = [...this.touchedApps.values()];
      let axRelease = null;
      let menuState = null;

      if (!skipCleanup && process.platform === "darwin") {
        if (touchedApps.length > 0) {
          const targets = touchedApps.flatMap((t) => [t.appId, t.appName].filter(Boolean));
          axRelease = this._releaseViaAxMenu({ targets, all: false, waitMs });
        } else {
          menuState = this._getNativeSkyMenuState();
        }
      }

      const summary = evaluateEndTurnCleanup({
        platform: process.platform,
        hadActiveTurn,
        cuaReplEnded,
        touchedApps,
        axRelease,
        menuState,
        skipCleanup,
      });

      return {
        ended: summary.ended,
        pinkDotCleared: summary.pinkDotCleared,
        method: summary.method,
        ...(summary.reason ? { reason: summary.reason } : {}),
        threadId,
        turnId,
        hookEvent: reason,
        cuaReplEnded,
        released: summary.released,
        remainingActiveApps: summary.remainingActiveApps,
        softwareCursorOnScreen: summary.softwareCursorOnScreen,
        ...(axRelease ? { axRelease } : {}),
        touchedApps,
        ...(summary.hint ? { hint: summary.hint } : {}),
        ...(error ? { error } : {}),
      };
    });
  }

  async resetJs() {
    return this.enqueue(async () => {
      if (this.stopping) {
        throw new Error("codex-cu-bridge session is stopping");
      }
      await this.ensureStarted();
      this.cuaExtInstalled = false;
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
      isolationMode: this.isolationMode,
      cuaReplConfigPath: this.cuaReplConfigPath,
      unexpectedModelEvents: this.unexpectedModelEvents,
      cuaExtInstalled: this.cuaExtInstalled,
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
      policy: this._loadAllowlist(),
      touchedApps: [...this.touchedApps.values()],
      recentElicitations: this.recentElicitations.slice(-10),
    };
  }

  stopChild() {
    const retiring = this.activeChild;
    this.activeChild = null;
    this.proc = null;
    this.rl = null;
    const prevThreadId = retiring?.threadId ?? this.threadId;
    const prevHomes = retiring?.codexHomes ?? this.sessionApprovalCodexHomes;
    if (retiring && !retiring.exited) {
      this.retiringChildren.add(retiring);
    }
    this.threadId = null;
    this.cuaReplStatus = "stopped";
    this.cuaExtInstalled = false;
    this.lastPolicyFingerprint = null;
    this.sessionApprovalsDirty = this.pendingApprovalCleanups.size > 0;
    this.activeCallPolicy = null;
    if (retiring?.rl) {
      try {
        retiring.rl.close();
      } catch {}
      retiring.rl = null;
    }
    this._rejectChildPending(retiring, new Error("codex app-server stopped"));
    if (retiring?.proc) {
      const p = retiring.proc;
      try {
        p.kill("SIGTERM");
      } catch {}
    }
    if (prevThreadId) {
      this._clearOrTrackApprovalCleanup(prevThreadId, prevHomes);
    }
  }

  async stopAndCleanup({ waitMs = 2000, retryIntervalMs = 100 } = {}) {
    this.stopping = true;
    this.stopCleanupStarted = true;
    const totalWaitMs = Math.max(0, Number(waitMs) || 0);
    const deadline = Date.now() + totalWaitMs;
    const sigkillAt = Date.now() + Math.min(1000, Math.floor(totalWaitMs / 2));
    let sentSigkill = false;
    this.stopChild();

    while (this.retiringChildren.size > 0) {
      const now = Date.now();
      const remainingMs = deadline - now;
      if (remainingMs <= 0) break;
      if (!sentSigkill && now >= sigkillAt) {
        sentSigkill = true;
        for (const retiring of this.retiringChildren) {
          if (retiring?.proc && !retiring.exited) {
            try {
              retiring.proc.kill("SIGKILL");
            } catch {}
          }
        }
      }
      const exitPromises = [...this.retiringChildren].map((c) => c.exitPromise).filter(Boolean);
      if (exitPromises.length === 0) break;
      const stepWaitMs =
        !sentSigkill && sigkillAt > now ? Math.min(remainingMs, sigkillAt - now) : remainingMs;
      let timer = null;
      await Promise.race([
        Promise.all(exitPromises),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(1, stepWaitMs));
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }

    const collectAllTargets = () => {
      const targets = [];
      if (this.activeChild?.threadId) {
        targets.push({ threadId: this.activeChild.threadId, codexHomes: this.activeChild.codexHomes });
      }
      for (const retiring of this.retiringChildren) {
        if (retiring?.threadId) {
          targets.push({ threadId: retiring.threadId, codexHomes: retiring.codexHomes });
        }
      }
      return targets;
    };

    let cleanupRes = this._clearPendingApprovalTargets(collectAllTargets());
    while (!cleanupRes.ok) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      await this._sleepMs(Math.min(Math.max(10, Number(retryIntervalMs) || 100), remainingMs));
      cleanupRes = this._clearPendingApprovalTargets(collectAllTargets());
    }

    const unexitedChildren = this.retiringChildren.size;
    const remainingApprovalPaths = [
      ...new Set((cleanupRes.errors || []).map((e) => e.path).filter(Boolean)),
    ];
    const ok = unexitedChildren === 0 && cleanupRes.ok;
    const errorParts = [];
    if (unexitedChildren > 0) {
      errorParts.push(`Timed out waiting for ${unexitedChildren} retiring child process(es) to exit`);
    }
    if (!cleanupRes.ok) {
      errorParts.push(cleanupRes.error?.message || "Failed to delete cached approval file(s)");
    }
    return {
      ok,
      childrenExited: unexitedChildren === 0,
      unexitedChildren,
      approvalsCleared: cleanupRes.ok,
      remainingApprovalPaths,
      ...(errorParts.length > 0 ? { error: errorParts.join("; ") } : {}),
    };
  }
}

// ---------- Local Unix Socket Daemon ----------

export async function handleStopOp(
  session,
  { endWaitMs = 2500, endTimeoutMs = 4500, cleanupWaitMs = 2000, retryIntervalMs = 100 } = {},
) {
  session.stopping = true;
  let endTimer = null;
  const endRes = await Promise.race([
    session.endTurn("Stop", { waitMs: endWaitMs }).catch((err) => ({
      ended: false,
      pinkDotCleared: false,
      error: err?.message || String(err),
    })),
    new Promise((resolve) => {
      endTimer = setTimeout(
        () => resolve({ ended: false, pinkDotCleared: false, timeout: true }),
        endTimeoutMs,
      );
    }),
  ]).finally(() => {
    if (endTimer) clearTimeout(endTimer);
  });
  const cleanup = await session.stopAndCleanup({
    waitMs: cleanupWaitMs,
    retryIntervalMs,
  });
  return {
    stopping: true,
    turnEnded: endRes,
    cleanup,
  };
}

export async function handleInvalidateApprovalsOp(session, { waitMs = 1200 } = {}) {
  const first = session.invalidateSessionApprovals();
  if (!first.ok) {
    throw first.error;
  }
  const waitRes = await session.waitForInFlightJs(waitMs);
  if (waitRes.hadInFlight && !waitRes.settled) {
    throw new Error(
      `Timed out after ${waitMs}ms waiting for an in-flight Computer Use JS call to settle; cached approvals cannot be confirmed revoked while the call is still running.`,
    );
  }
  let second = null;
  if (waitRes.hadInFlight) {
    second = session.invalidateSessionApprovals();
    if (!second.ok) {
      throw second.error;
    }
  }
  return {
    ok: true,
    revoked: Boolean(first.removed || second?.removed),
    hadInFlightJs: waitRes.hadInFlight,
    paths: [...new Set([...(first.paths || []), ...(second?.paths || [])])],
  };
}

export function createDaemonShutdownCoordinator({
  session,
  stopOpFn = handleStopOp,
  onStart = () => {},
  onBeforeExit = () => {},
  exit = (code) => process.exit(code),
  endWaitMs = 2500,
  endTimeoutMs = 4500,
  cleanupWaitMs = 2000,
  retryIntervalMs = 100,
  flushTimeoutMs = 500,
} = {}) {
  let stopPromise = null;
  let shutdownPromise = null;
  const pendingStopFlushes = new Set();

  function ensureStopPromise() {
    if (!stopPromise) {
      try {
        onStart();
      } catch {}
      stopPromise = Promise.resolve().then(() =>
        stopOpFn(session, {
          endWaitMs,
          endTimeoutMs,
          cleanupWaitMs,
          retryIntervalMs,
        }),
      );
      // Set stopping synchronously before any microtask so concurrent ops cannot start new children.
      if (session) session.stopping = true;
    }
    return stopPromise;
  }

  function shutdown(code = 0) {
    if (shutdownPromise) return shutdownPromise;
    const stopP = ensureStopPromise();
    shutdownPromise = (async () => {
      let finalCode = code;
      try {
        const stopRes = await stopP;
        if (!stopRes || stopRes.cleanup?.ok !== true) {
          finalCode = 1;
        }
      } catch {
        finalCode = 1;
      }

      const flushDeadline = Date.now() + Math.max(50, Number(flushTimeoutMs) || 500) + 150;
      while (pendingStopFlushes.size > 0) {
        const remaining = flushDeadline - Date.now();
        if (remaining <= 0) break;
        let timer = null;
        await Promise.race([
          Promise.allSettled([...pendingStopFlushes]),
          new Promise((resolve) => {
            timer = setTimeout(resolve, remaining);
            if (typeof timer.unref === "function") timer.unref();
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
      }

      try {
        onBeforeExit();
      } catch {}
      exit(finalCode);
      return finalCode;
    })();
    return shutdownPromise;
  }

  async function handleStopRequest(writeReplyFn) {
    let resolveFlush;
    const flushPromise = new Promise((resolve) => {
      resolveFlush = resolve;
    });
    pendingStopFlushes.add(flushPromise);
    const stopP = ensureStopPromise();
    let stopRes;
    let stopErr = null;
    let exitCode = 0;
    try {
      try {
        stopRes = await stopP;
        exitCode = stopRes?.cleanup?.ok === true ? 0 : 1;
      } catch (err) {
        stopErr = err;
        exitCode = 1;
      }
      if (typeof writeReplyFn === "function") {
        let flushTimer = null;
        try {
          await Promise.race([
            Promise.resolve().then(() => writeReplyFn({ result: stopRes, error: stopErr })),
            new Promise((resolve) => {
              flushTimer = setTimeout(resolve, Math.max(50, Number(flushTimeoutMs) || 500));
              if (typeof flushTimer.unref === "function") flushTimer.unref();
            }),
          ]);
        } catch {
          // Best-effort reply flush; still proceed to shutdown
        } finally {
          if (flushTimer) clearTimeout(flushTimer);
        }
      }
    } finally {
      pendingStopFlushes.delete(flushPromise);
      resolveFlush();
    }
    void shutdown(exitCode);
    return { result: stopRes, error: stopErr };
  }

  return {
    isStopping: () => Boolean(stopPromise || shutdownPromise),
    handleStopRequest,
    shutdown,
  };
}

function runDaemon() {
  ensureDir(CACHE_DIR);
  ensureAllowlistFile();
  process.env.TMPDIR = resolvePersistentTmpDir();
  try {
    fs.rmSync(SOCKET_PATH, { force: true });
  } catch {}

  const session = new CodexAppServerSession();
  let idleTimer = null;
  let turnIdleTimer = null;

  function clearTurnIdle() {
    if (turnIdleTimer) {
      clearTimeout(turnIdleTimer);
      turnIdleTimer = null;
    }
  }

  function clearAllTimers() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    clearTurnIdle();
  }

  let server = null;
  const shutdownCoordinator = createDaemonShutdownCoordinator({
    session,
    onStart: () => {
      clearAllTimers();
    },
    onBeforeExit: () => {
      try {
        server?.close();
      } catch {}
      try {
        fs.rmSync(SOCKET_PATH, { force: true });
      } catch {}
      try {
        fs.rmSync(PID_PATH, { force: true });
      } catch {}
    },
    exit: (code) => process.exit(code),
  });

  function scheduleTurnIdle() {
    clearTurnIdle();
    if (DEFAULT_TURN_IDLE_SEC > 0 && session.turnActive && !shutdownCoordinator.isStopping()) {
      turnIdleTimer = setTimeout(() => {
        turnIdleTimer = null;
        session.endTurn("Stop").catch(() => {});
      }, DEFAULT_TURN_IDLE_SEC * 1000);
      turnIdleTimer.unref();
    }
  }

  function bumpIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    if (DEFAULT_IDLE_TIMEOUT_SEC > 0 && !shutdownCoordinator.isStopping()) {
      idleTimer = setTimeout(() => {
        void shutdownCoordinator.shutdown(0);
      }, DEFAULT_IDLE_TIMEOUT_SEC * 1000);
      idleTimer.unref();
    }
  }
  bumpIdle();

  server = net.createServer((socket) => {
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
        result = await session.endTurn(req.reason || "Stop", {
          skipCleanup: Boolean(req.skipCleanup),
          ...(req.waitMs !== undefined ? { waitMs: Number(req.waitMs) } : {}),
        });
      } else if (req.op === "reset") {
        clearTurnIdle();
        await session.endTurn("Stop", { waitMs: 2500 });
        result = await session.resetJs();
      } else if (req.op === "invalidate_approvals") {
        result = await handleInvalidateApprovalsOp(session, { waitMs: 1200 });
      } else if (req.op === "stop") {
        clearTurnIdle();
        await shutdownCoordinator.handleStopRequest(({ result: stopRes, error: stopErr }) => {
          if (socket.destroyed) return;
          const payload = stopErr
            ? JSON.stringify({ id, error: stopErr?.message || String(stopErr) }) + "\n"
            : JSON.stringify({ id, result: stopRes }) + "\n";
          return new Promise((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              socket.off("error", finish);
              socket.off("close", finish);
              resolve();
            };
            socket.once("error", finish);
            socket.once("close", finish);
            socket.end(payload, finish);
          });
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

  process.on("SIGTERM", () => void shutdownCoordinator.shutdown(0));
  process.on("SIGINT", () => void shutdownCoordinator.shutdown(0));

  server.listen(SOCKET_PATH, () => {
    try {
      fs.chmodSync(SOCKET_PATH, 0o600);
    } catch {}
    fs.writeFileSync(PID_PATH, String(process.pid), "utf8");
  });
}

// ---------- Daemon Client Helper ----------

function sendToDaemonRaw(payload, timeoutMs = 145000) {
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

export async function waitForDaemonReady(pingFn, { timeoutMs = 8000, intervalMs = 80 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    try {
      await pingFn();
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to start codex-cu-bridge daemon: ${lastErr?.message || "timeout"}`);
}

async function ensureDaemonAndCall(payload, timeoutMs = 145000) {
  try {
    return await sendToDaemonRaw(payload, timeoutMs);
  } catch (err) {
    if (err.code !== "ENOENT" && err.code !== "ECONNREFUSED") {
      throw err;
    }
  }

  ensureDir(CACHE_DIR);
  const daemonTmpDir = resolvePersistentTmpDir();
  const child = spawn(process.execPath, [SELF_PATH, "daemon"], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, TMPDIR: daemonTmpDir },
  });
  child.unref();

  await waitForDaemonReady(() => sendToDaemonRaw({ op: "ping" }, 1500), {
    timeoutMs: 8000,
    intervalMs: 80,
  });
  return await sendToDaemonRaw(payload, timeoutMs);
}

// ---------- macOS Menu Bar AX & UI Release Helpers ----------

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
  "com.microsoft.rdc.macos": ["windows app", "microsoft remote desktop"],
  "com.t3tools.t3code": ["t3 code", "t3 code (nightly)"],
  "com.t3tools.*": ["t3 code", "t3 code (nightly)"],
};

const GENERIC_BUNDLE_SEGMENTS = new Set([
  "macos",
  "app",
  "desktop",
  "client",
  "helper",
  "mac",
  "osx",
  "darwin",
  "gui",
  "pro",
  "lite",
  "beta",
  "nightly",
  "dev",
  "com",
  "org",
  "net",
  "io",
]);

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

function runMenuInspector(args, timeoutMs = 15000) {
  const bin = ensureMenuInspectorBin();
  const out = execFileSync(bin, args, { encoding: "utf8", timeout: timeoutMs });
  return JSON.parse(out.trim());
}

function getNativeSkyMenuState(timeoutMs = 4000) {
  if (process.platform !== "darwin") return null;
  try {
    return runMenuInspector(["state"], timeoutMs);
  } catch {
    return null;
  }
}

function releaseViaAxMenu({ targets = [], all = false, waitMs = 2500 } = {}) {
  if (process.platform !== "darwin") {
    return { ok: false, reason: "non_darwin", method: "ax_menu_press" };
  }
  const args = ["stop", "--wait-ms", String(Math.max(0, Math.round(Number(waitMs) || 2500)))];
  if (all || !Array.isArray(targets) || targets.length === 0) {
    args.push("--all");
  } else {
    for (const t of targets) {
      const s = String(t || "").trim();
      if (s) args.push("--target", s);
    }
  }
  try {
    return runMenuInspector(args, Math.max(4000, (Number(waitMs) || 2500) + 4000));
  } catch (err) {
    return {
      ok: false,
      reason: "inspector_error",
      method: "ax_menu_press",
      error: err?.message || String(err),
    };
  }
}

export function evaluateEndTurnCleanup({
  platform = process.platform,
  hadActiveTurn = false,
  cuaReplEnded = false,
  touchedApps = [],
  axRelease = null,
  menuState = null,
  skipCleanup = false,
} = {}) {
  const touchedCount = Array.isArray(touchedApps) ? touchedApps.length : 0;

  if (skipCleanup) {
    return {
      ended: Boolean(hadActiveTurn && cuaReplEnded),
      pinkDotCleared: null,
      method: "skipped",
      reason: hadActiveTurn ? undefined : "no_active_turn",
      released: [],
      remainingActiveApps: [],
      softwareCursorOnScreen: null,
    };
  }

  if (platform !== "darwin") {
    return {
      ended: Boolean(hadActiveTurn && cuaReplEnded),
      pinkDotCleared: true,
      method: "non_darwin",
      reason: hadActiveTurn ? undefined : "no_active_turn",
      released: [],
      remainingActiveApps: [],
      softwareCursorOnScreen: null,
    };
  }

  if (touchedCount === 0) {
    const remainingActiveApps = Array.isArray(menuState?.activeApps) ? menuState.activeApps : [];
    const softwareCursorOnScreen =
      typeof menuState?.softwareCursorOnScreen === "number" ? menuState.softwareCursorOnScreen : null;
    return {
      ended: Boolean(hadActiveTurn && cuaReplEnded),
      pinkDotCleared: true,
      method: "noop",
      reason: hadActiveTurn ? undefined : "no_active_turn",
      released: [],
      remainingActiveApps,
      softwareCursorOnScreen,
    };
  }

  const released = Array.isArray(axRelease?.released) ? axRelease.released : [];
  const remainingActiveApps = Array.isArray(axRelease?.remaining) ? axRelease.remaining : [];
  const softwareCursorOnScreen =
    typeof axRelease?.softwareCursorOnScreen === "number" ? axRelease.softwareCursorOnScreen : null;

  if (axRelease?.ok === true) {
    const method = axRelease.alreadyClean ? "already_clean" : "ax_menu_press";
    const clearedAny = released.length > 0;
    return {
      ended: hadActiveTurn ? Boolean(cuaReplEnded || clearedAny || axRelease.alreadyClean) : clearedAny,
      pinkDotCleared: true,
      method,
      reason: !hadActiveTurn && !clearedAny ? "no_active_turn" : undefined,
      released,
      remainingActiveApps,
      softwareCursorOnScreen: softwareCursorOnScreen ?? 0,
    };
  }

  const failReason = axRelease?.reason || "pink_dot_unverified";
  const hint =
    failReason === "ax_not_trusted"
      ? "Host process lacks macOS Accessibility permission for silent menu-bar release. Call 'codex-cu-bridge release' (or grant Accessibility permission to the host app)."
      : "Could not verify macOS menu bar pink-dot dismissal. Call 'codex-cu-bridge release --all' to dismiss active Computer Use sessions.";

  return {
    ended: false,
    pinkDotCleared: false,
    method: failReason,
    reason: failReason,
    released,
    remainingActiveApps,
    softwareCursorOnScreen,
    hint,
  };
}

function requireDeviceOwnerAuth(reason) {
  if (process.platform !== "darwin") {
    throw new Error("Touch ID / device owner authentication is only supported on macOS.");
  }
  const bin = ensureMenuInspectorBin();
  const res = spawnSync(bin, ["auth", reason], { encoding: "utf8", timeout: 120000 });
  let parsed = null;
  try {
    parsed = JSON.parse((res.stdout || "").trim() || "{}");
  } catch {}
  if (res.status === 0 && parsed?.ok === true) {
    return true;
  }
  const detail =
    parsed?.error ||
    (res.stderr || res.stdout || res.error?.message || "Owner authentication cancelled or failed").trim();
  throw new Error(`Owner authentication required: ${detail}`);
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
  const nativeState = getNativeSkyMenuState(2500);
  if (typeof nativeState?.softwareCursorOnScreen === "number") {
    return nativeState.softwareCursorOnScreen;
  }
  try {
    const res = cuaDriverCall("list_windows", { app: "ChatGPT Computer Use" });
    return (res.windows || []).filter((w) => w.title === "Software Cursor" && w.is_on_screen).length;
  } catch {
    return null;
  }
}

export function expandTargetTokens(target) {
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
    if (last && last.length >= 3 && !GENERIC_BUNDLE_SEGMENTS.has(last)) {
      tokens.add(last);
    }
  }
  return [...tokens];
}

export function matchesReleaseTarget(menuAppLabel, targetList) {
  if (!targetList || targetList.length === 0) return true;
  const label = String(menuAppLabel || "").trim().toLowerCase();
  if (!label) return false;
  for (const target of targetList) {
    for (const token of expandTargetTokens(target)) {
      if (label === token) return true;
      if (token.length >= 2 && label.length >= 2 && (label.includes(token) || token.includes(label))) {
        return true;
      }
    }
  }
  return false;
}

export function parseStopUsingLabel(text) {
  const s = String(text || "").trim();
  const en = /Stop\s+Using\s+(.+)$/iu.exec(s);
  if (en && en[1]) return en[1].trim();
  const zh = /停止使用\s*(.+)$/u.exec(s);
  if (zh && zh[1]) return zh[1].trim();
  return null;
}

async function releaseViaCuaDriverUi({ targets = [], dryRun = false, debug = false, endRes = null } = {}) {
  let icon = runMenuInspector(["icon"]);
  if (!icon?.found) {
    throw new Error("Could not locate OpenAI (com.openai.codex) menu bar icon.");
  }

  if (!isExecutableAvailable(resolveCuaDriverBin())) {
    return {
      ok: false,
      reason: "cua_driver_not_installed",
      hint: "Silent AX menu-bar release was unavailable (grant macOS Accessibility permission to the host app) and optional cua-driver UI fallback is not installed.",
      softwareCursorOnScreen: getSoftwareCursorOnScreenCount(),
      ...(endRes ? { endResult: endRes } : {}),
    };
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
      const subCropX = Math.max(0, Math.round(iconX - 420 * scaleX));
      const subCropY = Math.round(24 * scaleY);
      const subCropW = Math.min(Math.round(1560 * scaleX), stSub.screenshot_width - subCropX);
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
      let cuRow = (menuOcr.items || []).find((it) =>
        /Computer\s*Use|使用电脑|电脑控制/iu.test(String(it.text || "")),
      );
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
        cuRow = (menuOcr.items || []).find((it) =>
          /Computer\s*Use|使用电脑|电脑控制/iu.test(String(it.text || "")),
        );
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

  const swAfter = getSoftwareCursorOnScreenCount();
  const targetsStillPresent = remaining.filter((appLabel) => matchesReleaseTarget(appLabel, targets));
  const ok = targetsStillPresent.length === 0 && (remaining.length > 0 || swAfter === 0 || swAfter === null);

  return {
    ok,
    method: alreadyClean ? "already_clean" : "cua_driver_ui",
    alreadyClean,
    targets: targets.length > 0 ? targets : ["*"],
    released,
    remaining,
    softwareCursorOnScreen: swAfter,
    ...(endRes ? { endResult: endRes } : {}),
  };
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
      // Drain in-flight JS and advance turnSeq without running cleanup twice;
      // releaseComputerUse itself performs the targeted AX/UI release below.
      endRes = await sendToDaemonRaw({ op: "end", reason: "Stop", skipCleanup: true }, 8000);
      if (Array.isArray(endRes?.touchedApps) && endRes.touchedApps.length > 0) {
        touched = endRes.touchedApps;
      }
    } catch {
      endRes = { ended: false, reason: "daemon_not_running" };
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

  if (dryRun && !forceUi) {
    const state = getNativeSkyMenuState(4000);
    if (state?.axTrusted && state?.menuAccessible) {
      const activeApps = Array.isArray(state.activeApps) ? state.activeApps : [];
      return {
        ok: true,
        dryRun: true,
        method: "ax_menu_inspect",
        targets: targets.length > 0 ? targets : ["*"],
        activeApps,
        matchingApps: activeApps.filter((a) => matchesReleaseTarget(a, targets)),
        softwareCursorOnScreen: state.softwareCursorOnScreen ?? 0,
      };
    }
  }

  let axRes = null;
  if (!dryRun && !forceUi) {
    axRes = releaseViaAxMenu({
      targets,
      all: all || targets.length === 0,
      waitMs: 2500,
    });
    if (axRes?.ok) {
      return {
        ok: true,
        method: axRes.alreadyClean ? "already_clean" : "ax_menu_press",
        alreadyClean: Boolean(axRes.alreadyClean),
        targets: targets.length > 0 ? targets : ["*"],
        released: axRes.released || [],
        remaining: axRes.remaining || [],
        softwareCursorOnScreen: axRes.softwareCursorOnScreen ?? 0,
        elapsedMs: axRes.elapsedMs ?? null,
        ...(endRes ? { endResult: endRes } : {}),
      };
    }
  }

  const uiRes = await releaseViaCuaDriverUi({ targets, dryRun, debug, endRes });
  return axRes ? { ...uiRes, axAttempt: axRes } : uiRes;
}

async function runEndTurnWithFallback({ reason = "Stop", allowUiFallback = true, timeoutMs = 10000 } = {}) {
  let res;
  try {
    res = await sendToDaemonRaw({ op: "end", reason }, timeoutMs);
  } catch {
    const state = getNativeSkyMenuState(2500);
    const remainingActiveApps = Array.isArray(state?.activeApps) ? state.activeApps : [];
    const softwareCursorOnScreen =
      typeof state?.softwareCursorOnScreen === "number" ? state.softwareCursorOnScreen : null;
    const isActive = Boolean(state?.isActive);
    return {
      ended: false,
      pinkDotCleared: !isActive,
      method: isActive ? "lingering_session" : "already_clean",
      reason: "daemon_not_running",
      released: [],
      remainingActiveApps,
      softwareCursorOnScreen,
      ...(isActive
        ? {
            hint: "Bridge daemon is stopped, but active Computer Use session(s) remain in the OpenAI menu bar. Run 'codex-cu-bridge release --all' to dismiss them.",
          }
        : {}),
    };
  }

  if (process.platform === "darwin" && res?.pinkDotCleared === false) {
    const touched = Array.isArray(res?.touchedApps) ? res.touchedApps : [];
    const targets = touched.flatMap((t) => [t.appId, t.appName].filter(Boolean));
    if (targets.length > 0) {
      // Retry silent AX release from the caller process (in case daemon and caller run under different TCC hosts).
      const callerAx = releaseViaAxMenu({ targets, all: false, waitMs: 2500 });
      res.callerAxRelease = callerAx;
      if (callerAx?.ok) {
        res.pinkDotCleared = true;
        res.ended = Boolean(res.cuaReplEnded || (callerAx.released?.length ?? 0) > 0 || callerAx.alreadyClean);
        res.method = callerAx.alreadyClean ? "already_clean" : "ax_menu_press";
        res.released = callerAx.released || [];
        res.remainingActiveApps = callerAx.remaining || [];
        res.softwareCursorOnScreen = callerAx.softwareCursorOnScreen ?? 0;
        delete res.hint;
        delete res.reason;
        return res;
      }

      // Optional cua-driver UI fallback when caller & daemon both lack Accessibility permission.
      if (allowUiFallback && isExecutableAvailable(resolveCuaDriverBin())) {
        try {
          const uiRes = await releaseViaCuaDriverUi({ targets, dryRun: false });
          res.uiFallback = uiRes;
          if (uiRes?.ok) {
            res.pinkDotCleared = true;
            res.ended = Boolean(res.cuaReplEnded || (uiRes.released?.length ?? 0) > 0 || uiRes.alreadyClean);
            res.method = uiRes.method;
            res.released = uiRes.released || [];
            res.remainingActiveApps = uiRes.remaining || [];
            res.softwareCursorOnScreen = uiRes.softwareCursorOnScreen ?? 0;
            delete res.hint;
            delete res.reason;
          }
        } catch (err) {
          res.uiFallback = { ok: false, error: err?.message || String(err) };
        }
      }
    }
  }

  return res;
}

// ---------- Diagnostics & Lifecycle Hooks ----------

async function runDoctor() {
  const platform = {
    os: process.platform,
    release: os.release(),
    arch: process.arch,
    nodeVersion: process.version,
    ok: process.platform === "darwin",
  };

  const chatGptApps = discoverChatGptApps().map((appPath) => ({
    path: appPath,
    version: readPlistValue(appPath, "CFBundleShortVersionString"),
  }));

  const codexPath = resolveCodexBinary();
  const codexExists = isExecutableAvailable(codexPath);
  let codexVersion = null;
  if (codexExists) {
    try {
      const v = spawnSync(codexPath, ["--version"], { encoding: "utf8", timeout: 4000 });
      if (v.status === 0) codexVersion = (v.stdout || "").trim() || null;
    } catch {}
  }
  const codexSignature = codexExists && codexPath.includes(path.sep) ? verifyOpenAiSignature(codexPath) : null;

  const cuaCfg = resolveOfficialCuaReplConfig();
  const nodeReplSig = cuaCfg?.nodeReplPath ? verifyOpenAiSignature(cuaCfg.nodeReplPath) : null;
  const nodeBinPath = cuaCfg?.server?.env?.NODE_REPL_NODE_PATH || null;
  const nodeBinSig = nodeBinPath ? verifyOpenAiSignature(nodeBinPath) : null;

  const skyAppPath =
    cuaCfg?.server?.env?.SKY_CUA_SERVICE_PATH ||
    path.join(AMBIENT_CODEX_HOME, "computer-use", "Codex Computer Use.app");
  const skyServiceBinPath = path.join(skyAppPath, "Contents", "MacOS", "SkyComputerUseService");
  const skyExists = fs.existsSync(skyServiceBinPath);
  const skySig = skyExists ? verifyOpenAiSignature(skyServiceBinPath) : null;
  let skyRunning = false;
  if (process.platform === "darwin") {
    try {
      skyRunning =
        spawnSync("/usr/bin/pgrep", ["-f", "MacOS/SkyComputerUseService"], {
          encoding: "utf8",
          timeout: 2000,
        }).status === 0;
    } catch {}
  }
  const skySocketPath = path.join(
    HOME,
    "Library",
    "Group Containers",
    "2DC432GLL2.com.openai.sky.CUAService",
    "IPC",
    "computeruse.sock",
  );
  const skySocketExists = fs.existsSync(skySocketPath);

  const skyCmd = resolveSkyTurnEndedCommand();
  const skyClientExists = Boolean(skyCmd && fs.existsSync(skyCmd.bin));
  const swiftcAvailable = process.platform === "darwin" ? isExecutableAvailable("swiftc") : false;
  const menuInspectorSrcExists = fs.existsSync(INSPECTOR_SRC_PATH);
  let menuInspectorFresh = false;
  try {
    fs.accessSync(INSPECTOR_BIN_PATH, fs.constants.X_OK);
    menuInspectorFresh =
      !menuInspectorSrcExists ||
      fs.statSync(INSPECTOR_BIN_PATH).mtimeMs >= fs.statSync(INSPECTOR_SRC_PATH).mtimeMs;
  } catch {}
  const cuaDriverPath = resolveCuaDriverBin();
  const cuaDriverAvailable = isExecutableAvailable(cuaDriverPath);
  const menuState = menuInspectorFresh ? getNativeSkyMenuState(2500) : null;

  const policy = loadAllowlist();
  let daemon = { running: false };
  try {
    const st = await sendToDaemonRaw({ op: "status", ensure: false }, 1500);
    daemon = { running: true, ...st };
  } catch {}

  const recommendations = [];
  if (!platform.ok) recommendations.push("codex-cu-bridge requires macOS (darwin).");
  if (!codexExists) {
    recommendations.push("Install Codex CLI (`codex`) or the ChatGPT macOS desktop app.");
  }
  if (!cuaCfg) {
    recommendations.push(
      "Unified Computer Use .mcp.json not found; daemon falls back to ambient CODEX_HOME. Open ChatGPT macOS once with Computer Use enabled to unlock isolated mode.",
    );
  }
  if (nodeReplSig && !nodeReplSig.ok) {
    recommendations.push(`node_repl signature verification failed: ${nodeReplSig.error}`);
  }
  if (nodeBinSig && !nodeBinSig.ok) {
    recommendations.push(`cua_node Node binary signature verification failed: ${nodeBinSig.error}`);
  }
  if (!skyExists) {
    recommendations.push("Codex Computer Use.app not found; enable Computer Use once inside ChatGPT/Codex desktop.");
  } else if (skySig && !skySig.ok) {
    recommendations.push(`SkyComputerUseService signature verification failed: ${skySig.error}`);
  }
  if (daemon.running && daemon.version !== VERSION) {
    recommendations.push(
      `Running daemon version (${daemon.version}) differs from CLI (${VERSION}); run 'codex-cu-bridge stop' to restart it.`,
    );
  }
  if (!menuInspectorFresh && swiftcAvailable) {
    recommendations.push("Native menu/Touch ID helper needs compilation; run './install.sh' or 'codex-cu-bridge release --dry-run'.");
  }
  if (menuState && menuState.axTrusted === false) {
    recommendations.push(
      "Host process lacks macOS Accessibility permission; grant Accessibility to enable silent background pink-dot release (otherwise 'release' falls back to cua-driver).",
    );
  }
  if (!cuaDriverAvailable) {
    recommendations.push("Optional cua-driver not detected (only needed as UI fallback when the host lacks macOS Accessibility permission).");
  }

  const healthy = Boolean(
    platform.ok &&
      codexExists &&
      skyExists &&
      (!cuaCfg || (nodeReplSig?.ok !== false && nodeBinSig?.ok !== false)) &&
      skySig?.ok !== false,
  );

  return {
    version: VERSION,
    healthy,
    platform,
    chatGptApps,
    codexCli: {
      path: codexPath,
      exists: codexExists,
      version: codexVersion,
      signature: codexSignature,
    },
    officialCuaRepl: {
      found: Boolean(cuaCfg),
      configPath: cuaCfg?.configPath || null,
      nodeReplPath: cuaCfg?.nodeReplPath || null,
      signature: nodeReplSig,
      nodeSignature: nodeBinSig,
      isolationReady: Boolean(cuaCfg),
    },
    skyService: {
      appPath: skyAppPath,
      serviceBinPath: skyServiceBinPath,
      exists: skyExists,
      signature: skySig,
      running: skyRunning,
      socketPath: skySocketPath,
      socketExists: skySocketExists,
    },
    cleanup: {
      skyClientBin: skyCmd?.bin || DEFAULT_SKY_CLIENT_BIN,
      skyClientExists,
      swiftcAvailable,
      menuInspectorBin: INSPECTOR_BIN_PATH,
      menuInspectorFresh,
      axTrusted: menuState?.axTrusted ?? null,
      menuAccessible: menuState?.menuAccessible ?? null,
      activeApps: menuState?.activeApps ?? [],
      softwareCursorOnScreen: menuState?.softwareCursorOnScreen ?? null,
      cuaDriverPath,
      cuaDriverAvailable,
    },
    policy: {
      path: ALLOWLIST_PATH,
      mode: policy.mode,
      requireOwnerAuth: policy.requireOwnerAuth,
      allowedCount: policy.allowedApps.length,
      deniedCount: policy.deniedApps.length,
    },
    daemon,
    recommendations,
  };
}

function formatDoctorHuman(report) {
  const lines = [
    `codex-cu-bridge v${report.version} doctor — ${report.healthy ? "HEALTHY" : "DEGRADED"}`,
    `Platform:       ${report.platform.os} ${report.platform.arch} (Node ${report.platform.nodeVersion})`,
    `ChatGPT Apps:   ${report.chatGptApps.length > 0 ? report.chatGptApps.map((a) => `${a.path} (${a.version || "unknown"})`).join(", ") : "none found"}`,
    `Codex CLI:      ${report.codexCli.exists ? `${report.codexCli.path} (${report.codexCli.version || "unknown"})` : `missing (${report.codexCli.path})`}`,
    `cua_repl:       ${report.officialCuaRepl.found ? `${report.officialCuaRepl.configPath} [isolated ready, sig=${report.officialCuaRepl.signature?.ok ? "ok" : "fail"}]` : "not found (ambient fallback)"}`,
    `Sky Service:    ${report.skyService.exists ? `present [sig=${report.skyService.signature?.ok ? "ok" : "fail"}, running=${report.skyService.running}, sock=${report.skyService.socketExists}]` : `missing (${report.skyService.serviceBinPath})`}`,
    `Cleanup:        axTrusted=${report.cleanup.axTrusted}, inspector=${report.cleanup.menuInspectorFresh}, activeApps=${(report.cleanup.activeApps || []).length}, swCursor=${report.cleanup.softwareCursorOnScreen}, cua-driver=${report.cleanup.cuaDriverAvailable}`,
    `Allowlist:      mode=${report.policy.mode}, requireOwnerAuth=${report.policy.requireOwnerAuth}, allowed=${report.policy.allowedCount}, denied=${report.policy.deniedCount}`,
    `Daemon:         ${report.daemon.running ? `running (pid=${report.daemon.daemonPid}, mode=${report.daemon.isolationMode || "unknown"}, alive=${report.daemon.alive})` : "stopped"}`,
  ];
  if (report.recommendations.length > 0) {
    lines.push("Recommendations:");
    for (const r of report.recommendations) {
      lines.push(`  - ${r}`);
    }
  }
  return lines.join("\n");
}

async function readStdinWithTimeout(timeoutMs = 250) {
  if (process.stdin.isTTY) return "";
  return new Promise((resolve) => {
    const chunks = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      process.stdin.removeListener("error", onEnd);
      try {
        process.stdin.pause();
      } catch {}
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (c) => chunks.push(c);
    const onEnd = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onEnd);
    process.stdin.resume();
  });
}

async function handleHookCommand(sub = "stop") {
  const raw = await readStdinWithTimeout(250);
  let payload = {};
  if (raw.trim()) {
    try {
      payload = JSON.parse(raw);
    } catch {}
  }
  if ((sub || "stop") === "stop" && fs.existsSync(SOCKET_PATH)) {
    const term = String(payload?.terminationReason || payload?.hook_event_name || "");
    const reason = /USER_CANCELED|Interrupt/iu.test(term) ? "Interrupt" : "Stop";
    try {
      await runEndTurnWithFallback({ reason, allowUiFallback: false, timeoutMs: 3800 });
    } catch {}
  }
  process.stdout.write("{}\n");
}

// ---------- Stdio MCP Server ----------

export function resolveMcpJsParams(args = {}) {
  return {
    code: args.code,
    title: args.title,
    includeDocs: Boolean(args.include_docs),
    saveImagesOnly: args.save_images_only !== false,
    fullOutput: Boolean(args.full_output),
    timeoutMs: Number(args.timeout_ms || 120000),
  };
}

const MCP_INSTRUCTIONS = `codex-cu: Bridge to macOS Codex Sky Computer Use (cua_repl) via codex app-server (zero Codex LLM tokens).

Workflow (minimize round trips — batch multiple actions into ONE \`js\` call!):
1. Discover running apps: \`const apps = await cua.listApps({emit:false}); nodeRepl.write(JSON.stringify(apps.filter(a=>a.isRunning).map(a=>({name:a.displayName,id:a.id}))));\`
2. Bind an app (persists across calls): \`var app = await cua.getApp("Finder");\` (accepts display name or bundle ID; automatically emits initial AX tree).
3. Built-in helpers on \`globalThis.cuaExt\`:
   - \`cuaExt.queryAX(ax, "Save|Cancel")\` filters large AX trees in JS while preserving parent hierarchy and original element indices.
   - \`cuaExt.findIndex(ax, "ID: OKButton")\` returns the integer index or \`null\`.
   - \`await cuaExt.waitFor(app, "ID: PathTextField", { timeoutMs: 2500, intervalMs: 150 })\` polls every 150 ms for async sheet/window controls and returns \`{ found, index, ax }\` immediately on match.
   - \`await cuaExt.typeSafe(app, "混合文本\\nNext\\t🚀")\` sends ASCII via \`typeText\`, non-ASCII via \`paste\`, and \`\\n\`/\`\\t\` via \`pressKey\`.
4. Batch actions + observation in ONE \`js\` call:
   - \`await app.click(idxOrXY)\`, \`await app.setValue(idx, val)\`, \`await app.typeText(txt)\`, \`await app.paste(txt)\`, \`await app.pressKey("Return"|"super+c")\`, \`await app.scroll(idxOrXY, "down", 1)\`, \`await app.performSecondaryAction(idx, action)\`
   - \`getAXState()\` and \`getScreenshot()\` already include internal UI settle waits: do NOT add blind \`setTimeout\` sleeps after ordinary clicks; use \`cuaExt.waitFor\` or \`cuaExt.wait(350)\` only for AppKit document/sheet transitions.
   - End with \`await app.getAXState()\` (diffed AX tree) or \`await app.getScreenshot()\` (saves PNG/JPG to disk by default via \`save_images_only: true\`; pass \`save_images_only: false\` only when inline base64 images are explicitly needed).
5. Use \`var\` (not \`let\`/\`const\`) for bindings you want to reuse across calls, or \`globalThis.app = ...\`.
6. Apps not in ~/.config/codex-cu-bridge/allowlist.json are cancelled with [APPROVAL_REQUIRED]; ask the user before adding them via CLI \`codex-cu-bridge allow add "<bundleId>"\`.
7. When finished with desktop actions, call \`end_turn\` (or CLI \`codex-cu-bridge end\`) to silently dismiss the macOS menu bar pink dot and Software Cursor for apps touched by this session (keeps JS bindings warm). Verify \`pinkDotCleared: true\`; if \`pinkDotCleared\` is \`false\` (e.g., host lacks macOS Accessibility permission or daemon exited), call \`release\` (\`all: true\` if needed).`;

const MCP_TOOLS = [
  {
    name: "js",
    description:
      "Execute JavaScript in the persistent Codex Sky Computer Use runtime (cua_repl). Batch discovery, multiple UI actions, loops, and final getAXState() into ONE call. `globalThis.cuaExt` provides `queryAX`, `findIndex`, `typeSafe`, `wait`, and `waitFor`. Screenshots save to disk by default (`save_images_only: true`). State persists across calls (use `var` or `globalThis`).",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "JavaScript snippet using `cua`, `cuaExt`, bound `app` objects, `nodeRepl.write(...)`, and `await nodeRepl.emitImage(...)`.",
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
          description: "Save emitted screenshots to disk and return file paths instead of inline base64 images (default true to keep LLM context compact; pass false only when inline base64 image output is explicitly needed).",
        },
        full_output: {
          type: "boolean",
          description: "Disable automatic >32KB/800-line text spill-to-disk truncation (default false).",
        },
        timeout_ms: {
          type: "integer",
          description: "Execution timeout in ms (default 120000).",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "end_turn",
    description:
      "End the active Computer Use turn (cua_repl.turn_ended) and silently dismiss the macOS menu bar pink dot & Software Cursor for apps touched by this session via AXExtrasMenuBar (falls back to cua-driver if needed; preserves JS bindings). Returns verified `pinkDotCleared` and `softwareCursorOnScreen` state.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "release",
    description:
      "Dismiss Codex Computer Use's macOS menu bar pink dot and Software Cursor overlay. Uses silent macOS AXExtrasMenuBar AXPress first (zero mouse movement, works in any Accessibility-trusted host), falling back to cua-driver menu click only when Accessibility is unavailable.",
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
  {
    name: "doctor",
    description:
      "Run environment diagnostics (ChatGPT discovery, Codex CLI, OpenAI codesign Team ID verification, Sky service, cleanup helpers, and allowlist policy).",
    inputSchema: {
      type: "object",
      properties: {},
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
          const jsParams = resolveMcpJsParams(args);
          if (typeof jsParams.code !== "string" || !jsParams.code.trim()) {
            throw new Error("Missing required string parameter `code`.");
          }
          const res = await ensureDaemonAndCall(
            {
              op: "js",
              params: jsParams,
            },
            Math.max(5000, jsParams.timeoutMs) + 25000,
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
          const res = await runEndTurnWithFallback({ reason: "Stop", allowUiFallback: true, timeoutMs: 10000 });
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
        } else if (name === "doctor") {
          const report = await runDoctor();
          reply({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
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
    --full-output                           Disable >32KB/800-line text spill-to-disk truncation
    --json                                  Emit raw JSON result including timing metadata
  codex-cu-bridge end [--no-ui-fallback]    End active turn and silently dismiss macOS pink dot & Software Cursor for touched apps
  codex-cu-bridge release [app...]          Dismiss macOS CU pink dot & Software Cursor (silent AX press first, cua-driver fallback when needed)
    --all                                   Release all active Stop Using entries (default: apps touched by this session)
    --touched-only                          Only release apps touched by this session; do nothing if none recorded
    --dry-run                               List active Stop Using items without clicking
    --force-ui                              Skip Sky notify short-circuit and verify/release via OpenAI menu bar
  codex-cu-bridge reset                     Reset persistent JS bindings in cua_repl
  codex-cu-bridge status [--start]          Show daemon, codex app-server, and allowlist status
  codex-cu-bridge doctor [--json]           Verify ChatGPT, Codex CLI, OpenAI codesign, Sky service, and cleanup tools
  codex-cu-bridge docs                      Print cached cua_repl API documentation
  codex-cu-bridge hook [stop]               Host Stop hook handler (ends active CU turn silently and prints {})
  codex-cu-bridge allow list                Show current App allowlist policy
  codex-cu-bridge allow add <app> [--auth]  Allow an App (bundle ID, display name, or glob like com.t3tools.*)
  codex-cu-bridge allow remove <app>        Remove an App from allowedApps
  codex-cu-bridge allow deny <app>          Add an App to deniedApps (always blocked)
  codex-cu-bridge allow undeny <app>        Remove an App from deniedApps
  codex-cu-bridge allow mode <mode>         Set mode: allowlist | ask | allow-all
  codex-cu-bridge allow auth [status|on|off]
                                            Inspect or toggle Touch ID / password protection for allowlist edits
  codex-cu-bridge stop                      End CU turn and stop background bridge daemon`);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export async function syncDaemonAllowlistRevocation({
  sendFn = sendToDaemonRaw,
  socketPath = SOCKET_PATH,
} = {}) {
  if (!fs.existsSync(socketPath)) {
    return { synced: false, reason: "daemon_not_running" };
  }
  try {
    const res = await sendFn({ op: "invalidate_approvals" }, 4000);
    if (!res || res.ok !== true) {
      throw new Error(res?.error || "Daemon did not confirm session approval revocation.");
    }
    return { synced: true, ...res };
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ECONNREFUSED") {
      return { synced: false, reason: "daemon_not_running" };
    }
    throw new Error(
      `Saved ${ALLOWLIST_PATH}, but failed to revoke cached session approvals in running daemon: ${err?.message || String(err)}. Run 'codex-cu-bridge stop' to ensure revocation.`,
    );
  }
}

export async function runStopCli({
  sendFn = sendToDaemonRaw,
  releaseFn = releaseViaAxMenu,
} = {}) {
  let res;
  try {
    res = await sendFn({ op: "stop" }, 10000);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ECONNREFUSED") {
      return { stopped: false, running: false, message: "codex-cu-bridge daemon is not running." };
    }
    throw new Error(`Failed to stop codex-cu-bridge daemon cleanly: ${err?.message || String(err)}`);
  }
  const te = res?.turnEnded;
  if (te?.pinkDotCleared === false && Array.isArray(te?.touchedApps) && te.touchedApps.length > 0) {
    const targets = te.touchedApps.flatMap((t) => [t.appId, t.appName].filter(Boolean));
    releaseFn({ targets, all: false, waitMs: 2500 });
  }
  if (!res || typeof res.cleanup !== "object" || res.cleanup === null || typeof res.cleanup.ok !== "boolean") {
    throw new Error(
      "Stopped codex-cu-bridge daemon, but session approval cleanup is unverified (legacy or unexpected daemon stop response). Verify no stale session approval files remain under ~/.codex/computer-use/sessions/ or ~/.cache/codex-cu-bridge/codex-home/computer-use/sessions/.",
    );
  }
  if (res.cleanup.ok !== true) {
    const pathsSuffix =
      Array.isArray(res.cleanup.remainingApprovalPaths) && res.cleanup.remainingApprovalPaths.length > 0
        ? ` Remaining approval file(s): ${res.cleanup.remainingApprovalPaths.join(", ")}.`
        : "";
    throw new Error(
      `Stopped codex-cu-bridge daemon, but session approval cleanup failed: ${res.cleanup.error || "unknown error"}.${pathsSuffix}`,
    );
  }
  return { stopped: true, running: true, message: "Stopped codex-cu-bridge daemon.", result: res };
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
  if (cmd === "doctor") {
    const asJson = rest.includes("--json");
    const report = await runDoctor();
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorHuman(report));
    }
    return;
  }
  if (cmd === "hook") {
    await handleHookCommand(rest[0] || "stop");
    return;
  }

  if (cmd === "allow") {
    const forceAuth = rest.includes("--auth");
    const args = rest.filter((a) => a !== "--auth");
    const [sub, value] = args;
    const policy = loadAllowlist();
    if (!sub || sub === "list") {
      console.log(JSON.stringify({ path: ALLOWLIST_PATH, ...policy }, null, 2));
      return;
    }
    if (sub === "auth") {
      const action = (value || "status").toLowerCase();
      if (action === "status") {
        console.log(JSON.stringify({ requireOwnerAuth: policy.requireOwnerAuth, allowlistPath: ALLOWLIST_PATH }, null, 2));
        return;
      }
      if (action === "on" || action === "off") {
        const enable = action === "on";
        requireDeviceOwnerAuth(
          `${enable ? "Enable" : "Disable"} Touch ID protection for codex-cu-bridge allowlist`,
        );
        policy.requireOwnerAuth = enable;
        saveAllowlist(policy);
        console.log(`Set requireOwnerAuth=${enable} (${ALLOWLIST_PATH})`);
        return;
      }
      console.error("Invalid allow auth subcommand. Use: status | on | off");
      process.exit(1);
    }

    const maybeRequireAuth = (actionDesc) => {
      if (policy.requireOwnerAuth || forceAuth) {
        requireDeviceOwnerAuth(actionDesc);
      }
    };

    if (sub === "add" && value) {
      maybeRequireAuth(`Allow "${value}" in codex-cu-bridge Computer Use allowlist`);
      if (!policy.allowedApps.includes(value)) policy.allowedApps.push(value);
      policy.deniedApps = policy.deniedApps.filter((x) => x.toLowerCase() !== value.toLowerCase());
      saveAllowlist(policy);
      await syncDaemonAllowlistRevocation();
      console.log(`Added "${value}" to allowedApps (${ALLOWLIST_PATH})`);
      return;
    }
    if (sub === "remove" && value) {
      maybeRequireAuth(`Remove "${value}" from codex-cu-bridge Computer Use allowlist`);
      policy.allowedApps = policy.allowedApps.filter((x) => x.toLowerCase() !== value.toLowerCase());
      saveAllowlist(policy);
      await syncDaemonAllowlistRevocation();
      console.log(`Removed "${value}" from allowedApps (${ALLOWLIST_PATH})`);
      return;
    }
    if (sub === "deny" && value) {
      maybeRequireAuth(`Deny "${value}" in codex-cu-bridge Computer Use allowlist`);
      if (!policy.deniedApps.includes(value)) policy.deniedApps.push(value);
      policy.allowedApps = policy.allowedApps.filter((x) => x.toLowerCase() !== value.toLowerCase());
      saveAllowlist(policy);
      await syncDaemonAllowlistRevocation();
      console.log(`Added "${value}" to deniedApps (${ALLOWLIST_PATH})`);
      return;
    }
    if (sub === "undeny" && value) {
      maybeRequireAuth(`Undeny "${value}" in codex-cu-bridge Computer Use allowlist`);
      policy.deniedApps = policy.deniedApps.filter((x) => x.toLowerCase() !== value.toLowerCase());
      saveAllowlist(policy);
      await syncDaemonAllowlistRevocation();
      console.log(`Removed "${value}" from deniedApps (${ALLOWLIST_PATH})`);
      return;
    }
    if (sub === "mode" && ["allowlist", "ask", "allow-all"].includes(value)) {
      maybeRequireAuth(`Set codex-cu-bridge allowlist mode to "${value}"`);
      policy.mode = value;
      saveAllowlist(policy);
      await syncDaemonAllowlistRevocation();
      console.log(`Set allowlist mode to "${value}" (${ALLOWLIST_PATH})`);
      return;
    }
    console.error("Invalid allow subcommand. Run `codex-cu-bridge --help`.");
    process.exit(1);
  }

  if (cmd === "end") {
    const noUiFallback = rest.includes("--no-ui-fallback");
    const res = await runEndTurnWithFallback({
      reason: "Stop",
      allowUiFallback: !noUiFallback,
      timeoutMs: 10000,
    });
    console.log(JSON.stringify(res));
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
    const stopRes = await runStopCli();
    console.log(stopRes.message);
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
    let fullOutput = false;
    let asJson = false;
    let timeoutMs = 120000;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--file" && rest[i + 1]) {
        code = fs.readFileSync(rest[++i], "utf8");
      } else if (a === "--title" && rest[i + 1]) {
        title = rest[++i];
      } else if (a === "--include-docs") {
        includeDocs = true;
      } else if (a === "--full-output") {
        fullOutput = true;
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
        params: { code, title, includeDocs, saveImagesOnly: true, fullOutput, timeoutMs },
      },
      Math.max(5000, Number(timeoutMs) || 120000) + 25000,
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
