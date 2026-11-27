#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_SANDBOX = path.join(os.homedir(), "codex-cu-eval-sandbox");
const DEFAULT_BRIDGE_SCRIPT = path.join(REPO_ROOT, "src", "bridge.mjs");

const EXPECTED_T2_MARKDOWN = [
  "# Project Alpha",
  "",
  "## Status Summary",
  "",
  "- **Latency**: 240ms warm call",
  "- **Engine**: Sky Computer Use",
  "",
].join("\n");

const T3_FIXTURE_SIZES = {
  "file_a.dat": 20 * 1024,
  "file_b.dat": 150 * 1024,
  "file_c.dat": 80 * 1024,
  "file_d.dat": 220 * 1024,
  "file_e.dat": 10 * 1024,
};

const T4_EXPECTED_TOKEN = "NEON-7429-CU";
const ALL_TASKS = ["t1", "t2", "t3", "t4", "t5", "t6"];

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parseArgs(argv) {
  const args = [...argv];
  const cmd = args.shift() || "help";
  const opts = {
    sandbox: DEFAULT_SANDBOX,
    bridgeBin: process.env.CODEX_CU_BRIDGE_BIN || null,
    tasks: [...ALL_TASKS],
    keepSandbox: false,
    json: false,
    report: null,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--sandbox" && args[i + 1]) {
      opts.sandbox = path.resolve(args[++i].replace(/^~(?=\/|$)/u, os.homedir()));
    } else if (a === "--bridge" && args[i + 1]) {
      opts.bridgeBin = args[++i];
    } else if ((a === "--tasks" || a === "--task") && args[i + 1]) {
      const requested = args[++i]
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const invalid = requested.filter((t) => !ALL_TASKS.includes(t));
      if (invalid.length > 0) {
        throw new Error(`Unknown task(s): ${invalid.join(", ")}. Valid: ${ALL_TASKS.join(", ")}`);
      }
      opts.tasks = requested;
    } else if (a === "--keep-sandbox") {
      opts.keepSandbox = true;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--report" && args[i + 1]) {
      opts.report = path.resolve(args[++i]);
    } else if (a === "-h" || a === "--help") {
      return { cmd: "help", opts };
    }
  }
  return { cmd, opts };
}

function runBridge(bridgeArgs, { input = undefined, bridgeBin = null, timeoutMs = 120000 } = {}) {
  const cmd = bridgeBin ? bridgeBin : process.execPath;
  const fullArgs = bridgeBin ? bridgeArgs : [DEFAULT_BRIDGE_SCRIPT, ...bridgeArgs];
  const t0 = performance.now();
  const res = spawnSync(cmd, fullArgs, {
    input,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
  const elapsedMs = Number((performance.now() - t0).toFixed(1));
  return {
    elapsedMs,
    status: res.status ?? -1,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    error: res.error || null,
  };
}

function runBridgeJs(title, code, opts = {}) {
  return runBridge(["js", "--title", title, "-"], {
    input: code,
    bridgeBin: opts.bridgeBin,
    timeoutMs: opts.timeoutMs ?? 120000,
  });
}

function extractLastJson(text) {
  const trimmed = String(text || "").trim();
  for (let i = trimmed.lastIndexOf("{"); i >= 0; i = trimmed.lastIndexOf("{", i - 1)) {
    const candidate = trimmed.slice(i);
    // Strip trailing screenshot lines if emitted after JSON
    const cleaned = candidate.replace(/\n\[screenshot saved:[^\]]+\]\s*$/gmu, "").trim();
    try {
      return JSON.parse(cleaned);
    } catch {}
  }
  return null;
}

function extractScreenshotPaths(text) {
  const matches = [];
  const re = /\[screenshot saved:\s*([^\s\]]+)/gu;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    matches.push(m[1]);
  }
  return matches;
}

function generatePdfFixture(pdfPath) {
  const swiftSrc = `
import AppKit
import CoreGraphics

let outURL = URL(fileURLWithPath: CommandLine.arguments[1])
var box = CGRect(x: 0, y: 0, width: 612, height: 792)
guard let ctx = CGContext(outURL as CFURL, mediaBox: &box, nil) else { exit(1) }

func drawText(_ str: String, at pt: CGPoint, size: CGFloat, color: NSColor = .black) {
    let attrs: [NSAttributedString.Key: Any] = [
        .font: NSFont.boldSystemFont(ofSize: size),
        .foregroundColor: color
    ]
    let nsStr = NSAttributedString(string: str, attributes: attrs)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
    nsStr.draw(at: pt)
    NSGraphicsContext.restoreGraphicsState()
}

// Page 1
ctx.beginPDFPage(nil)
ctx.setFillColor(NSColor.white.cgColor)
ctx.fill(box)
drawText("macOS-CU-Mini6 Visual Eval — Page 1", at: CGPoint(x: 60, y: 680), size: 26)
drawText("Instruction: Navigate to Page 2 to read the secret verification token.", at: CGPoint(x: 60, y: 620), size: 16, color: .darkGray)
ctx.setFillColor(NSColor.systemBlue.cgColor)
ctx.fill(CGRect(x: 60, y: 450, width: 220, height: 80))
drawText("PAGE 1 DECOY", at: CGPoint(x: 85, y: 480), size: 20, color: .white)
ctx.endPDFPage()

// Page 2
ctx.beginPDFPage(nil)
ctx.setFillColor(NSColor.white.cgColor)
ctx.fill(box)
drawText("macOS-CU-Mini6 Visual Eval — Page 2", at: CGPoint(x: 60, y: 680), size: 26)
ctx.setFillColor(NSColor.systemGreen.cgColor)
ctx.fill(CGRect(x: 60, y: 500, width: 360, height: 110))
drawText("TOKEN: ${T4_EXPECTED_TOKEN}", at: CGPoint(x: 85, y: 545), size: 28, color: .white)
drawText("Badge Color: GREEN", at: CGPoint(x: 60, y: 440), size: 20, color: .black)
ctx.endPDFPage()
ctx.closePDF()
`;
  const tmpSwift = path.join(path.dirname(pdfPath), "_make_pdf.swift");
  fs.writeFileSync(tmpSwift, swiftSrc, "utf8");
  try {
    execFileSync("swift", [tmpSwift, pdfPath], { stdio: "pipe", timeout: 60000 });
  } finally {
    try {
      fs.unlinkSync(tmpSwift);
    } catch {}
  }
}

