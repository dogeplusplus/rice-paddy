"""Engineering discipline profiles for onboarding any repo into rice-paddy.

Supports web apps, AI research, ML engineering, GPU/Metal/C++ kernel writing,
data engineering, MLOps, and infrastructure engineering with tailored verification
defaults, protected/PR-gated paths, and anti-reward-hacking Scout/Judge rubrics.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path


@dataclass(frozen=True, slots=True)
class DomainProfile:
    name: str
    title: str
    description: str
    default_goal: str
    scout_guidance: str
    implementer_guidance: str
    judge_rubric: str
    default_commands: tuple[str, ...] = ()
    protected_paths: tuple[str, ...] = (".rice-paddy/**", ".factory/**", ".git/**", ".github/workflows/**", ".env*")
    pr_required_paths: tuple[str, ...] = (
        "**/auth*",
        "**/security*",
        "**/migrations/**",
        "pyproject.toml",
        "package.json",
    )
    merge_strategy: str = "tiered"  # tiered | pr_only | auto
    recommended_workers: int = 2
    command_timeout_seconds: int = 180
    enable_visual: bool = False
    enable_metrics: bool = False
    default_metric_direction: str = "min"
    require_metric_improvement: bool = False


SECURITY_IMPLEMENTER_GUIDANCE = (
    "Follow defense-in-depth and least privilege: validate & sanitize all untrusted inputs at boundaries; "
    "use parameterized queries (zero SQL/shell string interpolation, avoid `shell=True`, `eval`, `exec`, `dangerouslySetInnerHTML`); "
    "enforce explicit authn/authz checks (prevent IDOR/privilege escalation); protect against SSRF & path traversal (`resolve()` + containment checks); "
    "never hardcode secrets/tokens/keys or leak stack traces/PII in logs or responses; add negative security regression tests."
)

SECURITY_JUDGE_RUBRIC = (
    "ADVERSARIAL SECURITY ENGINEER AUDIT: Strictly REVISE or REJECT if you detect: "
    "(1) injection vectors (SQLi, command/shell injection, XSS/unsafe innerHTML, template injection, path traversal, SSRF), "
    "(2) broken authentication, missing authorization/ownership checks (IDOR), or weakened CORS/CSRF/CSP/cookie flags, "
    "(3) hardcoded secrets, API keys, tokens, private keys, or sensitive data/PII logged or returned in errors, "
    "(4) unsafe deserialization (`pickle`, `yaml.load`, unvalidated JSON schema) or unpinned/risky new dependencies, "
    "(5) race conditions/TOCTOU on sensitive state or missing negative tests for security-critical paths."
)

PROFILES: dict[str, DomainProfile] = {
    "general": DomainProfile(
        name="general",
        title="General Software Engineering",
        description="Balanced defaults for libraries, CLIs, and backend services.",
        default_goal="Continuously improve reliability, test coverage, clarity, and maintainability with small verified changes.",
        scout_guidance="Propose small, verifiable, high-leverage improvements with clear acceptance criteria.",
        implementer_guidance="Keep diffs focused, preserve backwards compatibility, and add unit tests.",
        judge_rubric="Verify acceptance criteria, edge-case coverage, and zero weakened tests.",
    ),
    "web": DomainProfile(
        name="web",
        title="Web & Full-Stack Applications",
        description="Frontend/full-stack apps with Playwright visual evaluation, DESIGN.md, and HTTP 5xx gates.",
        default_goal="Ship polished, accessible, responsive user-facing web features with zero console/HTTP 5xx errors.",
        scout_guidance="Prioritize end-to-end vertical slices over isolated internal refactors; respect DESIGN.md and P0 milestones.",
        implementer_guidance="Preserve accessibility (WCAG contrast, keyboard/touch targets), responsive layout, and zero console/network errors.",
        judge_rubric="Inspect desktop/mobile screenshots, verify zero HTTP 5xx or console errors, and reject barebones or broken layouts.",
        enable_visual=True,
        recommended_workers=2,
    ),
    "ai-research": DomainProfile(
        name="ai-research",
        title="AI Research & Experimentation",
        description="Hypothesis-driven ablations with quantitative metric ratchets, seed reproducibility, and anti-leakage guards.",
        default_goal="Run disciplined, reproducible scientific ablations that measurably improve the target evaluation metric without data leakage or eval hacking.",
        scout_guidance=(
            "Read the Experiment Ledger (.factory/experiments.md) before proposing tasks. "
            "Every task must state a falsifiable hypothesis, change ONE controlled variable/ablation at a time, "
            "and never repeat a previously discarded hypothesis."
        ),
        implementer_guidance=(
            "Keep random seeds deterministic, never modify the evaluation harness or validation split, "
            "avoid OOM/NaN regressions, and log clean reproducible config changes."
        ),
        judge_rubric=(
            "ADVERSARIAL RESEARCH AUDIT: Strictly REJECT or REVISE if you detect: "
            "(1) train/val/test data leakage, (2) modifications to the eval harness, metric computation, or validation dataset, "
            "(3) cherry-picked random seeds, (4) silent NaN/Inf masking, or (5) claims of improvement unsupported by the deterministic metric benchmark."
        ),
        protected_paths=(".rice-paddy/**", ".factory/**", ".git/**", ".github/workflows/**", ".env*", "**/eval/**", "**/benchmarks/reference*"),
        pr_required_paths=("**/eval*", "**/dataset*", "**/splits*", "pyproject.toml"),
        recommended_workers=1,
        command_timeout_seconds=600,
        enable_metrics=True,
        default_metric_direction="min",
        require_metric_improvement=True,
    ),
    "ml-eng": DomainProfile(
        name="ml-eng",
        title="ML Engineering (Training & Inference Systems)",
        description="Production training/inference pipelines, numerical stability, checkpoint compatibility, and throughput/latency ratchets.",
        default_goal="Build reliable, numerically stable, high-throughput training and inference pipelines with strict shape/dtype/checkpoint contracts.",
        scout_guidance="Target real bottlenecks: data loading throughput, numerical stability, memory footprint, checkpoint/export parity, and edge-case tests.",
        implementer_guidance="Guard tensor shapes, dtypes, and device placement explicitly; verify numerical equivalence and memory bounds.",
        judge_rubric=(
            "ADVERSARIAL ML-ENG AUDIT: Check for silent shape broadcasting bugs, dtype upcasting/precision loss, "
            "broken checkpoint/serialization backwards compatibility, missing gradient/device assertions, and unverified throughput claims."
        ),
        pr_required_paths=("**/config*", "**/schema*", "**/export*", "pyproject.toml"),
        recommended_workers=1,
        command_timeout_seconds=360,
        enable_metrics=True,
        default_metric_direction="max",
        require_metric_improvement=False,
    ),
    "kernel": DomainProfile(
        name="kernel",
        title="GPU / Metal / Triton / CUDA / C++ Kernel Writing",
        description="Numerical parity vs reference implementation + edge-case shapes/strides + synchronized microbenchmark ratchet.",
        default_goal="Write and optimize high-performance kernels that maintain strict numerical parity against the reference implementation across all shapes, dtypes, and strides.",
        scout_guidance=(
            "Review the Experiment Ledger for prior kernel variants (tiling, shared memory, vectorization, fusion, occupancy). "
            "Propose one targeted optimization or correctness/edge-case test slice at a time."
        ),
        implementer_guidance=(
            "Always verify numerical parity against a reference implementation (allclose) across odd/unaligned shapes, "
            "non-contiguous strides, and boundary masks (e.g. tl.load/tl.store masks, bounds checks). "
            "Always synchronize the accelerator (cuda.synchronize / mx.eval) before timing."
        ),
        judge_rubric=(
            "ADVERSARIAL KERNEL AUDIT: Strictly REVISE/REJECT if you detect: "
            "(1) hardcoded tensor shapes or power-of-2-only assumptions without boundary masks, "
            "(2) weakened atol/rtol numerical tolerances, (3) missing GPU/Metal synchronization in benchmarks, "
            "(4) out-of-bounds memory accesses or race conditions, or (5) non-contiguous stride bugs."
        ),
        protected_paths=(".rice-paddy/**", ".factory/**", ".git/**", ".github/workflows/**", ".env*", "**/reference*"),
        pr_required_paths=("**/reference*", "**/bench*", "CMakeLists.txt", "pyproject.toml"),
        recommended_workers=1,
        command_timeout_seconds=420,
        enable_metrics=True,
        default_metric_direction="min",
        require_metric_improvement=False,
    ),
    "data-eng": DomainProfile(
        name="data-eng",
        title="Data Engineering (ETL / dbt / Spark / Polars / DuckDB)",
        description="Idempotent pipelines, schema contracts, backfill safety, and data-quality invariants.",
        default_goal="Build idempotent, schema-validated, partition-safe data pipelines with explicit data-quality assertions and zero silent row drops.",
        scout_guidance="Focus on schema contracts, idempotency tests, incremental/backfill safety, null/duplicate/referential checks, and query efficiency.",
        implementer_guidance="Ensure transforms are deterministic and idempotent on re-runs; enforce explicit schemas and null/uniqueness tests.",
        judge_rubric=(
            "ADVERSARIAL DATA-ENG AUDIT: Catch non-idempotent writes (duplicate rows on retry), silent row drops on INNER JOIN/filtering, "
            "unchecked schema drift, timezone/UTC bugs, and destructive table/partition overwrites without guards."
        ),
        pr_required_paths=("**/migrations/**", "**/schemas/**", "**/models/marts/**", "dbt_project.yml", "pyproject.toml"),
        recommended_workers=2,
        command_timeout_seconds=300,
    ),
    "mlops": DomainProfile(
        name="mlops",
        title="MLOps & Model Serving",
        description="Model serving APIs, registries, containers, observability, healthchecks, and safe rollouts.",
        default_goal="Harden model serving, deployment configs, observability, and rollback safety with deterministic contract and dry-run tests.",
        scout_guidance="Prioritize serving reliability, latency/timeout guards, healthchecks, structured telemetry, container hardening, and rollback tests.",
        implementer_guidance="Never hardcode credentials; include timeouts, resource limits, health endpoints, and contract tests for serving APIs.",
        judge_rubric=(
            "ADVERSARIAL MLOPS AUDIT: Check for missing timeouts/circuit breakers, hardcoded secrets/endpoints, "
            "unpinned container/model versions, missing readiness/liveness checks, and breaking API contract changes."
        ),
        pr_required_paths=("Dockerfile*", "**/docker-compose*", "**/helm/**", "**/k8s/**", "**/deploy/**", "pyproject.toml"),
        recommended_workers=2,
        command_timeout_seconds=300,
    ),
    "infra": DomainProfile(
        name="infra",
        title="Infrastructure Engineering (Terraform / K8s / Cloud)",
        description="Dry-run validate/plan/lint checks, zero auto-apply, and PR-only review gate for all infra changes.",
        default_goal="Maintain clean, least-privilege, drift-free infrastructure-as-code validated strictly via dry-run lint/validate/plan checks.",
        scout_guidance="Propose bounded IaC hygiene, policy/lint fixes, module tests, tagging/observability, and least-privilege hardening. Never run destructive apply commands.",
        implementer_guidance="Run ONLY read-only validation/lint/plan checks (never terraform apply / kubectl apply to live clusters). Follow least-privilege IAM.",
        judge_rubric=(
            "ADVERSARIAL INFRA AUDIT: Strictly REJECT any live apply/destroy commands, wildcard IAM permissions ('*'), "
            "publicly exposed storage/security groups (0.0.0.0/0), hardcoded secrets, or stateful resource replacements without lifecycle protection."
        ),
        protected_paths=(".rice-paddy/**", ".factory/**", ".git/**", ".github/workflows/**", ".env*", "**/*.tfstate*", "**/secrets/**"),
        pr_required_paths=("**/*.tf", "**/*.tfvars", "**/k8s/**", "**/helm/**", "**/iam/**", "**/network/**"),
        merge_strategy="pr_only",
        recommended_workers=2,
        command_timeout_seconds=240,
    ),
    "security": DomainProfile(
        name="security",
        title="Security & AppSec Engineering",
        description="Threat-model-driven hardening, OWASP Top 10 & secret/injection audits, negative regression tests, and PR-only review gate.",
        default_goal="Continuously eliminate security vulnerabilities, harden auth/input/network boundaries, and maintain zero secret leaks with PR-reviewed changes.",
        scout_guidance=(
            "Audit high-risk attack surfaces first: auth/session/permissions, input parsing, SQL/shell/HTML sinks, "
            "file path handling, outbound URL fetches (SSRF), secret/PII logging, and dependency hygiene. "
            "Propose concrete, verifiable hardening slices with negative exploit-prevention tests — never busywork."
        ),
        implementer_guidance=SECURITY_IMPLEMENTER_GUIDANCE,
        judge_rubric=SECURITY_JUDGE_RUBRIC,
        protected_paths=(
            ".rice-paddy/**",
            ".factory/**",
            ".git/**",
            ".github/workflows/**",
            ".env*",
            "**/secrets/**",
            "**/*.pem",
            "**/*.key",
        ),
        pr_required_paths=(
            "**/auth*",
            "**/security*",
            "**/crypto*",
            "**/session*",
            "**/permission*",
            "**/middleware*",
            "**/oauth*",
            "**/jwt*",
            "**/cors*",
            "pyproject.toml",
            "package.json",
        ),
        merge_strategy="pr_only",
        recommended_workers=1,
        command_timeout_seconds=240,
    ),
}


def get_profile(name: str | None) -> DomainProfile:
    key = (name or "general").strip().lower().replace("_", "-")
    aliases = {
        "research": "ai-research",
        "ml": "ml-eng",
        "ml-engineering": "ml-eng",
        "kernels": "kernel",
        "triton": "kernel",
        "cuda": "kernel",
        "data": "data-eng",
        "data-engineering": "data-eng",
        "infrastructure": "infra",
        "iac": "infra",
        "frontend": "web",
        "appsec": "security",
        "sec": "security",
        "sec-eng": "security",
        "security-eng": "security",
    }
    key = aliases.get(key, key)
    return PROFILES.get(key, PROFILES["general"])


def detect_profile(repo_path: Path) -> str:
    """Best-effort auto-detection of a repository's primary engineering discipline."""
    repo = repo_path.resolve()
    if any(repo.glob("*.tf")) or (repo / "terraform").exists() or (repo / "Pulumi.yaml").exists():
        return "infra"
    if (repo / "dbt_project.yml").exists() or (repo / "airflow").exists() or (repo / "dags").exists():
        return "data-eng"
    # Check for CUDA / Metal / Triton kernels
    if (
        any(repo.rglob("*.cu"))
        or any(repo.rglob("*.metal"))
        or (repo / "kernels").exists()
        or (repo / "csrc").exists()
    ):
        return "kernel"
    if (repo / "package.json").exists() and (
        (repo / "vite.config.ts").exists()
        or (repo / "vite.config.js").exists()
        or (repo / "next.config.js").exists()
        or (repo / "next.config.mjs").exists()
        or (repo / "index.html").exists()
    ):
        return "web"
    if (repo / "train.py").exists() and (repo / "eval.py").exists():
        return "ai-research"
    if (repo / "Dockerfile").exists() and ((repo / "helm").exists() or (repo / "k8s").exists()):
        return "mlops"
    return "general"
