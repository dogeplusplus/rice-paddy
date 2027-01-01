"""Living, Docs-Engineer-grade Codebase Documentation & layered architecture generator.

Auto-evolves whenever changes merge into `main`, generating both:
1. A clean, comprehensive `.rice-paddy/CODEBASE_GUIDE.md` for human engineers
   (Product Overview & Tech Stack, Start-Here Reading Order, System Walkthrough &
   Mermaid Architecture, Features & Views, Core Data Models, API Routes & CLI,
   Modules & Public Interfaces, Verification & Known Rules).
2. Rich structured JSON for the searchable Codebase Guide reader in the dashboard.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from .config import db_path, load_config, paddy_dir
from .db import FactoryDB, utc_now_iso
from .git_ops import _git
from .memory import LearningsStore
from .milestones import MilestoneStore

LAYER_SPECS: list[tuple[str, str, str]] = [
    ("ui", "Interface & Views", "Pages, interactive UI components, styles, and CLI entrypoints"),
    ("app", "Orchestration & API", "HTTP route handlers, servers, workflows, and controllers"),
    ("core", "Domain & Business Logic", "Calculations, rules, domain types, and verification engines"),
    ("infra", "Data & Integrations", "Database persistence, git/external clients, and runtime adapters"),
]

_LAYER_ORDER = {key: idx for idx, (key, _, _) in enumerate(LAYER_SPECS)}

_UI_TOKENS = (
    "ui", "view", "views", "page", "pages", "component", "components",
    "static", "cli", "app", "main", "index", "kanban", "panel", "modal",
    "header", "footer", "theme", "layout", "frontend", "web", "login", "form",
)
_APP_TOKENS = (
    "orchestrator", "server", "dashboard", "api", "route", "routes", "router",
    "controller", "controllers", "service", "services", "handler", "handlers",
    "workflow", "hook", "hooks", "middleware", "pipeline", "runner",
)
_INFRA_TOKENS = (
    "db", "database", "store", "storage", "cache", "sql", "sqlite", "repo",
    "repository", "client", "clients", "adapter", "adapters", "harness",
    "sandbox", "git_ops", "git", "memory", "repo_map", "codebase_guide",
    "config", "fs", "io", "network", "http", "browser_eval", "auth", "ingest",
)


def classify_architecture_layer(path: str, archetype: str = "", name: str = "") -> str:
    """Classify a source module into one of 4 architectural layers: ui | app | core | infra."""
    low_path = path.lower().replace("\\", "/")
    parts = [p for p in re.split(r"[/._\-]+", low_path) if p]
    stem = (name or Path(path).stem).lower()

    if "/api/" in f"/{low_path}" or stem == "route":
        return "app"
    if (
        stem in ("types", "models", "model", "schema", "schemas", "categories", "emergency-fund", "budget", "analytics")
        or "/analytics/" in f"/{low_path}"
        or "/domain/" in f"/{low_path}"
        or "/models/" in f"/{low_path}"
    ):
        return "core"
    if (
        stem in ("cli", "main", "index", "app", "kanban", "page", "layout", "globals", "modern")
        or "/components/" in f"/{low_path}"
        or "/pages/" in f"/{low_path}"
        or "/views/" in f"/{low_path}"
        or "/static/" in f"/{low_path}"
        or low_path.endswith((".tsx", ".jsx", ".css"))
    ):
        return "ui"
    if (
        stem in ("orchestrator", "dashboard", "server", "api", "router", "routes")
        or "/services/" in f"/{low_path}"
        or "/routes/" in f"/{low_path}"
    ):
        return "app"
    if (
        stem in (
            "db", "git_ops", "harness", "sandbox", "memory", "config",
            "budget", "repo_map", "codebase_guide", "browser_eval", "auth",
        )
        or "/adapters/" in f"/{low_path}"
        or "/storage/" in f"/{low_path}"
        or "/clients/" in f"/{low_path}"
        or "db" in parts
        or "sqlite" in parts
    ):
        return "infra"

    if archetype in ("gate", "pavilion", "workshop") or any(tok in parts for tok in _UI_TOKENS):
        return "ui"
    if archetype in ("hall",) or any(tok in parts for tok in _APP_TOKENS):
        return "app"
    if archetype in ("granary", "bridge") or any(tok in parts for tok in _INFRA_TOKENS):
        return "infra"
    return "core"


def _one_line(text: str, max_len: int = 160) -> str:
    cleaned = " ".join((text or "").split()).strip()
    if len(cleaned) <= max_len:
        return cleaned
    return cleaned[: max_len - 1].rstrip(" ,;:-") + "…"


def _clean_params(raw_params: str, max_len: int = 44) -> str:
    cleaned = " ".join(raw_params.split()).strip()
    if not cleaned:
        return ""
    parts: list[str] = []
    for piece in cleaned.split(","):
        p = piece.strip()
        if not p or p in ("self", "cls", "*"):
            continue
        p = p.split("=", 1)[0].strip()
        p = p.split(":", 1)[0].strip()
        if p and p not in ("self", "cls"):
            parts.append(p)
    joined = ", ".join(parts[:4])
    if len(parts) > 4:
        joined += ", …"
    if len(joined) > max_len:
        joined = joined[: max_len - 1].rstrip() + "…"
    return joined


_TRAILING_STOP = {
    "the", "a", "an", "of", "in", "on", "to", "for", "from", "with",
    "by", "and", "or", "as", "into", "at", "that", "which", "their", "its",
}


def _derive_bullet_title(sentence: str) -> str:
    """Turn an un-headed feature bullet into a crisp, complete human title (never mid-phrase)."""
    s = re.sub(
        r"^(?:Let\s+the\s+user|Allow\s+(?:the\s+)?users?\s+to|Enable\s+users?\s+to)\s+",
        "",
        sentence,
        flags=re.IGNORECASE,
    ).strip()
    if s:
        s = s[0].upper() + s[1:]
    for sep in (";", " — ", " – ", " - ", " without ", " with ", " from ", " through ", " via ", " as ", " before ", " then ", ", "):
        idx = s.find(sep)
        if 14 <= idx <= 56:
            cand = s[:idx].strip(" ,;:-.")
            words = cand.split()
            while len(words) > 2 and words[-1].lower() in _TRAILING_STOP:
                words.pop()
            if words:
                if words[-1].endswith("'s"):
                    words[-1] = words[-1][:-2]
                return " ".join(words)
    words = s.split()[:7]
    while len(words) > 2 and words[-1].lower() in _TRAILING_STOP:
        words.pop()
    if words and words[-1].endswith("'s"):
        words[-1] = words[-1][:-2]
    return " ".join(words).rstrip(".,;:-")


def _extract_doc_overview_and_features(repo_path: Path) -> tuple[str, list[dict[str, str]]]:
    """Read README.md / PRODUCT.md / SPEC.md to capture authentic human product context."""
    intro_para = ""
    doc_features: list[dict[str, str]] = []
    seen_titles: set[str] = set()

    for fname in ("PRODUCT.md", "README.md", "SPEC.md"):
        doc_path = repo_path / fname
        if not doc_path.is_file():
            continue
        try:
            raw = doc_path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue

        lines = raw.splitlines()
        # Extract first meaningful prose paragraph (skipping title/badges/code blocks)
        if not intro_para:
            para_lines: list[str] = []
            in_code = False
            for ln in lines:
                s = ln.strip()
                if s.startswith("```"):
                    in_code = not in_code
                    continue
                if in_code:
                    continue
                if not s:
                    if para_lines:
                        break
                    continue
                if s.startswith(("#", "![", "[![", "---", ">", "|", "- ", "* ", "<!--")):
                    if para_lines:
                        break
                    continue
                clean_ln = re.sub(r"<!--.*?-->", "", s).strip()
                if not clean_ln:
                    continue
                para_lines.append(re.sub(r"[`*_]", "", clean_ln))
                if len(" ".join(para_lines)) >= 220:
                    break
            candidate = _one_line(" ".join(para_lines), max_len=240)
            if len(candidate) >= 24:
                intro_para = candidate

        # Extract feature/capability bullets and H2/H3 feature sections
        cur_section = ""
        in_code = False
        for ln in lines:
            s = ln.strip()
            if s.startswith("```"):
                in_code = not in_code
                continue
            if in_code:
                continue
            if s.startswith("## "):
                cur_section = s[3:].strip().lower()
                continue
            if re.match(r"^(?:[-*]|\d+\.)\s+", s):
                # Prefer bullets under feature/overview/product/capabilities/what/views sections or bold-titled bullets
                bullet = re.sub(r"^(?:[-*]|\d+\.)\s+", "", s).strip()
                m_bold = re.match(r"^\*\*([^*]{3,52})\*\*[\s:—–-]+(.+)$", bullet)
                if m_bold:
                    title = m_bold.group(1).strip()
                    desc = _one_line(re.sub(r"[`*_]", "", m_bold.group(2)), 180)
                elif any(k in cur_section for k in ("feature", "capabilit", "what", "view", "core", "workflow", "module", "goal", "overview")):
                    clean = re.sub(r"[`*_]", "", bullet)
                    if clean.lower().startswith("never "):
                        continue
                    if ":" in clean and len(clean.split(":", 1)[0]) <= 46:
                        title, desc = clean.split(":", 1)
                        title, desc = title.strip(), _one_line(desc, 190)
                    else:
                        title = _derive_bullet_title(clean)
                        desc = _one_line(clean, 210)
                else:
                    continue
                key = title.lower()
                if len(title) >= 4 and key not in seen_titles and len(doc_features) < 10:
                    seen_titles.add(key)
                    doc_features.append({"title": title, "description": desc, "area": "product", "files": []})

    return intro_para, doc_features


def _detect_tech_stack(repo_path: Path, rel_paths: list[str]) -> list[dict[str, str]]:
    """Detect concrete languages, frameworks, test runners, and storage across root & subpackages."""
    stack: list[dict[str, str]] = []
    seen: set[str] = set()

    def _add(name: str, role: str) -> None:
        key = name.lower()
        if key not in seen:
            seen.add(key)
            stack.append({"name": name, "role": role})

    # Inspect package.json files (root + immediate subdirs like frontend/, web/, client/, server/)
    pkg_candidates = [repo_path / "package.json"]
    for sub in ("frontend", "web", "client", "app", "server", "api", "packages/web"):
        p = repo_path / sub / "package.json"
        if p.is_file():
            pkg_candidates.append(p)

    for pkg in pkg_candidates:
        if not pkg.is_file():
            continue
        try:
            data = json.loads(pkg.read_text(encoding="utf-8"))
        except Exception:
            continue
        deps = {**(data.get("dependencies") or {}), **(data.get("devDependencies") or {})}
        dep_map = [
            ("next", "Next.js", "Web framework"),
            ("react", "React", "UI library"),
            ("vue", "Vue", "UI framework"),
            ("svelte", "Svelte", "UI framework"),
            ("typescript", "TypeScript", "Typed JS"),
            ("tailwindcss", "Tailwind CSS", "Styling"),
            ("recharts", "Recharts", "Charts"),
            ("three", "Three.js", "3D rendering"),
            ("express", "Express", "HTTP server"),
            ("fastify", "Fastify", "HTTP server"),
            ("hono", "Hono", "HTTP server"),
            ("prisma", "Prisma", "ORM"),
            ("drizzle-orm", "Drizzle", "SQL ORM"),
            ("better-sqlite3", "SQLite", "Local database"),
            ("vitest", "Vitest", "Test runner"),
            ("jest", "Jest", "Test runner"),
            ("playwright", "Playwright", "Browser E2E"),
            ("@playwright/test", "Playwright", "Browser E2E"),
        ]
        for key, label, role in dep_map:
            if key in deps:
                ver = str(deps[key]).lstrip("^~>=")
                ver_short = ver.split(".")[0] if ver and ver[0].isdigit() else ""
                _add(f"{label} {ver_short}".strip(), role)

    # Inspect pyproject.toml / requirements.txt (root + backend/)
    py_candidates = [
        repo_path / "pyproject.toml",
        repo_path / "requirements.txt",
        repo_path / "backend" / "pyproject.toml",
        repo_path / "backend" / "requirements.txt",
    ]
    py_text = ""
    for p in py_candidates:
        if p.is_file():
            try:
                py_text += "\n" + p.read_text(encoding="utf-8", errors="ignore").lower()
            except OSError:
                pass
    if py_text or any(r.endswith(".py") for r in rel_paths):
        _add("Python", "Backend / CLI")
        for key, label, role in (
            ("fastapi", "FastAPI", "Python API"),
            ("flask", "Flask", "Python API"),
            ("django", "Django", "Web framework"),
            ("pydantic", "Pydantic", "Data validation"),
            ("sqlalchemy", "SQLAlchemy", "SQL ORM"),
            ("pytest", "Pytest", "Test runner"),
            ("pandas", "Pandas", "Data processing"),
            ("uvicorn", "Uvicorn", "ASGI server"),
        ):
            if key in py_text:
                _add(label, role)

    if any(r.endswith(".go") for r in rel_paths) or (repo_path / "go.mod").is_file():
        _add("Go", "Backend")
    if any(r.endswith(".rs") for r in rel_paths) or (repo_path / "Cargo.toml").is_file():
        _add("Rust", "Systems / Core")

    # Detect SQLite usage in source
    if "sqlite" not in seen:
        for rel in rel_paths[:20]:
            try:
                txt = (repo_path / rel).read_text(encoding="utf-8", errors="ignore")[:2000].lower()
            except OSError:
                continue
            if "sqlite3" in txt or "better-sqlite3" in txt or ".sqlite" in txt or ".db" in txt:
                _add("SQLite", "Persistence")
                break

    return stack[:10]


def _extract_module_interfaces(file_path: Path, limit: int = 8) -> list[dict[str, str]]:
    """Extract public classes, functions, React components, hooks, and types from a source file."""
    try:
        text = file_path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []

    ext = file_path.suffix.lower()
    items: list[dict[str, str]] = []
    seen: set[str] = set()

    def _add(name: str, kind: str, sig: str) -> None:
        if not name or name.startswith("_") or name in seen or len(items) >= limit:
            return
        seen.add(name)
        items.append({"name": name, "kind": kind, "signature": sig})

    if ext == ".py":
        for m in re.finditer(r"^class\s+([A-Z][A-Za-z0-9_]*)(?:\(([^)\n]*)\))?:", text, re.MULTILINE):
            base = (m.group(2) or "").strip()
            sig = f"{m.group(1)}({base})" if base and len(base) <= 24 else m.group(1)
            _add(m.group(1), "class", sig)
        for m in re.finditer(
            r"^(?:async\s+)?def\s+([a-zA-Z][A-Za-z0-9_]*)\s*\(([^)]{0,220})\)",
            text,
            re.MULTILINE,
        ):
            name = m.group(1)
            params = _clean_params(m.group(2))
            _add(name, "fn", f"{name}({params})")
        if len(items) < 4:
            for m in re.finditer(
                r"^    (?:async\s+)?def\s+([a-zA-Z][A-Za-z0-9_]*)\s*\(([^)]{0,180})\)",
                text,
                re.MULTILINE,
            ):
                name = m.group(1)
                if name.startswith("_"):
                    continue
                params = _clean_params(m.group(2))
                _add(name, "method", f".{name}({params})")
    elif ext in (".ts", ".tsx", ".js", ".jsx"):
        for m in re.finditer(
            r"^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)",
            text,
            re.MULTILINE,
        ):
            _add(m.group(1), "class", m.group(1))
        for m in re.finditer(
            r"^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]{0,200})\)",
            text,
            re.MULTILINE,
        ):
            name = m.group(1)
            params = _clean_params(m.group(2))
            kind = "route" if name in ("GET", "POST", "PUT", "PATCH", "DELETE") else ("component" if ext in (".tsx", ".jsx") and name[0].isupper() else "fn")
            _add(name, kind, f"{name}({params})")
        for m in re.finditer(
            r"^\s*export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]{0,160})\)\s*=>",
            text,
            re.MULTILINE,
        ):
            name = m.group(1)
            params = _clean_params(m.group(2))
            kind = "component" if ext in (".tsx", ".jsx") and name[0].isupper() else "fn"
            _add(name, kind, f"{name}({params})")
        for m in re.finditer(
            r"^\s*export\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)",
            text,
            re.MULTILINE,
        ):
            _add(m.group(1), "type", m.group(1))
    elif ext == ".go":
        for m in re.finditer(r"^type\s+([A-Z][A-Za-z0-9_]*)\s+(?:struct|interface)", text, re.MULTILINE):
            _add(m.group(1), "type", m.group(1))
        for m in re.finditer(r"^func\s+([A-Z][A-Za-z0-9_]*)\s*\(([^)]{0,160})\)", text, re.MULTILINE):
            params = _clean_params(m.group(2))
            _add(m.group(1), "fn", f"{m.group(1)}({params})")
    elif ext == ".rs":
        for m in re.finditer(r"^pub\s+(?:struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)", text, re.MULTILINE):
            _add(m.group(1), "type", m.group(1))
        for m in re.finditer(r"^pub\s+(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]{0,160})\)", text, re.MULTILINE):
            params = _clean_params(m.group(2))
            _add(m.group(1), "fn", f"{m.group(1)}({params})")

    return items


def _extract_data_models(repo_path: Path, rel_paths: list[str], limit: int = 10) -> list[dict[str, Any]]:
    """Extract core domain entities (TS interfaces, Python dataclasses/BaseModel, SQL tables)."""
    models: list[dict[str, Any]] = []
    seen: set[str] = set()

    # Prioritize type/model/schema/db files first
    ordered = sorted(
        rel_paths,
        key=lambda r: (
            0 if any(k in r.lower() for k in ("types", "model", "schema", "db", "entity")) else 1,
            r,
        ),
    )

    for rel in ordered:
        p = repo_path / rel
        ext = p.suffix.lower()
        if ext not in (".ts", ".tsx", ".py", ".sql"):
            continue
        try:
            text = p.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue

        if ext in (".ts", ".tsx"):
            for m in re.finditer(r"export\s+interface\s+([A-Z][A-Za-z0-9_]*)\s*\{([^}]{1,900})\}", text):
                name = m.group(1)
                if name in seen or name.endswith(("Props", "State")):
                    continue
                fields = [
                    fm.group(1)
                    for fm in re.finditer(r"^\s*([a-zA-Z_][A-Za-z0-9_]*)\??\s*:", m.group(2), re.MULTILINE)
                ][:7]
                if len(fields) >= 2:
                    seen.add(name)
                    models.append({"name": name, "kind": "interface", "source": rel, "fields": fields})
                    if len(models) >= limit:
                        return models
        elif ext == ".py":
            for m in re.finditer(
                r"(?:@dataclass[^\n]*\n)?class\s+([A-Z][A-Za-z0-9_]*)(?:\(([^)\n]*)\))?:\s*\n((?:    [^\n]*\n){1,16})",
                text,
            ):
                name = m.group(1)
                if name in seen or name.startswith("_") or name.endswith("Handler"):
                    continue
                body = m.group(3)
                fields = [
                    fm.group(1)
                    for fm in re.finditer(r"^    ([a-z][a-z0-9_]*)\s*:\s*[^\n=]+", body, re.MULTILINE)
                ][:7]
                if len(fields) >= 2:
                    seen.add(name)
                    models.append({"name": name, "kind": "model", "source": rel, "fields": fields})
                    if len(models) >= limit:
                        return models
            # Also catch SQLite CREATE TABLE definitions in Python db modules
            for m in re.finditer(r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^;]{1,900})\)", text, re.IGNORECASE):
                tname = m.group(1)
                if tname.lower() in seen:
                    continue
                cols = [
                    cm.group(1)
                    for cm in re.finditer(r"^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s+(?:TEXT|INTEGER|REAL|BLOB|NUMERIC|BOOLEAN|TIMESTAMP)", m.group(2), re.MULTILINE | re.IGNORECASE)
                ][:7]
                if len(cols) >= 2:
                    seen.add(tname.lower())
                    models.append({"name": tname, "kind": "table", "source": rel, "fields": cols})
                    if len(models) >= limit:
                        return models

    return models


def _extract_pages_and_http_endpoints(
    repo_path: Path, rel_paths: list[str], limit: int = 24
) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    """Detect user-facing web pages and HTTP API routes across Next.js, Express, FastAPI, Flask, and stdlib."""
    pages: list[dict[str, str]] = []
    endpoints: list[dict[str, str]] = []
    seen_pages: set[str] = set()
    seen_ep: set[tuple[str, str]] = set()

    def _add_ep(method: str, route: str, source: str) -> None:
        m = method.upper()
        r = route.strip()
        if not r.startswith("/") or (m, r) in seen_ep or len(endpoints) >= limit:
            return
        seen_ep.add((m, r))
        endpoints.append({"method": m, "path": r, "source": source})

    # Also scan Next.js app/api/**/route.* and app/**/page.* directly so monorepo routes are never missed!
    scan_paths = list(rel_paths)
    seen_rel = set(scan_paths)
    for app_root in (repo_path / "app", repo_path / "src" / "app", repo_path / "frontend" / "app", repo_path / "frontend" / "src" / "app"):
        if not app_root.is_dir():
            continue
        for cand in sorted(app_root.rglob("*")):
            if not cand.is_file():
                continue
            if cand.name in ("route.ts", "route.js", "page.tsx", "page.jsx", "page.ts", "page.js"):
                rel = str(cand.relative_to(repo_path)).replace("\\", "/")
                if rel not in seen_rel:
                    seen_rel.add(rel)
                    scan_paths.append(rel)

    for rel in scan_paths:
        p = repo_path / rel
        if p.suffix.lower() not in (".py", ".ts", ".tsx", ".js", ".jsx"):
            continue
        low_rel = rel.lower().replace("\\", "/")
        try:
            text = p.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue

        # Next.js App Router pages
        if Path(low_rel).stem == "page" and "/app/" in f"/{low_rel}":
            after_app = low_rel.split("/app/", 1)[1]
            seg = re.sub(r"(?:^|/)page\.[^/]+$", "", after_app).strip("/")
            route = "/" if not seg else f"/{seg}"
            if route not in seen_pages:
                seen_pages.add(route)
                pages.append({"route": route, "source": rel, "label": "Home / Main Dashboard" if route == "/" else route.strip("/").replace("-", " ").title()})

        # Next.js App Router API routes (export async function GET/POST/PUT/PATCH/DELETE)
        if Path(low_rel).stem == "route" and "/api/" in f"/{low_rel}":
            seg = low_rel.split("/api/", 1)[1].rsplit("/route.", 1)[0]
            route = f"/api/{seg}"
            methods = re.findall(r"\bexport\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b", text)
            for meth in dict.fromkeys(methods):
                _add_ep(meth, route, rel)
            continue

        # Express / FastAPI / Flask / Hono style
        for m in re.finditer(
            r"""(?:@?\b(?:app|router|server|api)\.(get|post|put|patch|delete))\s*\(\s*["'](/[^"']+)["']""",
            text,
            re.IGNORECASE,
        ):
            _add_ep(m.group(1), m.group(2), rel)

        # Python BaseHTTPRequestHandler
        if "def do_GET" in text or "def do_POST" in text:
            current_method = "GET"
            for line in text.splitlines():
                if "def do_GET" in line:
                    current_method = "GET"
                elif "def do_POST" in line:
                    current_method = "POST"
                elif "def do_DELETE" in line:
                    current_method = "DELETE"
                elif "def do_PUT" in line:
                    current_method = "PUT"
                m_eq = re.search(r"""path\s*==\s*["'](/api/[^"']+)["']""", line)
                if m_eq:
                    _add_ep(current_method, m_eq.group(1), rel)
                m_sw = re.search(r"""path\.startswith\(\s*["'](/api/[^"']+)["']\s*\)""", line)
                if m_sw:
                    suffix_m = re.search(r"""path\.endswith\(\s*["'](/[^"']+)["']\s*\)""", line)
                    route = m_sw.group(1).rstrip("/") + "/:id" + (suffix_m.group(1) if suffix_m else "")
                    _add_ep(current_method, route, rel)

    return pages[:12], endpoints[:limit]


def _extract_cli_and_scripts(repo_path: Path, rel_paths: list[str], limit: int = 14) -> list[dict[str, str]]:
    """Detect CLI commands, Makefile targets, and npm/pnpm scripts across root & subpackages."""
    entries: list[dict[str, str]] = []
    seen: set[str] = set()

    def _add(cmd: str, desc: str, kind: str) -> None:
        if not cmd or cmd in seen or len(entries) >= limit:
            return
        seen.add(cmd)
        entries.append({"command": cmd, "description": desc, "kind": kind})

    # package.json scripts (root + frontend/web/backend)
    for prefix, pkg in [("", repo_path / "package.json"), ("frontend: ", repo_path / "frontend" / "package.json")]:
        if not pkg.is_file():
            continue
        try:
            data = json.loads(pkg.read_text(encoding="utf-8"))
            scripts = data.get("scripts") or {}
            runner = "pnpm" if (pkg.parent / "pnpm-lock.yaml").exists() else "npm run"
            for name in ("dev", "build", "test", "start", "lint", "typecheck"):
                if name in scripts:
                    cmd_str = f"{prefix}{runner} {name}" if runner == "npm run" else f"{prefix}pnpm {name}"
                    _add(cmd_str, _one_line(str(scripts[name]), 76), "script")
        except Exception:
            pass

    # Makefile key targets
    mk = repo_path / "Makefile"
    if mk.is_file():
        try:
            for m in re.finditer(r"^([a-zA-Z][a-zA-Z0-9_-]{1,24}):(?:\s*[^\n#]*)?(?:#\s*(.+))?$", mk.read_text(encoding="utf-8", errors="ignore"), re.MULTILINE):
                tgt = m.group(1)
                if tgt in ("dev", "run", "test", "build", "lint", "sync", "ingest", "setup", "start", "check"):
                    _add(f"make {tgt}", _one_line(m.group(2) or f"Run Makefile target '{tgt}'", 76), "make")
        except OSError:
            pass

    # Python argparse subcommands
    for rel in rel_paths:
        if not rel.endswith(".py"):
            continue
        low = rel.lower()
        if "cli" not in low and "main" not in low:
            continue
        try:
            text = (repo_path / rel).read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for m in re.finditer(
            r"""add_parser\(\s*["']([a-zA-Z0-9_-]+)["'](?:[^)]{0,160}?help\s*=\s*["']([^"']+)["'])?""",
            text,
            re.DOTALL,
        ):
            _add(m.group(1), _one_line(m.group(2) or "CLI subcommand", 76), "cli")

    return entries


def _detect_external_boundaries(
    repo_path: Path,
    rel_paths: list[str],
    endpoints: list[dict[str, str]],
    cli_entries: list[dict[str, str]],
) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    actors: list[dict[str, str]] = []
    externals: list[dict[str, str]] = []

    has_web = any(r.endswith((".html", ".tsx", ".jsx", ".css")) or "dashboard" in r.lower() for r in rel_paths)
    has_cli = any(e["kind"] == "cli" for e in cli_entries) or any("cli" in r.lower() for r in rel_paths)
    if has_web:
        actors.append({"id": "ext_browser", "label": "Web Browser", "detail": "Interactive UI"})
    if has_cli:
        actors.append({"id": "ext_cli", "label": "Developer CLI", "detail": "Terminal commands"})
    if endpoints and not has_web:
        actors.append({"id": "ext_http_client", "label": "API Clients", "detail": "HTTP / JSON"})
    if not actors:
        actors.append({"id": "ext_user", "label": "Caller / User", "detail": "Library / App entry"})

    joined_paths = " ".join(rel_paths).lower()
    sample_text = ""
    for rel in rel_paths[:18]:
        try:
            sample_text += "\n" + (repo_path / rel).read_text(encoding="utf-8", errors="ignore")[:2200]
        except OSError:
            continue
    low_text = sample_text.lower()

    if "sqlite" in low_text or "db.py" in joined_paths or "prisma" in low_text or "postgres" in low_text or "database" in joined_paths:
        externals.append({"id": "sys_db", "label": "Database / Storage", "detail": "SQLite / persistent state"})
    if "git_ops" in joined_paths or "worktree" in low_text:
        externals.append({"id": "sys_git", "label": "Git & GitHub", "detail": "Branches, PRs, diffs"})
    if "harness" in joined_paths or "openai" in low_text or "anthropic" in low_text or "ollama" in low_text:
        externals.append({"id": "sys_ai", "label": "AI / LLM Runtime", "detail": "Agent harnesses"})
    if "playwright" in low_text or "browser_eval" in joined_paths:
        externals.append({"id": "sys_pw", "label": "Headless Browser", "detail": "Playwright QA"})
    if not externals and ("fetch(" in low_text or "urllib" in low_text or "requests" in low_text):
        externals.append({"id": "sys_http", "label": "External APIs", "detail": "HTTP / data feeds"})

    return actors[:3], externals[:4]


def _build_reading_order(
    layers: list[dict[str, Any]],
    pages: list[dict[str, str]],
) -> list[dict[str, str]]:
    """Pick the top 4-5 foundational files a human engineer should open first, in logical reading order."""
    order: list[dict[str, str]] = []
    seen: set[str] = set()
    all_mods = [m for l in layers for m in l.get("modules", [])]
    by_id = {m["id"]: m for m in all_mods}

    def _add(mod_id: str, role: str, why: str) -> None:
        if not mod_id or mod_id in seen or mod_id not in by_id or len(order) >= 5:
            return
        seen.add(mod_id)
        m = by_id[mod_id]
        order.append({
            "id": mod_id,
            "name": m["name"],
            "role": role,
            "why": why,
            "loc": m["loc"],
        })

    # 1. Primary UI entrypoint (page.tsx / dashboard / cli.py / main.py)
    if pages:
        _add(pages[0]["source"], "Entry Route", f"Start here to see how {pages[0]['route']} mounts and wires top-level data.")
    ui_mods = next((l["modules"] for l in layers if l["key"] == "ui"), [])
    for m in ui_mods:
        if any(k in m["id"].lower() for k in ("dashboard", "app.", "cli.", "main.")):
            _add(m["id"], "Primary Interface", m.get("summary") or "Main user-facing screen or command router.")
            break

    # 2. Orchestration / API layer lead
    app_mods = next((l["modules"] for l in layers if l["key"] == "app"), [])
    if app_mods:
        _add(app_mods[0]["id"], "Orchestration & API", app_mods[0].get("summary") or "Handles incoming requests and coordinates services.")

    # 3. Core domain / types lead
    core_mods = next((l["modules"] for l in layers if l["key"] == "core"), [])
    for m in core_mods:
        if any(k in m["id"].lower() for k in ("types", "model", "schema")):
            _add(m["id"], "Domain Types", m.get("summary") or "Defines the shared data shapes used across the codebase.")
            break
    if core_mods:
        _add(core_mods[0]["id"], "Core Logic", core_mods[0].get("summary") or "Primary business logic and calculations.")

    # 4. Data / Persistence lead
    infra_mods = next((l["modules"] for l in layers if l["key"] == "infra"), [])
    if infra_mods:
        _add(infra_mods[0]["id"], "Data & Persistence", infra_mods[0].get("summary") or "Reads, stores, and syncs persistent state.")

    return order[:5]


def _build_system_walkthrough(
    layers: list[dict[str, Any]],
    pages: list[dict[str, str]],
    endpoints: list[dict[str, str]],
    externals: list[dict[str, str]],
) -> list[dict[str, str]]:
    """Build a crisp 3-5 step plain-English explanation of how the system works end-to-end."""
    steps: list[dict[str, str]] = []
    by_key = {l["key"]: l for l in layers if l.get("modules")}

    if "ui" in by_key:
        ui_names = ", ".join(m["name"] for m in by_key["ui"]["modules"][:3])
        page_note = f" across {len(pages)} route(s) ({', '.join(p['route'] for p in pages[:3])})" if pages else ""
        steps.append({
            "step": "Interface & Entry",
            "detail": f"Users interact through {ui_names}{page_note}, rendering live views and capturing user actions.",
        })
    if "app" in by_key or endpoints:
        app_mods = by_key.get("app", {}).get("modules", [])
        ep_sample = ", ".join(f"{e['method']} {e['path']}" for e in endpoints[:3])
        detail = (
            f"Requests route through {len(endpoints)} HTTP endpoint(s) (including {ep_sample})"
            if endpoints
            else f"Workflow coordination lives in {', '.join(m['name'] for m in app_mods[:3])}."
        )
        steps.append({"step": "Request & Workflow Orchestration", "detail": detail})
    if "core" in by_key:
        core_names = ", ".join(m["name"] for m in by_key["core"]["modules"][:3])
        steps.append({
            "step": "Domain Rules & Computation",
            "detail": f"Business logic, domain models, and calculations execute inside {core_names}.",
        })
    if "infra" in by_key or externals:
        infra_names = ", ".join(m["name"] for m in by_key.get("infra", {}).get("modules", [])[:3])
        ext_names = ", ".join(e["label"] for e in externals[:2])
        tail = f" backed by {ext_names}" if ext_names else ""
        lead = f"State and external integrations are managed by {infra_names}" if infra_names else "Persistent state is stored"
        steps.append({"step": "Persistence & External Systems", "detail": f"{lead}{tail}."})

    return steps


def _mermaid_node_id(raw: str) -> str:
    clean = re.sub(r"[^a-zA-Z0-9_]", "_", raw)
    if not clean or clean[0].isdigit():
        clean = f"n_{clean}"
    return clean[:48]


def _escape_mermaid_label(text: str) -> str:
    return text.replace('"', "'").replace("[", "(").replace("]", ")")


def build_mermaid_architecture(
    layers: list[dict[str, Any]],
    layer_flows: list[dict[str, Any]],
    actors: list[dict[str, str]],
    externals: list[dict[str, str]],
) -> str:
    lines: list[str] = ["flowchart LR"]
    active_layers = [l for l in layers if l.get("modules")]
    if not active_layers:
        return 'flowchart LR\n  empty["No source modules indexed yet"]'

    if actors:
        lines.append('  subgraph actors["Entry Points"]')
        for a in actors:
            lines.append(f'    {a["id"]}(["{_escape_mermaid_label(a["label"])}"])')
        lines.append("  end")

    for layer in active_layers:
        sg_id = f"layer_{layer['key']}"
        sg_label = _escape_mermaid_label(f"{layer['label']} ({len(layer['modules'])})")
        lines.append(f'  subgraph {sg_id}["{sg_label}"]')
        for m in layer["modules"][:4]:
            nid = _mermaid_node_id(m["id"])
            lines.append(f'    {nid}["{_escape_mermaid_label(m["name"])}"]')
        lines.append("  end")

    if externals:
        lines.append('  subgraph externals["External & Storage"]')
        for ext in externals:
            lines.append(f'    {ext["id"]}[("{_escape_mermaid_label(ext["label"])}")]')
        lines.append("  end")

    first_layer_id = f"layer_{active_layers[0]['key']}"
    last_layer_id = f"layer_{active_layers[-1]['key']}"
    for a in actors:
        lines.append(f"  {a['id']} --> {first_layer_id}")
    for flow in layer_flows:
        cnt = int(flow.get("count", 1))
        lbl = f"{cnt} ref" if cnt == 1 else f"{cnt} refs"
        lines.append(f'  layer_{flow["from"]} -->|"{lbl}"| layer_{flow["to"]}')
    for ext in externals:
        lines.append(f"  {last_layer_id} --> {ext['id']}")

    return "\n".join(lines)


def _get_head_commit(repo_path: Path) -> str:
    res = _git(repo_path, ["rev-parse", "--short", "HEAD"], check=False)
    return res.stdout.strip() if res.returncode == 0 else ""


def _synthesize_capabilities(
    doc_features: list[dict[str, str]],
    spec_goals: list[str],
    pages: list[dict[str, str]],
    endpoints: list[dict[str, str]],
    layers: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Combine human-written product features with discovered routes, API domains, and module groups."""
    caps: list[dict[str, Any]] = []
    seen_titles: set[str] = set()

    # 1. Authentic features extracted from PRODUCT.md / README.md / SPEC.md
    for df in doc_features:
        key = df["title"].lower()
        if key not in seen_titles and len(caps) < 6:
            seen_titles.add(key)
            caps.append(df)

    for g in spec_goals[:6]:
        clean = _one_line(g, 145)
        if not clean:
            continue
        if ":" in clean and len(clean.split(":", 1)[0]) <= 46:
            title, desc = clean.split(":", 1)
            title, desc = title.strip(" -*•"), desc.strip()
        elif " — " in clean and len(clean.split(" — ", 1)[0]) <= 48:
            title, desc = clean.split(" — ", 1)
            title, desc = title.strip(" -*•"), desc.strip()
        else:
            title, desc = clean[:52], clean
        key = title.lower()
        if key not in seen_titles and len(caps) < 8:
            seen_titles.add(key)
            caps.append({"title": title, "description": desc, "area": "spec", "files": []})

    # 2. Group API domains into concrete engineering capabilities (e.g., Auth, Budget Plan, Transactions)
    api_groups: dict[str, list[dict[str, str]]] = {}
    for ep in endpoints:
        parts = [seg for seg in ep["path"].split("/") if seg and seg != "api" and not seg.startswith(":")]
        domain = parts[0] if parts else "api"
        api_groups.setdefault(domain, []).append(ep)
    for domain, eps in list(api_groups.items())[:4]:
        title = domain.replace("-", " ").replace("_", " ").title() + " API"
        if title.lower() not in seen_titles and len(caps) < 10:
            seen_titles.add(title.lower())
            routes_str = ", ".join(f"{e['method']} {e['path']}" for e in eps[:3])
            caps.append({
                "title": title,
                "description": f"Exposes {routes_str}.",
                "area": "app",
                "files": list(dict.fromkeys(e["source"] for e in eps))[:2],
            })

    # 3. Ensure at least one clear capability summary per non-empty layer if repo has no README/SPEC
    if len(caps) < 4:
        for layer in layers:
            mods = layer.get("modules") or []
            if not mods:
                continue
            top_names = ", ".join(m["name"] for m in mods[:3])
            lead_desc = next((m["summary"] for m in mods if m.get("summary")), layer["subtitle"])
            key = layer["label"].lower()
            if key not in seen_titles and len(caps) < 8:
                seen_titles.add(key)
                caps.append({
                    "title": layer["label"],
                    "description": f"{lead_desc} Key files: {top_names}.",
                    "area": layer["key"],
                    "files": [m["id"] for m in mods[:2]],
                })

    return caps[:10]


def _read_engineering_rules(repo_path: Path, limit: int = 6) -> list[str]:
    """Read durable engineering learnings and AGENTS.md guardrails relevant to contributors."""
    rules: list[str] = []
    seen: set[str] = set()
    store = LearningsStore(repo_path)
    if store.path.exists():
        try:
            for ln in reversed(store.path.read_text(encoding="utf-8", errors="ignore").splitlines()):
                if ln.startswith("- ["):
                    cleaned = _one_line(re.sub(r"^-\s*\[[^\]]+\]\s*", "", ln), 160)
                    if cleaned and cleaned.lower() not in seen:
                        seen.add(cleaned.lower())
                        rules.append(cleaned)
                        if len(rules) >= limit:
                            return rules
        except OSError:
            pass
    return rules


def build_codebase_guide(
    repo_path: Path,
    *,
    village: dict[str, Any] | None = None,
    spec_goals: list[str] | None = None,
) -> dict[str, Any]:
    """Assemble Docs-Engineer-grade living Codebase Documentation."""
    from .dashboard import _build_village_map, _extract_spec_goals

    resolved = repo_path.resolve()
    cfg = load_config(resolved)
    db = FactoryDB(db_path(resolved))
    tasks = db.list_tasks(limit=200)
    village_data = village if village is not None else _build_village_map(resolved)
    goals = spec_goals if spec_goals is not None else _extract_spec_goals(resolved, limit=8)

    merged_tasks = [t for t in tasks if t.status.value == "merged"]
    review_tasks = [t for t in tasks if t.status.value == "awaiting_review"]

    run_files_by_task: dict[str, list[str]] = {}
    recent_evolved_files: set[str] = set()
    try:
        with db._tx() as conn:
            rows = conn.execute(
                """
                SELECT task_id, files_changed_json
                FROM runs
                WHERE status IN ('merged', 'awaiting_review')
                ORDER BY finished_at DESC, started_at DESC
                LIMIT 25
                """
            ).fetchall()
        for idx, row in enumerate(rows):
            tid = str(row["task_id"])
            try:
                files = json.loads(row["files_changed_json"] or "[]")
            except json.JSONDecodeError:
                files = []
            clean_files = [str(f) for f in files if f]
            if tid not in run_files_by_task:
                run_files_by_task[tid] = clean_files
            if idx < 4:
                recent_evolved_files.update(clean_files)
    except Exception:
        pass

    buildings = list(village_data.get("buildings") or [])
    rel_paths = [str(b.get("id", "")) for b in buildings if b.get("id")]

    layer_buckets: dict[str, list[dict[str, Any]]] = {key: [] for key, _, _ in LAYER_SPECS}
    mod_layer_map: dict[str, str] = {}

    for b in buildings:
        mid = str(b.get("id", ""))
        layer_key = classify_architecture_layer(
            mid,
            archetype=str(b.get("archetype", "")),
            name=str(b.get("name", "")),
        )
        mod_layer_map[mid] = layer_key
        interfaces = _extract_module_interfaces(resolved / mid, limit=8)
        if not interfaces and b.get("exports"):
            interfaces = [
                {"name": str(e.get("name", "")), "kind": str(e.get("kind", "fn")), "signature": str(e.get("name", ""))}
                for e in (b.get("exports") or [])[:6]
                if isinstance(e, dict) and e.get("name")
            ]

        layer_buckets[layer_key].append(
            {
                "id": mid,
                "name": str(b.get("name", Path(mid).stem)),
                "file": str(b.get("file", Path(mid).name)),
                "district": str(b.get("district", "root")),
                "layer": layer_key,
                "loc": int(b.get("loc", 0) or 0),
                "has_tests": bool(b.get("has_tests", False)),
                "test_file": str(b.get("test_file", "")),
                "summary": str(b.get("summary", "")),
                "interfaces": interfaces,
                "exports": [i["name"] for i in interfaces[:4]],
                "imports_from": list(b.get("imports_from") or []),
                "imported_by": list(b.get("imported_by") or []),
                "commit_count": int(b.get("commit_count", 0) or 0),
                "recently_evolved": mid in recent_evolved_files,
            }
        )

    layers: list[dict[str, Any]] = []
    for key, label, subtitle in LAYER_SPECS:
        mods = layer_buckets[key]
        mods.sort(key=lambda m: (-(len(m["imported_by"]) + len(m["imports_from"])), -m["loc"], m["name"]))
        layers.append({
            "key": key,
            "label": label,
            "subtitle": subtitle,
            "total_loc": sum(m["loc"] for m in mods),
            "modules": mods,
        })

    directed_edges: list[dict[str, Any]] = []
    seen_edges: set[tuple[str, str]] = set()
    layer_flow_counts: dict[tuple[str, str], int] = {}

    for b in buildings:
        src = str(b.get("id", ""))
        for dst in b.get("imports_from") or []:
            dst_s = str(dst)
            if not src or not dst_s or src == dst_s or (src, dst_s) in seen_edges:
                continue
            seen_edges.add((src, dst_s))
            src_l = mod_layer_map.get(src, "core")
            dst_l = mod_layer_map.get(dst_s, "core")
            directed_edges.append({
                "from": src,
                "to": dst_s,
                "from_layer": src_l,
                "to_layer": dst_l,
                "cross_layer": src_l != dst_l,
                "backward": _LAYER_ORDER.get(dst_l, 2) < _LAYER_ORDER.get(src_l, 2),
            })
            if src_l != dst_l:
                layer_flow_counts[(src_l, dst_l)] = layer_flow_counts.get((src_l, dst_l), 0) + 1

    layer_flows = [
        {
            "from": src_l,
            "to": dst_l,
            "count": cnt,
            "backward": _LAYER_ORDER.get(dst_l, 2) < _LAYER_ORDER.get(src_l, 2),
        }
        for (src_l, dst_l), cnt in sorted(
            layer_flow_counts.items(),
            key=lambda kv: (_LAYER_ORDER.get(kv[0][0], 9), _LAYER_ORDER.get(kv[0][1], 9)),
        )
    ]

    readme_intro, doc_features = _extract_doc_overview_and_features(resolved)
    tech_stack = _detect_tech_stack(resolved, rel_paths)
    pages, endpoints = _extract_pages_and_http_endpoints(resolved, rel_paths, limit=24)
    cli_entries = _extract_cli_and_scripts(resolved, rel_paths, limit=14)
    data_models = _extract_data_models(resolved, rel_paths, limit=10)
    actors, externals = _detect_external_boundaries(resolved, rel_paths, endpoints, cli_entries)
    mermaid_src = build_mermaid_architecture(layers, layer_flows, actors, externals)
    capabilities = _synthesize_capabilities(doc_features, goals, pages, endpoints, layers)
    reading_order = _build_reading_order(layers, pages)
    walkthrough = _build_system_walkthrough(layers, pages, endpoints, externals)
    engineering_rules = _read_engineering_rules(resolved, limit=6)

    changelog = [
        {
            "id": t.id,
            "title": t.title,
            "commit": (t.merged_commit or "")[:8],
            "updated_at": t.updated_at,
            "files": run_files_by_task.get(t.id, [])[:3],
        }
        for t in merged_tasks[:8]
    ]

    milestones = MilestoneStore(resolved).list_milestones()
    open_milestones = [
        {"id": m.id, "priority": m.priority, "title": m.title}
        for m in milestones
        if m.status != "done"
    ][:5]

    tested_count = sum(1 for b in buildings if b.get("has_tests"))
    total_loc = int(village_data.get("total_loc", sum(int(b.get("loc", 0) or 0) for b in buildings)))
    head_commit = _get_head_commit(resolved)
    guide_file = paddy_dir(resolved) / "CODEBASE_GUIDE.md"

    purpose = readme_intro or cfg.project.domain_goal or "Living architecture, feature overview, and module reference."

    guide: dict[str, Any] = {
        "project": cfg.project.name,
        "purpose": purpose,
        "tech_stack": tech_stack,
        "reading_order": reading_order,
        "walkthrough": walkthrough,
        "data_models": data_models,
        "engineering_rules": engineering_rules,
        "head_commit": head_commit,
        "updated_at": utc_now_iso(),
        "guide_path": str(guide_file.relative_to(resolved)).replace("\\", "/"),
        "stats": {
            "modules": len(buildings),
            "total_loc": total_loc,
            "tested_modules": tested_count,
            "edges": len(directed_edges),
            "endpoints": len(endpoints),
            "pages": len(pages),
            "interfaces": sum(len(m["interfaces"]) for l in layers for m in l["modules"]),
            "shipped_features": len(merged_tasks),
            "awaiting_review": len(review_tasks),
        },
        "verification_commands": list(cfg.verification.commands),
        "capabilities": capabilities,
        "interfaces": {
            "pages": pages,
            "endpoints": endpoints,
            "cli": cli_entries,
        },
        "architecture": {
            "actors": actors,
            "layers": layers,
            "externals": externals,
            "layer_flows": layer_flows,
            "edges": directed_edges,
            "mermaid": mermaid_src,
            "recently_evolved_count": sum(
                1 for layer in layers for m in layer["modules"] if m["recently_evolved"]
            ),
        },
        "open_milestones": open_milestones,
        "changelog": changelog,
    }
    guide["markdown"] = render_codebase_guide_markdown(guide)
    return guide


def render_codebase_guide_markdown(guide: dict[str, Any]) -> str:
    """Render a publication-quality Markdown companion handbook for human engineers."""
    project = guide.get("project") or "Project"
    purpose = guide.get("purpose") or ""
    stats = guide.get("stats") or {}
    stack = guide.get("tech_stack") or []
    reading = guide.get("reading_order") or []
    walkthrough = guide.get("walkthrough") or []
    caps = guide.get("capabilities") or []
    models = guide.get("data_models") or []
    ifaces = guide.get("interfaces") or {}
    pages = ifaces.get("pages") or []
    endpoints = ifaces.get("endpoints") or []
    cli_entries = ifaces.get("cli") or []
    arch = guide.get("architecture") or {}
    cmds = guide.get("verification_commands") or []
    rules = guide.get("engineering_rules") or []
    changelog = guide.get("changelog") or []
    head = guide.get("head_commit") or ""

    lines: list[str] = [f"# {project} — Engineering Handbook & Codebase Guide", ""]
    if purpose:
        lines.extend([purpose, ""])

    head_part = f" · HEAD `{head}`" if head else ""
    lines.append(
        f"> {stats.get('modules', 0)} modules · {stats.get('total_loc', 0):,} LOC · "
        f"{stats.get('interfaces', 0)} public symbols · "
        f"{stats.get('tested_modules', 0)}/{stats.get('modules', 0)} tested{head_part}"
    )

    if stack:
        lines.extend(["", "**Tech Stack:** " + " · ".join(f"`{s['name']}` ({s['role']})" for s in stack)])

    if reading:
        lines.extend(["", "## Start Here (Recommended Reading Order)"])
        for idx, item in enumerate(reading, 1):
            lines.append(f"{idx}. **`{item['id']}`** (*{item['role']}*) — {item['why']}")

    if caps:
        lines.extend(["", "## What This Codebase Has (Features & Capabilities)"])
        for cap in caps:
            files_hint = f" ({', '.join('`' + f + '`' for f in cap.get('files') or [])})" if cap.get("files") else ""
            lines.append(f"- **{cap['title']}** — {cap['description']}{files_hint}")

    lines.extend([
        "",
        "## System Architecture",
        "",
    ])
    for idx, st in enumerate(walkthrough, 1):
        lines.append(f"{idx}. **{st['step']}:** {st['detail']}")
    lines.extend([
        "",
        "```mermaid",
        arch.get("mermaid") or 'flowchart LR\n  empty["No modules yet"]',
        "```",
    ])

    if models:
        lines.extend(["", "## Core Data Models"])
        for m in models:
            lines.append(f"- **`{m['name']}`** ({m['kind']} in `{m['source']}`): `{', '.join(m['fields'])}`")

    if pages or endpoints or cli_entries:
        lines.extend(["", "## Routes, API & Entry Points"])
        if pages:
            lines.extend(["", "**Pages:** " + ", ".join(f"`{p['route']}` (`{p['source']}`)" for p in pages)])
        if endpoints:
            lines.extend(["", "| Method | Route | Defined In |", "| :--- | :--- | :--- |"])
            for ep in endpoints[:18]:
                lines.append(f"| `{ep['method']}` | `{ep['path']}` | `{ep['source']}` |")
        if cli_entries:
            lines.extend(["", "**CLI & Scripts:**"])
            for c in cli_entries[:10]:
                lines.append(f"- `{c['command']}` — {c['description']}")

    layers = [l for l in (arch.get("layers") or []) if l.get("modules")]
    if layers:
        lines.extend(["", "## Modules & Public Interfaces"])
        for layer in layers:
            lines.append(f"\n### {layer['label']}")
            for m in layer["modules"][:8]:
                evolved = " *(recently updated)*" if m.get("recently_evolved") else ""
                lines.append(f"- **`{m['id']}`** ({m['loc']} LOC){evolved} — {m.get('summary') or 'Module'}")
                sigs = [i["signature"] for i in (m.get("interfaces") or [])[:6]]
                if sigs:
                    lines.append("  - Exports: " + ", ".join(f"`{s}`" for s in sigs))
                deps = m.get("imports_from") or []
                if deps:
                    lines.append("  - Uses: " + ", ".join(f"`{d}`" for d in deps[:4]))

    if cmds:
        lines.extend(["", "## How to Verify & Test"])
        for c in cmds[:6]:
            lines.append(f"- `{c}`")

    if rules:
        lines.extend(["", "## Engineering Rules & Known Pitfalls"])
        for r in rules:
            lines.append(f"- {r}")

    if changelog:
        lines.extend(["", "## Recent Changes"])
        for ev in changelog[:6]:
            commit = f"`{ev['commit']}` " if ev.get("commit") else ""
            lines.append(f"- {commit}{ev['title']}")

    lines.append("")
    return "\n".join(lines)


def refresh_codebase_guide(repo_path: Path) -> Path | None:
    """Regenerate `.rice-paddy/CODEBASE_GUIDE.md` if content changed. Zero LLM cost."""
    resolved = repo_path.resolve()
    target_dir = paddy_dir(resolved)
    if not target_dir.exists():
        return None
    try:
        guide = build_codebase_guide(resolved)
        content = guide["markdown"]
        out_path = target_dir / "CODEBASE_GUIDE.md"
        if out_path.exists():
            try:
                if out_path.read_text(encoding="utf-8") == content:
                    return out_path
            except OSError:
                pass
        out_path.write_text(content, encoding="utf-8")
        return out_path
    except Exception:
        return None