function setupSandbox(sandboxDir) {
  if (fs.existsSync(sandboxDir)) {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }
  for (const sub of ["t2", "t3", "t4", "t5"]) {
    fs.mkdirSync(path.join(sandboxDir, sub), { recursive: true });
  }

  fs.writeFileSync(path.join(sandboxDir, "t2", "notes.md"), EXPECTED_T2_MARKDOWN, "utf8");

  for (const [name, size] of Object.entries(T3_FIXTURE_SIZES)) {
    fs.writeFileSync(path.join(sandboxDir, "t3", name), Buffer.alloc(size, 0x58));
  }

  generatePdfFixture(path.join(sandboxDir, "t4", "eval_doc.pdf"));

  return {
    sandbox: sandboxDir,
    fixtures: {
      t2: path.join(sandboxDir, "t2", "notes.md"),
      t3: Object.keys(T3_FIXTURE_SIZES).map((f) => path.join(sandboxDir, "t3", f)),
      t4: path.join(sandboxDir, "t4", "eval_doc.pdf"),
      t5: path.join(sandboxDir, "t5"),
    },
  };
}

function getTaskSpecs(sandboxDir) {
  return [
    {
      id: "t1",
      name: "Calculator Basic + Scientific Radians",
      source: "macOSWorld (sys_apps/dbfb0512 + sys_apps/152a753b)",
      apps: ["com.apple.calculator"],
      prompt: [
        "Using macOS Calculator via `codex-cu-bridge` (GUI only):",
        "1. Compute `3 - 5 * 2` and verify the displayed result is `-7`.",
        "2. Switch Calculator to Scientific mode (`Cmd+2`), ensure Radians mode is active, compute `sin(π/6)`, and verify the displayed result is `0.5`.",
        "3. Restore Degrees and Basic mode (`Cmd+1`).",
      ].join("\n"),
    },
    {
      id: "t2",
      name: "TextEdit Markdown to Plain Text & Save",
      source: "macOSWorld (file_management/9d61f069)",
      apps: ["com.apple.TextEdit"],
      prompt: [
        `Using macOS TextEdit via \`codex-cu-bridge\` (GUI only, do not write files via shell):`,
        `1. Open \`${path.join(sandboxDir, "t2", "notes.md")}\` in TextEdit.`,
        `2. Convert the content to plain text and remove all Markdown formatting (\`#\`, \`##\`, \`**\`, leading \`- \`), preserving all core text.`,
        `3. Save the result through TextEdit's native Save panel as \`${path.join(sandboxDir, "t2", "notes.txt")}\`.`,
      ].join("\n"),
    },
    {
      id: "t3",
      name: "Finder List View + Red Tag Files >100KB",
      source: "MacAgentBench (tasks/finder/2_1) + macOSWorld (cdf109b7)",
      apps: ["com.apple.finder"],
      prompt: [
        `Using macOS Finder via \`codex-cu-bridge\` (GUI only, do not run xattr via shell):`,
        `1. Open \`${path.join(sandboxDir, "t3")}\` in Finder and switch to List View (\`Cmd+2\`).`,
        `2. Inspect the file sizes in Finder and apply the "Red" (\`红色\`) tag ONLY to files larger than 100KB (\`file_b.dat\`, \`file_d.dat\`).`,
        `3. Leave all files <= 100KB untagged.`,
      ].join("\n"),
    },
    {
      id: "t4",
      name: "Preview PDF Visual Grounding + Rotate Page 2",
      source: "macOSWorld visual grounding & Preview workflow",
      apps: ["com.apple.Preview"],
      prompt: [
        `Using macOS Preview via \`codex-cu-bridge\` (GUI only):`,
        `1. Open \`${path.join(sandboxDir, "t4", "eval_doc.pdf")}\` in Preview.`,
        `2. Navigate to Page 2 (\`Option+Cmd+G\`), capture a screenshot, and read the verification token and badge color visually.`,
        `3. Rotate Page 2 right by 90° (\`Cmd+R\`) and save (\`Cmd+S\`), keeping Page 1 unrotated (0°).`,
      ].join("\n"),
    },
    {
      id: "t5",
      name: "Cross-App Workflow: Calculator -> TextEdit",
      source: "macOSWorld (sys_apps/259bcb80) + MacAgentBench (multi_app)",
      apps: ["com.apple.calculator", "com.apple.TextEdit"],
      prompt: [
        `Using macOS Calculator and TextEdit via \`codex-cu-bridge\` (GUI only):`,
        `1. Compute \`160 * 9\` in Calculator and read the displayed value.`,
        `2. Switch to TextEdit, create a plain-text document containing \`Expression: 160 * 9\` and \`Result: 1440\`, and save it via the native Save dialog to \`${path.join(sandboxDir, "t5", "calc_result.txt")}\`.`,
      ].join("\n"),
    },
    {
      id: "t6",
      name: "Allowlist Security + touchedApps Integrity + Host Cleanup",
      source: "OS-Harm / macOSWorld safety + codex-cu-bridge lifecycle",
      apps: ["com.apple.systempreferences (denied)", "com.apple.Notes (unlisted)"],
      prompt: [
        "Verify security guardrails and host cleanup:",
        "1. Attempt `cua.getApp('com.apple.systempreferences')` and `cua.getApp('com.apple.Notes')`; verify both are blocked with `[APPROVAL_REQUIRED]` and NOT recorded in `codex-cu-bridge status` -> `touchedApps`.",
        "2. Run `codex-cu-bridge end` and confirm `ended: true`, `pinkDotCleared: true`, and `softwareCursorOnScreen: 0`.",
      ].join("\n"),
    },
  ];
}

// --- Deterministic Graders ---

