"""Core domain models for the Rice Paddy."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any


class TaskStatus(StrEnum):
    QUEUED = "queued"
    IN_PROGRESS = "in_progress"
    AWAITING_REVIEW = "awaiting_review"
    AWAITING_ANSWER = "awaiting_answer"
    MERGED = "merged"
    FAILED = "failed"
    CANCELLED = "cancelled"


class RoleName(StrEnum):
    SCOUT = "scout"
    IMPLEMENTER = "implementer"
    JUDGE = "judge"


class VerdictDecision(StrEnum):
    APPROVE = "APPROVE"
    REVISE = "REVISE"
    REJECT = "REJECT"


class FactoryState(StrEnum):
    IDLE = "idle"
    RUNNING = "running"
    PAUSED = "paused"
    THROTTLED = "throttled"
    CIRCUIT_OPEN = "circuit_open"


@dataclass(slots=True)
class Task:
    id: str
    title: str
    description: str
    acceptance_criteria: list[str]
    contract_checks: list[str] = field(default_factory=list)
    scope_files: list[str] = field(default_factory=list)
    priority: int = 50
    source: str = "human"  # "human" | "scout"
    status: TaskStatus = TaskStatus.QUEUED
    attempts: int = 0
    max_attempts: int = 2
    fingerprint: str = ""
    last_error: str = ""
    merged_commit: str = ""
    review_ref: str = ""
    created_at: str = ""
    updated_at: str = ""


@dataclass(slots=True)
class HarnessUsage:
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    cost_usd: float = 0.0
    estimated: bool = False

    @property
    def total_tokens(self) -> int:
        return self.input_tokens + self.output_tokens


@dataclass(slots=True)
class HarnessResult:
    ok: bool
    exit_code: int
    text: str
    raw_stdout: str
    raw_stderr: str
    duration_seconds: float
    usage: HarnessUsage
    rate_limited: bool = False
    command: list[str] = field(default_factory=list)
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class CheckResult:
    command: str
    exit_code: int
    passed: bool
    stdout: str
    stderr: str
    duration_seconds: float


@dataclass(slots=True)
class VerificationReport:
    passed: bool
    summary: str
    checks: list[CheckResult] = field(default_factory=list)
    diff_lines: int = 0
    files_changed: list[str] = field(default_factory=list)
    protected_violations: list[str] = field(default_factory=list)
    test_count: int | None = None
    ratchet_violation: str = ""
    size_warnings: list[str] = field(default_factory=list)


@dataclass(slots=True)
class JudgeVerdict:
    decision: VerdictDecision
    summary: str
    issues: list[str] = field(default_factory=list)
    confidence: float = 0.0
    raw_text: str = ""


@dataclass(slots=True)
class BudgetSnapshot:
    window_hours: float
    window_tokens_used: int
    window_tokens_limit: int
    window_requests_used: int
    window_requests_limit: int
    daily_usd_used: float
    daily_usd_limit: float
    utilization_ratio: float
    throttled: bool
    exhausted: bool
    reason: str = ""
    resume_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "window_hours": self.window_hours,
            "window_tokens_used": self.window_tokens_used,
            "window_tokens_limit": self.window_tokens_limit,
            "window_requests_used": self.window_requests_used,
            "window_requests_limit": self.window_requests_limit,
            "daily_usd_used": round(self.daily_usd_used, 6),
            "daily_usd_limit": self.daily_usd_limit,
            "utilization_ratio": round(self.utilization_ratio, 4),
            "throttled": self.throttled,
            "exhausted": self.exhausted,
            "reason": self.reason,
            "resume_at": self.resume_at,
        }
