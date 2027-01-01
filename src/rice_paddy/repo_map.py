"""Zero-LLM compact codebase symbol map (.rice-paddy/repo_map.md) for Turn-1 orientation.

Eliminates 6-10 redundant `rg`/`read_file` discovery turns at the start of every
fresh agent session, and only rewrites when content changes so KV-cache prefixes
stay byte-identical between merges.
"""

from __future__ import annotations

import os
import re
from pathlib import Path

from .config import paddy_dir

_SKIP_DIRS = {
    ".git",
    ".rice-paddy",
    ".factory",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    "target",
    ".pytest_cache",
    ".mypy_cache",
    ".next",
    "coverage",
}
_SOURCE_EXTS = {".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".rs", ".kt", ".swift"}

_TS_EXPORT_RE = re.compile(
    r"^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum)\s+([A-Za-z_][A-Za-z0-9_]*)",
    re.MULTILINE,
)
_PY_SYMBOL_RE = re.compile(
    r"^(?:async\s+def|def|class)\s+([A-Za-z][A-Za-z0-9_]*)",
    re.MULTILINE,
)
_GO_SYMBOL_RE = re.compile(
    r"^(?:func(?:\s*\([^)]*\))?\s+|type\s+)([A-Z][A-Za-z0-9_]*)",
    re.MULTILINE,
)
_RS_SYMBOL_RE = re.compile(
    r"^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)",
    re.MULTILINE,
)


def _extract_public_symbols(path: Path, text: str, max_symbols: int = 6) -> list[str]:
    ext = path.suffix.lower()
    if ext in {".ts", ".tsx", ".js", ".jsx"}:
        pat = _TS_EXPORT_RE
    elif ext == ".py":
        pat = _PY_SYMBOL_RE
    elif ext == ".go":
        pat = _GO_SYMBOL_RE
    elif ext == ".rs":
        pat = _RS_SYMBOL_RE
    else:
        return []
    seen: list[str] = []
    for m in pat.finditer(text):
        sym = m.group(1)
        if sym not in seen:
            seen.append(sym)
            if len(seen) >= max_symbols:
                break
    return seen


def _is_test_relpath(rel: str, name: str) -> bool:
    low = rel.lower()
    lname = name.lower()
    return (
        low.startswith(("tests/", "test/"))
        or "/tests/" in low
        or "/__tests__/" in low
        or ".test." in lname
        or ".spec." in lname
        or lname.startswith("test_")
        or lname.endswith(("_test.py", "_test.go", "_test.rs"))
    )


def generate_repo_map(repo_path: Path, *, max_modules: int = 35, max_chars: int = 2800) -> str:
    """Build a compact markdown symbol map of the repository's production modules."""
    root = repo_path.resolve()
    modules: list[tuple[int, str, list[str]]] = []
    test_stems: dict[str, str] = {}

    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in _SKIP_DIRS)
        for fname in sorted(filenames):
            p = Path(dirpath) / fname
            if p.suffix.lower() not in _SOURCE_EXTS:
                continue
            rel = str(p.relative_to(root)).replace("\\", "/")
            if _is_test_relpath(rel, fname):
                stem = p.stem.lower()
                for strip in (".test", ".spec", "_test"):
                    stem = stem.replace(strip, "")
                if stem.startswith("test_"):
                    stem = stem[5:]
                test_stems.setdefault(stem, rel)
                continue
            try:
                text = p.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            loc = text.count("\n") + (1 if text else 0)
            syms = _extract_public_symbols(p, text)
            modules.append((loc, rel, syms))

    if not modules:
        return ""

    modules.sort(key=lambda item: (-item[0], item[1]))
    lines = ["# Repository Symbol Map (auto-generated, zero-LLM)"]
    for loc, rel, syms in modules[:max_modules]:
        stem = Path(rel).stem.lower()
        sym_str = f" — exports: {', '.join(syms)}" if syms else ""
        test_str = f" [tests: {test_stems[stem]}]" if stem in test_stems else ""
        candidate = f"- `{rel}` ({loc}L){sym_str}{test_str}"
        if sum(len(x) + 1 for x in lines) + len(candidate) + 1 > max_chars:
            lines.append(f"- ... ({len(modules) - len(lines) + 1} more modules)")
            break
        lines.append(candidate)
    return "\n".join(lines) + "\n"


def refresh_repo_map(repo_path: Path) -> Path | None:
    """Write `.rice-paddy/repo_map.md` only when content changes (preserves KV cache)."""
    content = generate_repo_map(repo_path)
    if not content:
        return None
    out_path = paddy_dir(repo_path) / "repo_map.md"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.exists():
        try:
            if out_path.read_text(encoding="utf-8") == content:
                return out_path
        except OSError:
            pass
    tmp = out_path.with_suffix(".md.tmp")
    tmp.write_text(content, encoding="utf-8")
    tmp.replace(out_path)
    return out_path


def read_repo_map(
    repo_path: Path,
    *,
    fallback_repo_path: Path | None = None,
    max_chars: int = 2800,
) -> str:
    """Read `.rice-paddy/repo_map.md` (with fallback to main repo for isolated worktrees)."""
    roots = [repo_path]
    if fallback_repo_path is not None and fallback_repo_path.resolve() != repo_path.resolve():
        roots.append(fallback_repo_path)
    for root in roots:
        p = paddy_dir(root) / "repo_map.md"
        if p.exists():
            try:
                text = p.read_text(encoding="utf-8", errors="ignore").strip()
            except OSError:
                continue
            if text:
                return text[:max_chars] + ("\n... (repo_map truncated)" if len(text) > max_chars else "")
    return ""
