#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${1:-$ROOT_DIR/dist}"

cd "$ROOT_DIR"
uv sync --extra desktop
uv run --extra desktop python -m rice_paddy.cli app dmg --out "$OUT_DIR"
