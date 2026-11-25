#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
CACHE_DIR="${HOME}/Library/Caches/codex-cu-bridge"
TARGET_BIN="${BIN_DIR}/codex-cu-bridge"
INSTALL_SKILLS=false

for arg in "$@"; do
  case "$arg" in
    --skills|--install-skills)
      INSTALL_SKILLS=true
      ;;
    -h|--help)
      cat <<'EOF'
Usage: ./install.sh [--skills]

Installs the `codex-cu-bridge` CLI launcher into ~/.local/bin/codex-cu-bridge
and precompiles the optional macOS menu bar inspector binary into
~/Library/Caches/codex-cu-bridge/sky-menu-inspector.

Options:
  --skills    Also symlink skills/codex-cu-bridge into detected agent skill dirs
              (~/.gemini/config/skills, ~/.cursor/skills, ~/.claude/skills, ~/.agents/skills)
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

cat <<EOF

Done! Quick test:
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
