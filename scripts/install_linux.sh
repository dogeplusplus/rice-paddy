#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${RICE_PADDY_REPO_URL:-https://github.com/dogeplusplus/rice-paddy.git}"
SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required. Install git with your package manager and re-run." >&2
  exit 1
fi

if ! command -v uv >/dev/null 2>&1; then
  echo "Installing uv (Python runtime manager) into ~/.local/bin..."
  curl -LsSf https://astral.sh/uv/install.sh | sh
  export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
fi

if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/../pyproject.toml" ]; then
  LOCAL_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
  echo "Installing Rice Paddy from local checkout: $LOCAL_ROOT"
  uv tool install --force --editable "$LOCAL_ROOT"
else
  echo "Installing Rice Paddy from $REPO_URL"
  uv tool install --force "git+$REPO_URL"
fi

echo "Registering Linux desktop application entry..."
rice-paddy app install

echo ""
echo "Rice Paddy is installed."
echo "Open 'Rice Paddy' from your desktop application launcher, or run:"
echo "  rice-paddy app"
