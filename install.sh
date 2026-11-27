#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
CACHE_DIR="${HOME}/Library/Caches/codex-cu-bridge"
TARGET_BIN="${BIN_DIR}/codex-cu-bridge"
INSTALL_SKILLS=false
INSTALL_HOOKS=false

for arg in "$@"; do
  case "$arg" in
    --skills|--install-skills)
      INSTALL_SKILLS=true
      ;;
    --hooks|--install-hooks)
      INSTALL_HOOKS=true
      ;;
    -h|--help)
      cat <<'EOF'
Usage: ./install.sh [--skills] [--hooks]

Installs the `codex-cu-bridge` CLI launcher into ~/.local/bin/codex-cu-bridge
and precompiles the optional macOS menu bar inspector binary into
~/Library/Caches/codex-cu-bridge/sky-menu-inspector.

Options:
  --skills    Also symlink skills/codex-cu-bridge into detected agent skill dirs
              (~/.gemini/config/skills, ~/.cursor/skills, ~/.claude/skills, ~/.agents/skills)
  --hooks     Register Stop cleanup hooks (`codex-cu-bridge hook stop`) into detected
              ~/.gemini/config/hooks.json and ~/.claude/settings.json (with .bak backup)
EOF
      exit 0
      ;;
  esac
done

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: node (>=18) not found in PATH." >&2
  exit 1
fi

mkdir -p "$BIN_DIR" "$CACHE_DIR"
chmod +x "${REPO_DIR}/src/bridge.mjs"

# Write a thin launcher pinning the resolved Node binary so GUI MCP hosts
# (Antigravity, Cursor, Claude Desktop) work even with a minimal non-login PATH.
cat > "$TARGET_BIN" <<EOF
#!/usr/bin/env bash
exec "${NODE_BIN}" "${REPO_DIR}/src/bridge.mjs" "\$@"
EOF
chmod +x "$TARGET_BIN"
echo "Installed CLI launcher: ${TARGET_BIN} -> ${REPO_DIR}/src/bridge.mjs"

if [ "$(uname -s)" = "Darwin" ] && command -v swiftc >/dev/null 2>&1; then
  swiftc -O "${REPO_DIR}/native/sky-menu-inspector.swift" -o "${CACHE_DIR}/sky-menu-inspector"
  echo "Compiled native helper: ${CACHE_DIR}/sky-menu-inspector"
else
  echo "Skipped compiling native/sky-menu-inspector.swift (requires macOS + Xcode Command Line Tools)."
fi

# Stop any stale background daemon so the next invocation boots the updated version
"${TARGET_BIN}" stop >/dev/null 2>&1 || true

if [ "$INSTALL_SKILLS" = true ]; then
  SKILL_SRC="${REPO_DIR}/skills/codex-cu-bridge"
  for dir in \
    "${HOME}/.gemini/config/skills" \
    "${HOME}/.cursor/skills" \
    "${HOME}/.claude/skills" \
    "${HOME}/.agents/skills"; do
    if [ -d "$(dirname "$dir")" ]; then
      mkdir -p "$dir"
      dst="${dir}/codex-cu-bridge"
      if [ -d "$dst" ] && [ ! -L "$dst" ]; then
        rm -rf "$dst"
      fi
      ln -sfn "$SKILL_SRC" "$dst"
      echo "Linked skill: ${dst} -> ${SKILL_SRC}"
    fi
  done
fi

if [ "$INSTALL_HOOKS" = true ]; then
  "${NODE_BIN}" - "$HOME" "$TARGET_BIN" <<'NODE'
const fs = require("fs");
const path = require("path");

const home = process.argv[2];
const targetBin = process.argv[3];
const hookCmd = `${targetBin} hook stop`;

function readJsonOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return {};
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeWithBackup(filePath, obj) {
  if (fs.existsSync(filePath)) {
    fs.copyFileSync(filePath, `${filePath}.bak`);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n", "utf8");
}

const geminiConfigDir = path.join(home, ".gemini", "config");
if (fs.existsSync(geminiConfigDir)) {
  const hooksPath = path.join(geminiConfigDir, "hooks.json");
  const hooks = readJsonOrEmpty(hooksPath);
  hooks["codex-cu-bridge-cleanup"] = {
    Stop: [
      {
        type: "command",
        command: hookCmd,
        timeout: 5,
      },
    ],
  };
  writeWithBackup(hooksPath, hooks);
  console.log(`Updated Antigravity Stop hook: ${hooksPath}`);
}

const claudeDir = path.join(home, ".claude");
if (fs.existsSync(claudeDir)) {
  const settingsPath = path.join(claudeDir, "settings.json");
  const settings = readJsonOrEmpty(settingsPath);
  if (!settings.hooks || typeof settings.hooks !== "object") settings.hooks = {};
  if (!Array.isArray(settings.hooks.Stop)) settings.hooks.Stop = [];
  const alreadyPresent = settings.hooks.Stop.some(
    (entry) =>
      Array.isArray(entry?.hooks) &&
      entry.hooks.some((h) => h && typeof h.command === "string" && h.command.includes("hook stop")),
  );
  if (!alreadyPresent) {
    settings.hooks.Stop.push({
      hooks: [
        {
          type: "command",
          command: hookCmd,
          timeout: 5,
        },
      ],
    });
    writeWithBackup(settingsPath, settings);
    console.log(`Updated Claude Code Stop hook: ${settingsPath}`);
  } else {
    console.log(`Claude Code Stop hook already present: ${settingsPath}`);
  }
}
NODE
fi

cat <<EOF

Done! Quick test:
  ${TARGET_BIN} doctor
  ${TARGET_BIN} status
  ${TARGET_BIN} js 'const apps = await cua.listApps({emit:false}); nodeRepl.write(JSON.stringify(apps.filter(a=>a.isRunning).map(a=>({name:a.displayName,id:a.id}))));'

MCP server config snippet (for Antigravity / Cursor / Claude Code):
  {
    "mcpServers": {
      "codex-cu": {
        "command": "${TARGET_BIN}",
        "args": ["mcp"]
      }
    }
  }
EOF