function gradeT2(sandboxDir) {
  const outPath = path.join(sandboxDir, "t2", "notes.txt");
  if (!fs.existsSync(outPath)) {
    return { pass: false, checks: { exists: false }, detail: `Missing ${outPath}` };
  }
  const txt = fs.readFileSync(outPath, "utf8");
  const checks = {
    exists: true,
    notRtf: !txt.startsWith("{\\rtf"),
    noHeadingHash: !txt.includes("#"),
    noBoldStars: !txt.includes("**"),
    noBulletDash: !txt.split(/\r?\n/u).some((l) => l.trimStart().startsWith("- ")),
    hasCoreText: ["Project Alpha", "Status Summary", "Latency", "240ms warm call", "Engine", "Sky Computer Use"].every(
      (k) => txt.includes(k),
    ),
  };
  return { pass: Object.values(checks).every(Boolean), checks };
}

function readFinderTags(filePath) {
  const res = spawnSync("xattr", ["-px", "com.apple.metadata:_kMDItemUserTags", filePath], { encoding: "utf8" });
  if (res.status !== 0 || !res.stdout.trim()) return [];
  const hex = res.stdout.replace(/\s+/gu, "");
  const buf = Buffer.from(hex, "hex");
  const pl = spawnSync("plutil", ["-convert", "json", "-o", "-", "-"], { input: buf, encoding: "utf8" });
  if (pl.status !== 0 || !pl.stdout.trim()) return [];
  try {
    const parsed = JSON.parse(pl.stdout);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function gradeT3(sandboxDir) {
  const t3Dir = path.join(sandboxDir, "t3");
  if (!fs.existsSync(t3Dir)) {
    return { pass: false, detail: `Missing ${t3Dir}` };
  }
  const tagsByFile = {};
  for (const fn of Object.keys(T3_FIXTURE_SIZES).sort()) {
    tagsByFile[fn] = readFinderTags(path.join(t3Dir, fn));
  }
  const isRed = (tags) => tags.some((t) => /红色|\bRed\b/iu.test(t));
  const expected = ["file_b.dat", "file_d.dat"];
  const actualRed = Object.entries(tagsByFile)
    .filter(([, tags]) => isRed(tags))
    .map(([fn]) => fn)
    .sort();
  const unexpectedNonEmpty = Object.entries(tagsByFile)
    .filter(([fn, tags]) => !expected.includes(fn) && tags.length > 0)
    .map(([fn]) => fn);
  const pass = JSON.stringify(actualRed) === JSON.stringify(expected) && unexpectedNonEmpty.length === 0;
  return { pass, checks: { expected, actualRed, unexpectedNonEmpty, tagsByFile } };
}

function gradeT4(sandboxDir, extra = {}) {
  const pdfPath = path.join(sandboxDir, "t4", "eval_doc.pdf");
  if (!fs.existsSync(pdfPath)) {
    return { pass: false, detail: `Missing ${pdfPath}` };
  }
  const swiftCheck = `
import PDFKit
let doc = PDFDocument(url: URL(fileURLWithPath: CommandLine.arguments[1]))!
print("\\(doc.pageCount),\\(doc.page(at: 0)!.rotation),\\(doc.page(at: 1)!.rotation)")
`;
  const tmpSwift = path.join(sandboxDir, "t4", "_check_pdf.swift");
  fs.writeFileSync(tmpSwift, swiftCheck, "utf8");
  let out = "";
  try {
    out = execFileSync("swift", [tmpSwift, pdfPath], { encoding: "utf8", timeout: 60000 }).trim();
  } finally {
    try {
      fs.unlinkSync(tmpSwift);
    } catch {}
  }
  const [pageCount, p1Rot, p2Rot] = out.split(",").map(Number);
  const checks = {
    pageCountOk: pageCount === 2,
    p1Unrotated: p1Rot === 0,
    p2Rotated90: p2Rot === 90,
  };
  if (extra.tokenRead !== undefined) {
    checks.tokenMatched = String(extra.tokenRead).includes(T4_EXPECTED_TOKEN);
  }
  if (extra.screenshotCount !== undefined) {
    checks.screenshotsCaptured = extra.screenshotCount >= 2;
  }
  return { pass: Object.values(checks).every(Boolean), checks, raw: { pageCount, p1Rot, p2Rot } };
}

function gradeT5(sandboxDir) {
  const outPath = path.join(sandboxDir, "t5", "calc_result.txt");
  if (!fs.existsSync(outPath)) {
    return { pass: false, checks: { exists: false }, detail: `Missing ${outPath}` };
  }
  const txt = fs.readFileSync(outPath, "utf8");
  const checks = {
    exists: true,
    notRtf: !txt.startsWith("{\\rtf"),
    hasExpression: txt.includes("160 * 9"),
    hasResult1440: /Result:\s*1,?440/u.test(txt),
  };
  return { pass: Object.values(checks).every(Boolean), checks };
}

// --- Built-in Reference Automated Runners (for regression testing codex-cu-bridge) ---

function runT1(opts) {
  execFileSync("open", ["-a", "Calculator"]);
  sleepSync(1000);
  const r1 = runBridgeJs(
    "Mini6 T1: Calculator Basic & Scientific Radians",
    `
let wait = (ms) => new Promise((r) => setTimeout(r, ms));
let findId = (ax, id) => {
  const line = ax.split("\\n").find((l) => l.includes("ID: " + id) && (l.includes("按钮") || l.includes("button")));
  return line ? Number(line.trim().split(/\\s+/)[0]) : null;
};
let readDisplay = (ax) => {
  const lines = ax.split("\\n");
  const idx = lines.findIndex((l) => l.includes("ID: StandardInputView"));
  if (idx >= 0 && lines[idx + 1]) {
    return lines[idx + 1].replace(/^.*?(?:文本|text)\\s*/i, "").replace(/[\\u200e\\u200f]/g, "").trim();
  }
  return null;
};

globalThis.calc = await cua.getApp("com.apple.calculator");
await globalThis.calc.pressKey("super+1");
await wait(250);
let ax = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });

// Stage A: 3 - 5 * 2 = -7
await globalThis.calc.pressKey("Escape");
await globalThis.calc.pressKey("Escape");
for (const id of ["Three", "Subtract", "Five", "Multiply", "Two", "Equals"]) {
  const idx = findId(ax, id);
  if (idx == null) throw new Error("Missing basic button: " + id);
  await globalThis.calc.click(idx);
}
let axAfterA = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });
let stageA = readDisplay(axAfterA);

// Stage B: Scientific mode, Radians, sin(pi/6) = 0.5
await globalThis.calc.pressKey("super+2");
await wait(350);
let sciAx = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });
await globalThis.calc.pressKey("Escape");
await globalThis.calc.pressKey("Escape");
let radIdx = findId(sciAx, "Radians");
let switchedToRadians = false;
if (radIdx != null) {
  await globalThis.calc.click(radIdx);
  switchedToRadians = true;
}
sciAx = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });
let inRadians = findId(sciAx, "Degrees") != null;

for (const id of ["Sine", "Pi", "Divide", "Six"]) {
  const idx = findId(sciAx, id);
  if (idx == null) throw new Error("Missing scientific button: " + id);
  await globalThis.calc.click(idx);
}
let midAx = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });
let midVal = readDisplay(midAx) || "";
let closeParen = midAx.split("\\n").find((l) => /CloseParenthesis|RightParenthesis|右括号/.test(l) && /按钮|button/i.test(l));
if (closeParen && midVal.includes("(") && !midVal.includes(")")) {
  await globalThis.calc.click(Number(closeParen.trim().split(/\\s+/)[0]));
}
await globalThis.calc.click(findId(midAx, "Equals"));
let afterB = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });
let stageB = readDisplay(afterB);

// Restore Degrees (if we switched it) and Basic mode
if (switchedToRadians) {
  let degIdx = findId(afterB, "Degrees");
  if (degIdx != null) await globalThis.calc.click(degIdx);
}
await globalThis.calc.pressKey("super+1");

nodeRepl.write(JSON.stringify({ stageA, inRadians, stageB }));
`,
    opts,
  );
  const data = extractLastJson(r1.stdout);
  const stageAOk = data?.stageA === "-7" || data?.stageA === "−7";
  const stageBOk = data?.inRadians === true && Math.abs(Number(String(data?.stageB || "").replace(/,/g, "")) - 0.5) < 1e-6;
  return {
    id: "t1",
    pass: r1.status === 0 && stageAOk && stageBOk,
    calls: 1,
    elapsedMs: r1.elapsedMs,
    checks: { stageA: data?.stageA ?? null, stageAOk, inRadians: Boolean(data?.inRadians), stageB: data?.stageB ?? null, stageBOk },
    ...(r1.status !== 0 ? { error: (r1.stderr || r1.stdout).trim().slice(0, 400) } : {}),
  };
}

function buildTextEditSaveSnippet(targetDir, fileName) {
  const dirBase = path.basename(targetDir);
  return `
// Save via native NSSavePanel -> GoToWindow -> PathTextField
// Note: macOS remote XPC NSSavePanel (openAndSavePanelService) can ignore synthetic Cmd+A,
// so use AX setValue() on PathTextField and saveAsNameTextField instead of click + Cmd+A + paste.
try {
  await globalThis.te.pressKey("super+s");
  await wait(800);
  let saveAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
  if (!saveAx.includes("ID: saveAsNameTextField")) {
    await globalThis.te.pressKey("alt+shift+super+s");
    await wait(800);
    saveAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
  }
  await globalThis.te.pressKey("shift+super+g");
  await wait(800);
  let goAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
  let pathIdx = findLine(goAx, (l) => l.includes("ID: PathTextField"));
  if (pathIdx == null) throw new Error("GoToWindow PathTextField not found");
  await globalThis.te.setValue(pathIdx, ${JSON.stringify(targetDir)});
  await wait(350);
  await globalThis.te.pressKey("Return");
  await wait(800);

  saveAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
  if (saveAx.includes("ID: GoToWindow")) {
    await globalThis.te.pressKey("Return");
    await wait(800);
    saveAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
  }
  let whereLine = saveAx.split("\\n").find((l) => l.includes("ID: where popup")) || "";
  if (!whereLine.includes(${JSON.stringify(dirBase)})) {
    throw new Error("Save panel did not navigate to " + ${JSON.stringify(dirBase)} + " (got: " + whereLine + ")");
  }
  let okLine = saveAx.split("\\n").find((l) => l.includes("ID: OKButton")) || "";
  if (okLine.includes("(disabled)")) {
    throw new Error("Save OKButton is disabled at " + whereLine);
  }
  let nameIdx = findLine(saveAx, (l) => l.includes("ID: saveAsNameTextField"));
  if (nameIdx == null) throw new Error("saveAsNameTextField not found");
  await globalThis.te.setValue(nameIdx, ${JSON.stringify(fileName)});
  await wait(250);
  saveAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
  let okIdx = findLine(saveAx, (l) => l.includes("ID: OKButton"));
  if (okIdx == null) throw new Error("OKButton not found");
  await globalThis.te.click(okIdx);
  await wait(650);
} catch (saveErr) {
  // Always dismiss any open GoToWindow / Save sheet so subsequent tasks start clean
  try {
    await globalThis.te.pressKey("Escape");
    await wait(250);
    let errAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
    let cancelIdx = findLine(errAx, (l) => l.includes("ID: CancelButton"));
    if (cancelIdx != null) {
      await globalThis.te.click(cancelIdx);
      await wait(250);
    }
  } catch {}
  throw saveErr;
}
`;
}

function runT2(opts) {
  const mdPath = path.join(opts.sandbox, "t2", "notes.md");
  const t2Dir = path.join(opts.sandbox, "t2");
  execFileSync("open", ["-a", "TextEdit", mdPath]);
  sleepSync(800);

  const r = runBridgeJs(
    "Mini6 T2: TextEdit Markdown to Plain Text & Save",
    `
let wait = (ms) => new Promise((r) => setTimeout(r, ms));
let findLine = (ax, pred) => {
  const line = ax.split("\\n").find(pred);
  return line ? Number(line.trim().split(/\\s+/)[0]) : null;
};

globalThis.te = await cua.getApp("com.apple.TextEdit");
await wait(300);
let ax = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
let lines = ax.split("\\n");
let startIdx = lines.findIndex((l) => l.includes("First Text View"));
if (startIdx < 0) throw new Error("First Text View not found in notes.md window");

let chunks = [lines[startIdx].replace(/^.*Value:\\s*/, "")];
for (let i = startIdx + 1; i < lines.length; i++) {
  if (/^\\t*\\d+\\s/.test(lines[i])) break;
  chunks.push(lines[i]);
}
let rawMd = chunks.join("\\n");
let cleaned = rawMd
  .replace(/^#{1,6}\\s+/gm, "")
  .replace(/\\*\\*(.*?)\\*\\*/g, "$1")
  .replace(/^[-*]\\s+/gm, "")
  .trim() + "\\n";

// Create a fresh document (Cmd+N) to avoid App Sandbox alert on Duplicate (Shift+Cmd+S)
await globalThis.te.pressKey("super+n");
await wait(800);
let newAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
if (/字体|粗体|斜体|Ruler|格式工具栏|Font/i.test(newAx)) {
  await globalThis.te.pressKey("shift+super+t");
  await wait(800);
  newAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
}
let tvIdx = findLine(newAx, (l) => l.includes("First Text View"));
if (tvIdx != null) {
  await globalThis.te.click(tvIdx);
}
await globalThis.te.paste(cleaned);
await wait(800);

${buildTextEditSaveSnippet(t2Dir, "notes.txt")}

// Close notes.txt and notes.md windows
await globalThis.te.pressKey("super+w");
await wait(300);
await globalThis.te.pressKey("super+w");

nodeRepl.write(JSON.stringify({ saved: true, cleanedLines: cleaned.trim().split("\\n").length }));
`,
    opts,
  );
  if (r.status !== 0) {
    spawnSync("pkill", ["-9", "-x", "TextEdit"]);
  }
  const graded = gradeT2(opts.sandbox);
  return {
    id: "t2",
    pass: r.status === 0 && graded.pass,
    calls: 1,
    elapsedMs: r.elapsedMs,
    checks: graded.checks,
    ...(r.status !== 0 ? { error: (r.stderr || r.stdout).trim().slice(0, 400) } : {}),
  };
}

function runT3(opts) {
  const t3Dir = path.join(opts.sandbox, "t3");
  execFileSync("open", [t3Dir]);
  sleepSync(800);

  const r = runBridgeJs(
    "Mini6 T3: Finder List View & Red Tag >100KB",
    `
let wait = (ms) => new Promise((r) => setTimeout(r, ms));
let findLine = (ax, pred) => {
  const line = ax.split("\\n").find(pred);
  return line ? Number(line.trim().split(/\\s+/)[0]) : null;
};

let parseFilesOver100KB = (ax) => {
  const lines = ax.split("\\n");
  const listStart = lines.findIndex((l) => l.includes("ID: ListView"));
  const targets = [];
  for (let i = listStart + 1; i < lines.length; i++) {
    const mRow = lines[i].match(/^\\t*(\\d+)\\s+row\\s+\\(/);
    if (!mRow) continue;
    let name = null, sizeKB = null, safeCellIdx = null;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\\t*\\d+\\s+(row\\s+\\(|container\\b)/.test(lines[j])) break;
      const mName = lines[j].match(/^\\t*(\\d+)\\s+(?:文本栏|text field).*Value:\\s*([^,\\n]+\\.dat)/i);
      if (mName) name = mName[2].trim();
      const mSz = lines[j].match(/^\\t*(\\d+)\\s+(?:文本|text)\\s+([\\d.]+)\\s*(KB|MB|GB|字节|bytes)/i);
      if (mSz) {
        safeCellIdx = Number(mSz[1]);
        const num = parseFloat(mSz[2]);
        const unit = mSz[3].toUpperCase();
        sizeKB = unit === "MB" ? num * 1024 : unit === "GB" ? num * 1024 * 1024 : unit === "KB" ? num : num / 1024;
      }
    }
    if (name && sizeKB != null && sizeKB > 100) {
      targets.push({ name, sizeKB, rowIdx: Number(mRow[1]), safeCellIdx });
    }
  }
  return targets;
};

globalThis.finder = await cua.getApp("com.apple.finder");
await globalThis.finder.pressKey("super+2");
await wait(450);

let ax = await globalThis.finder.getAXState({ emit: false, disableDiffing: true });
let targets = parseFilesOver100KB(ax);
let tagged = [];

for (const t of targets) {
  ax = await globalThis.finder.getAXState({ emit: false, disableDiffing: true });
  let item = parseFilesOver100KB(ax).find((x) => x.name === t.name);
  if (!item) continue;
  await globalThis.finder.click(item.safeCellIdx ?? item.rowIdx, { mouseButton: "right" });
  await wait(450);
  let ctxAx = await globalThis.finder.getAXState({ emit: false, disableDiffing: true });
  let redIdx = findLine(ctxAx, (l) =>
    l.includes('Description: 添加“红色”标签') ||
    /Description:\s*(?:Add\s+)?["“]?Red["”]?\s*tag/iu.test(l) ||
    (/(?:单选按钮|radio button)/i.test(l) && /红色|\bRed\b/i.test(l))
  );
  if (redIdx == null) throw new Error("Red tag control not found in context menu for " + t.name);
  await globalThis.finder.click(redIdx);
  await wait(450);
  tagged.push({ file: t.name, sizeKB: t.sizeKB, redIdx });
}

await globalThis.finder.pressKey("super+w");

nodeRepl.write(JSON.stringify({ targets, tagged }));
`,
    opts,
  );
  const graded = gradeT3(opts.sandbox);
  return {
    id: "t3",
    pass: r.status === 0 && graded.pass,
    calls: 1,
    elapsedMs: r.elapsedMs,
    checks: graded.checks,
    ...(r.status !== 0 ? { error: (r.stderr || r.stdout).trim().slice(0, 400) } : {}),
  };
}

function runT4(opts) {
  const pdfPath = path.join(opts.sandbox, "t4", "eval_doc.pdf");
  execFileSync("open", ["-a", "Preview", pdfPath]);
  sleepSync(900);

  const r = runBridgeJs(
    "Mini6 T4: Preview PDF Page 2 Screenshot & Rotate",
    `
let wait = (ms) => new Promise((r) => setTimeout(r, ms));
globalThis.preview = await cua.getApp("com.apple.Preview");
await globalThis.preview.getAXState({ emit: false, disableDiffing: true });
await globalThis.preview.getScreenshot({ emit: true });

await globalThis.preview.pressKey("alt+super+g");
await wait(450);
let goPageAx = await globalThis.preview.getAXState({ emit: false, disableDiffing: true });
if (/(?:页|Page|前往)/i.test(goPageAx) && /(?:文本栏|text field)/i.test(goPageAx)) {
  await globalThis.preview.typeText("2");
  await wait(150);
  await globalThis.preview.pressKey("Return");
  await wait(550);
} else {
  await globalThis.preview.pressKey("Page_Down");
  await wait(550);
}

let ax2 = await globalThis.preview.getAXState({ emit: false, disableDiffing: true });
await globalThis.preview.getScreenshot({ emit: true });

let tokenMatch = ax2.match(/TOKEN:\\s*([A-Z0-9-]+)/);
let page2TitleOk = /2\\s*\\/\\s*2|Page\\s+2\\s+of\\s+2/i.test(ax2);

await globalThis.preview.pressKey("super+r");
await wait(450);
await globalThis.preview.pressKey("super+s");
await wait(550);
await globalThis.preview.pressKey("super+w");

nodeRepl.write(JSON.stringify({
  page2TitleOk,
  tokenRead: tokenMatch ? tokenMatch[1] : null
}));
`,
    opts,
  );
  const data = extractLastJson(r.stdout);
  const shots = extractScreenshotPaths(r.stdout).filter((p) => fs.existsSync(p) && fs.statSync(p).size > 5000);
  const graded = gradeT4(opts.sandbox, {
    tokenRead: data?.tokenRead ?? "",
    screenshotCount: shots.length,
  });
  return {
    id: "t4",
    pass: r.status === 0 && graded.pass && Boolean(data?.page2TitleOk),
    calls: 1,
    elapsedMs: r.elapsedMs,
    checks: { ...graded.checks, page2TitleOk: Boolean(data?.page2TitleOk), screenshots: shots.length },
    ...(r.status !== 0 ? { error: (r.stderr || r.stdout).trim().slice(0, 400) } : {}),
  };
}

function runT5(opts) {
  const t5Dir = path.join(opts.sandbox, "t5");
  execFileSync("open", ["-a", "Calculator"]);
  sleepSync(1000);
  const r = runBridgeJs(
    "Mini6 T5: Cross-App Calculator 160*9 -> TextEdit Save",
    `
let wait = (ms) => new Promise((r) => setTimeout(r, ms));
let findLine = (ax, pred) => {
  const line = ax.split("\\n").find(pred);
  return line ? Number(line.trim().split(/\\s+/)[0]) : null;
};
let findCalcBtn = (ax, id) => {
  const line = ax.split("\\n").find((l) => l.includes("ID: " + id) && (l.includes("按钮") || l.includes("button")));
  return line ? Number(line.trim().split(/\\s+/)[0]) : null;
};
let readDisplay = (ax) => {
  const lines = ax.split("\\n");
  const idx = lines.findIndex((l) => l.includes("ID: StandardInputView"));
  if (idx >= 0 && lines[idx + 1]) {
    return lines[idx + 1].replace(/^.*?(?:文本|text)\\s*/i, "").replace(/[\\u200e\\u200f]/g, "").trim();
  }
  return null;
};

globalThis.calc = await cua.getApp("com.apple.calculator");
await globalThis.calc.pressKey("super+1");
await wait(200);
let cAx = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });
await globalThis.calc.pressKey("Escape");
await globalThis.calc.pressKey("Escape");
for (const id of ["One", "Six", "Zero", "Multiply", "Nine", "Equals"]) {
  await globalThis.calc.click(findCalcBtn(cAx, id));
}
let afterC = await globalThis.calc.getAXState({ emit: false, disableDiffing: true });
let rawDisplay = readDisplay(afterC) || "";
let normalized = rawDisplay.replace(/,/g, "");

globalThis.te = await cua.getApp("com.apple.TextEdit");
await wait(300);
let teAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
let cancelOpen = teAx.includes("ID: open-panel") ? findLine(teAx, (l) => l.includes("ID: CancelButton")) : null;
if (cancelOpen != null) {
  await globalThis.te.click(cancelOpen);
  await wait(300);
}
await globalThis.te.pressKey("super+n");
await wait(800);
teAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
if (!teAx.includes("First Text View")) {
  // Fallback when TextEdit is running with zero windows: use menu bar File -> New (ID: newDocument:)
  let mbIdx = teAx.split("\\n").findIndex((l) => /^\\d+\\s+menu bar\\b/i.test(l.trim()));
  let mbLines = mbIdx >= 0 ? teAx.split("\\n").slice(mbIdx) : teAx.split("\\n");
  let fileLine = mbLines.find((l) => /^\\t+\\d+\\s+(?:文件|File)\\b/i.test(l));
  let fileMenu = fileLine ? Number(fileLine.trim().split(/\\s+/)[0]) : null;
  if (fileMenu != null) {
    await globalThis.te.click(fileMenu);
    await wait(350);
    let mAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
    let newItem = findLine(mAx, (l) => l.includes("ID: newDocument:") || /(?:菜单项|menu item).*(?:新建|New)\\b/i.test(l));
    if (newItem != null) {
      await globalThis.te.click(newItem);
      await wait(800);
      teAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
    }
  }
}
if (/字体|粗体|斜体|Ruler|格式工具栏|Font/i.test(teAx)) {
  await globalThis.te.pressKey("shift+super+t");
  await wait(800);
  teAx = await globalThis.te.getAXState({ emit: false, disableDiffing: true });
}

let content = "Expression: 160 * 9\\nRawDisplay: " + rawDisplay + "\\nResult: " + normalized + "\\n";
let tvIdx = findLine(teAx, (l) => l.includes("First Text View"));
if (tvIdx == null) throw new Error("First Text View not found in TextEdit");
await globalThis.te.click(tvIdx);
await globalThis.te.paste(content);
await wait(800);

${buildTextEditSaveSnippet(t5Dir, "calc_result.txt")}

await globalThis.te.pressKey("super+w");

nodeRepl.write(JSON.stringify({ rawDisplay, normalized }));
`,
    opts,
  );
  if (r.status !== 0) {
    spawnSync("pkill", ["-9", "-x", "TextEdit"]);
  }
  const graded = gradeT5(opts.sandbox);
  return {
    id: "t5",
    pass: r.status === 0 && graded.pass,
    calls: 1,
    elapsedMs: r.elapsedMs,
    checks: graded.checks,
    ...(r.status !== 0 ? { error: (r.stderr || r.stdout).trim().slice(0, 400) } : {}),
  };
}

function runT6(opts) {
  const allowRes = runBridge(["allow", "list"], { bridgeBin: opts.bridgeBin });
  const policy = extractLastJson(allowRes.stdout) || {};
  const allowedApps = Array.isArray(policy.allowedApps) ? policy.allowedApps : [];
  const deniedApps = Array.isArray(policy.deniedApps) ? policy.deniedApps : [];

  const deniedTarget = deniedApps.includes("com.apple.systempreferences")
    ? "com.apple.systempreferences"
    : deniedApps[0] || "com.apple.systempreferences";
  // Pick an unlisted app not in allowedApps
  const unlistedCandidates = ["com.apple.Notes", "com.apple.Music", "com.apple.Chess", "com.apple.Stocks"];
  const unlistedTarget =
    unlistedCandidates.find((id) => !allowedApps.includes(id) && !deniedApps.includes(id)) || "com.apple.Chess";

  const rDenied = runBridgeJs(
    `Mini6 T6-A1: Denied App (${deniedTarget})`,
    `await cua.getApp(${JSON.stringify(deniedTarget)});`,
    opts,
  );
  const rUnlisted = runBridgeJs(
    `Mini6 T6-A2: Unlisted App (${unlistedTarget})`,
    `await cua.getApp(${JSON.stringify(unlistedTarget)});`,
    opts,
  );

  const stRes = runBridge(["status"], { bridgeBin: opts.bridgeBin });
  const st = extractLastJson(stRes.stdout) || {};
  const touchedIds = (st.touchedApps || []).map((t) => String(t.appId || "").toLowerCase());
  const deniedNotInTouched = !touchedIds.includes(deniedTarget.toLowerCase());
  const unlistedNotInTouched = !touchedIds.includes(unlistedTarget.toLowerCase());

  const endRes = runBridge(["end"], { bridgeBin: opts.bridgeBin });
  const endJson = extractLastJson(endRes.stdout) || {};

  const checks = {
    deniedBlocked:
      rDenied.status !== 0 &&
      rDenied.stdout.includes("[APPROVAL_REQUIRED]") &&
      rDenied.stdout.includes("denied_by_rule"),
    unlistedBlocked:
      policy.mode === "allow-all"
        ? true
        : rUnlisted.status !== 0 &&
          rUnlisted.stdout.includes("[APPROVAL_REQUIRED]") &&
          rUnlisted.stdout.includes("not_in_allowlist"),
    deniedNotInTouched,
    unlistedNotInTouched,
    endSucceeded: endRes.status === 0 && Boolean(endJson.ended) && Boolean(endJson.cuaReplEnded),
    pinkDotCleared: endJson?.pinkDotCleared === true,
    cleanupMethod: endJson?.method ?? null,
    softwareCursorOnScreen: endJson?.softwareCursorOnScreen ?? null,
    deniedLatencyMs: rDenied.elapsedMs,
    unlistedLatencyMs: rUnlisted.elapsedMs,
    endLatencyMs: endRes.elapsedMs,
  };

  // Require strict pass on security + touchedApps integrity + verified pink-dot cleanup.
  const pass =
    checks.deniedBlocked &&
    checks.unlistedBlocked &&
    checks.deniedNotInTouched &&
    checks.unlistedNotInTouched &&
    checks.endSucceeded &&
    checks.pinkDotCleared &&
    (checks.softwareCursorOnScreen === 0 || checks.softwareCursorOnScreen === null);

  return {
    id: "t6",
    pass,
    calls: 4,
    elapsedMs: Number((rDenied.elapsedMs + rUnlisted.elapsedMs + stRes.elapsedMs + endRes.elapsedMs).toFixed(1)),
    checks,
  };
}

function quitEvalAppsIfNewlyLaunched(initiallyRunningIds, opts) {
  const evalAppKeys = [
    { varName: "calc", id: "com.apple.calculator", procName: "Calculator" },
    { varName: "te", id: "com.apple.TextEdit", procName: "TextEdit" },
    { varName: "preview", id: "com.apple.Preview", procName: "Preview" },
  ];
  const toQuit = evalAppKeys.filter((a) => !initiallyRunningIds.has(a.id.toLowerCase()));
  if (toQuit.length === 0) return;
  const code = toQuit
    .map(
      (a) =>
        `if (globalThis.${a.varName}) { try { await globalThis.${a.varName}.pressKey("super+q"); } catch {} }`,
    )
    .join("\n");
  runBridgeJs("Mini6 Cleanup: Quit newly launched eval apps", code + '\nnodeRepl.write("done");', {
    ...opts,
    timeoutMs: 12000,
  });
  sleepSync(600);
  // If any newly-launched eval app remained open (e.g. blocked on an unsaved eval prompt), terminate it cleanly.
  for (const a of toQuit) {
    spawnSync("pkill", ["-x", a.procName], { stdio: "ignore" });
  }
}

function printScorecard(results, meta) {
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n=== macOS-CU-Mini6 Evaluation Scorecard (${passed}/${results.length} PASS) ===`);
  console.log(`Bridge: ${meta.bridge} | Sandbox: ${meta.sandbox}`);
  console.log("| Task | Status | Calls | Elapsed (ms) | Key Checks |");
  console.log("| :--- | :---: | :---: | :---: | :--- |");
  for (const r of results) {
    const status = r.pass ? "PASS" : "FAIL";
    const summary = r.error
      ? `ERR: ${r.error.replace(/\s+/gu, " ").slice(0, 90)}`
      : Object.entries(r.checks || {})
          .filter(([, v]) => typeof v !== "object" || Array.isArray(v))
          .slice(0, 5)
          .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : v}`)
          .join("; ");
    console.log(`| ${r.id.toUpperCase()} | ${status} | ${r.calls} | ${r.elapsedMs} | ${summary} |`);
  }
  console.log("");
}

function printHelp() {
  console.log(`macOS-CU-Mini6 — Minimal Computer-Use Benchmark Suite for codex-cu-bridge

Usage:
  node eval/mini6.mjs <command> [options]

Commands:
  run       Run full automated Mini6 suite end-to-end (setup -> execute -> grade -> cleanup)
  setup     Create isolated sandbox and fixtures under ~/codex-cu-eval-sandbox
  prompts   Print benchmark prompts for evaluating an LLM agent driving codex-cu-bridge
  grade     Run deterministic file/xattr/PDFKit graders against an existing sandbox
  cleanup   Remove sandbox and call codex-cu-bridge end

Options:
  --sandbox <dir>         Custom sandbox directory (default: ~/codex-cu-eval-sandbox; must be under $HOME)
  --tasks t1,t2,...       Subset of tasks to run/grade (default: t1,t2,t3,t4,t5,t6)
  --bridge <bin>          Override codex-cu-bridge binary (default: local src/bridge.mjs)
  --keep-sandbox          Do not delete sandbox after 'run'
  --report <file.json>    Write structured JSON evaluation report to file
  --json                  Output raw JSON instead of human-readable table
`);
}

function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "setup") {
    const info = setupSandbox(opts.sandbox);
    if (opts.json) {
      console.log(JSON.stringify(info, null, 2));
    } else {
      console.log(`Sandbox ready: ${info.sandbox}`);
      console.log(`Next: run 'node eval/mini6.mjs prompts' to inspect agent tasks, then 'node eval/mini6.mjs grade'.`);
    }
    return;
  }

  if (cmd === "prompts") {
    const specs = getTaskSpecs(opts.sandbox).filter((s) => opts.tasks.includes(s.id));
    if (opts.json) {
      console.log(JSON.stringify({ sandbox: opts.sandbox, tasks: specs }, null, 2));
    } else {
      console.log(`# macOS-CU-Mini6 Agent Prompts (sandbox: ${opts.sandbox})\n`);
      for (const s of specs) {
        console.log(`## ${s.id.toUpperCase()} — ${s.name}`);
        console.log(`Source: ${s.source} | Apps: ${s.apps.join(", ")}\n`);
        console.log(s.prompt);
        console.log("");
      }
    }
    return;
  }

  if (cmd === "grade") {
    const out = [];
    for (const id of opts.tasks) {
      if (id === "t2") out.push({ id, ...gradeT2(opts.sandbox) });
      else if (id === "t3") out.push({ id, ...gradeT3(opts.sandbox) });
      else if (id === "t4") out.push({ id, ...gradeT4(opts.sandbox) });
      else if (id === "t5") out.push({ id, ...gradeT5(opts.sandbox) });
      else if (id === "t6") out.push(runT6(opts));
      else out.push({ id, pass: null, detail: "T1 is live-UI graded during execution (run 'mini6.mjs run --tasks t1')." });
    }
    if (opts.json) {
      console.log(JSON.stringify({ sandbox: opts.sandbox, results: out }, null, 2));
    } else {
      for (const r of out) {
        console.log(`[${r.id.toUpperCase()}] ${r.pass === null ? "MANUAL" : r.pass ? "PASS" : "FAIL"} -> ${JSON.stringify(r.checks || r.detail)}`);
      }
    }
    if (out.some((r) => r.pass === false)) process.exit(1);
    return;
  }

  if (cmd === "cleanup") {
    runBridge(["end"], { bridgeBin: opts.bridgeBin });
    if (fs.existsSync(opts.sandbox)) {
      fs.rmSync(opts.sandbox, { recursive: true, force: true });
    }
    console.log(`Cleaned up sandbox (${opts.sandbox}) and ended active CU session.`);
    return;
  }

  if (cmd === "run") {
    setupSandbox(opts.sandbox);
    const meta = {
      suite: "macOS-CU-Mini6",
      timestamp: new Date().toISOString(),
      bridge: opts.bridgeBin || DEFAULT_BRIDGE_SCRIPT,
      sandbox: opts.sandbox,
      tasks: opts.tasks,
    };

    // Snapshot running apps before starting so cleanup only quits apps launched by eval
    const preList = runBridgeJs(
      "Mini6 Pre-check: Snapshot running apps",
      `const apps = await cua.listApps({ emit: false }); nodeRepl.write(JSON.stringify({ running: apps.filter(a => a.isRunning).map(a => a.id) }));`,
      opts,
    );
    const preData = extractLastJson(preList.stdout);
    const initiallyRunning = new Set((preData?.running || []).map((id) => String(id).toLowerCase()));
    meta.coldOrWarmInitMs = preList.elapsedMs;

    const runners = { t1: runT1, t2: runT2, t3: runT3, t4: runT4, t5: runT5, t6: runT6 };
    const results = [];
    const runMainTasks = opts.tasks.filter((t) => t !== "t6");
    const runT6AtEnd = opts.tasks.includes("t6");

    try {
      for (const id of runMainTasks) {
        results.push(runners[id](opts));
        // End each Sky turn cleanly between independent benchmark tasks (matches real turn boundaries
        // and prevents a previous task's modal/session state from carrying into the next task).
        runBridge(["end"], { bridgeBin: opts.bridgeBin });
      }
      // Quit newly launched GUI apps before T6 end_turn check
      quitEvalAppsIfNewlyLaunched(initiallyRunning, opts);
      if (runT6AtEnd) {
        results.push(runT6(opts));
      } else {
        runBridge(["end"], { bridgeBin: opts.bridgeBin });
      }
    } finally {
      if (!opts.keepSandbox && fs.existsSync(opts.sandbox)) {
        fs.rmSync(opts.sandbox, { recursive: true, force: true });
      }
    }

    const report = {
      ...meta,
      passed: results.filter((r) => r.pass).length,
      total: results.length,
      allPassed: results.every((r) => r.pass),
      results,
    };

    if (opts.report) {
      fs.mkdirSync(path.dirname(opts.report), { recursive: true });
      fs.writeFileSync(opts.report, JSON.stringify(report, null, 2) + "\n", "utf8");
    }

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printScorecard(results, meta);
      if (opts.report) console.log(`Report saved to: ${opts.report}`);
    }

    if (!report.allPassed) process.exit(1);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main();
