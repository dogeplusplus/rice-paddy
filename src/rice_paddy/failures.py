"""Typed failure classification table and policy envelopes for Rice Paddy."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Any

from .models import VerificationReport
from .verifier import detect_env_setup_failure


class FailureClass(str, Enum):
    RATE_LIMITED = "rate_limited"
    INTERRUPTED = "interrupted"
    ENV_SETUP = "env_setup"
    MERGE_CONFLICT = "merge_conflict"
    BUDGET_EXCEEDED = "budget_exceeded"
    HARNESS_CRASH = "harness_crash"
    VERIFICATION_FAILED = "verification_failed"
    METRIC_FAILED = "metric_failed"
    JUDGE_REJECTED = "judge_rejected"
    UNHANDLED_ERROR = "unhandled_error"


@dataclass(frozen=True, slots=True)
class FailurePolicy:
    failure_class: FailureClass
    run_status: str
    action: str  # "throttled" | "interrupted" | "env_setup_error" | "conflict_requeued" | "retry_or_fail"
    refund_attempt: bool
    wip_mode: str  # "always" | "if_changed" | "if_retrying" | "never"
    counts_toward_circuit_breaker: bool
    record_pitfall_learning: bool
    pause_factory: bool = False
    max_free_requeues: int | None = None


FAILURE_POLICIES: dict[FailureClass, FailurePolicy] = {
    FailureClass.RATE_LIMITED: FailurePolicy(
        failure_class=FailureClass.RATE_LIMITED,
        run_status="throttled",
        action="throttled",
        refund_attempt=True,
        wip_mode="never",
        counts_toward_circuit_breaker=False,
        record_pitfall_learning=False,
        pause_factory=False,
        max_free_requeues=None,
    ),
    FailureClass.INTERRUPTED: FailurePolicy(
        failure_class=FailureClass.INTERRUPTED,
        run_status="interrupted",
        action="interrupted",
        refund_attempt=True,
        wip_mode="if_changed",
        counts_toward_circuit_breaker=False,
        record_pitfall_learning=False,
        pause_factory=False,
        max_free_requeues=None,
    ),
    FailureClass.ENV_SETUP: FailurePolicy(
        failure_class=FailureClass.ENV_SETUP,
        run_status="env_setup_error",
        action="env_setup_error",
        refund_attempt=True,
        wip_mode="if_changed",
        counts_toward_circuit_breaker=False,
        record_pitfall_learning=False,
        pause_factory=True,
        max_free_requeues=None,
    ),
    FailureClass.MERGE_CONFLICT: FailurePolicy(
        failure_class=FailureClass.MERGE_CONFLICT,
        run_status="merge_conflict",
        action="conflict_requeued",
        refund_attempt=True,
        wip_mode="always",
        counts_toward_circuit_breaker=True,
        record_pitfall_learning=False,
        pause_factory=False,
        max_free_requeues=2,
    ),
    FailureClass.BUDGET_EXCEEDED: FailurePolicy(
        failure_class=FailureClass.BUDGET_EXCEEDED,
        run_status="budget_exceeded",
        action="retry_or_fail",
        refund_attempt=False,
        wip_mode="never",
        counts_toward_circuit_breaker=True,
        record_pitfall_learning=False,
        pause_factory=False,
        max_free_requeues=0,
    ),
    FailureClass.HARNESS_CRASH: FailurePolicy(
        failure_class=FailureClass.HARNESS_CRASH,
        run_status="harness_error",
        action="retry_or_fail",
        refund_attempt=False,
        wip_mode="if_retrying",
        counts_toward_circuit_breaker=True,
        record_pitfall_learning=False,
        pause_factory=False,
        max_free_requeues=0,
    ),
    FailureClass.VERIFICATION_FAILED: FailurePolicy(
        failure_class=FailureClass.VERIFICATION_FAILED,
        run_status="verification_failed",
        action="retry_or_fail",
        refund_attempt=False,
        wip_mode="if_retrying",
        counts_toward_circuit_breaker=True,
        record_pitfall_learning=True,
        pause_factory=False,
        max_free_requeues=0,
    ),
    FailureClass.METRIC_FAILED: FailurePolicy(
        failure_class=FailureClass.METRIC_FAILED,
        run_status="metric_failed",
        action="retry_or_fail",
        refund_attempt=False,
        wip_mode="if_retrying",
        counts_toward_circuit_breaker=True,
        record_pitfall_learning=True,
        pause_factory=False,
        max_free_requeues=0,
    ),
    FailureClass.JUDGE_REJECTED: FailurePolicy(
        failure_class=FailureClass.JUDGE_REJECTED,
        run_status="judge_rejected",
        action="retry_or_fail",
        refund_attempt=False,
        wip_mode="if_retrying",
        counts_toward_circuit_breaker=True,
        record_pitfall_learning=True,
        pause_factory=False,
        max_free_requeues=0,
    ),
    FailureClass.UNHANDLED_ERROR: FailurePolicy(
        failure_class=FailureClass.UNHANDLED_ERROR,
        run_status="error",
        action="retry_or_fail",
        refund_attempt=False,
        wip_mode="never",
        counts_toward_circuit_breaker=True,
        record_pitfall_learning=False,
        pause_factory=False,
        max_free_requeues=0,
    ),
}


@dataclass(frozen=True, slots=True)
class FailureEnvelope:
    failure_class: FailureClass
    detail: str
    stage: str
    policy: FailurePolicy
    meta: dict[str, Any] = field(default_factory=dict)


def make_failure_envelope(
    failure_class: FailureClass,
    detail: str,
    *,
    stage: str,
    meta: dict[str, Any] | None = None,
) -> FailureEnvelope:
    """Create a typed FailureEnvelope paired with its authoritative FailurePolicy."""
    policy = FAILURE_POLICIES[failure_class]
    return FailureEnvelope(
        failure_class=failure_class,
        detail=detail,
        stage=stage,
        policy=policy,
        meta=dict(meta) if meta else {},
    )


def is_transient_interrupt(res: Any, *, shutting_down: bool = False) -> bool:
    """Detect graceful shutdown, SIGINT/SIGTERM, or empty-output subprocess interruption."""
    if shutting_down:
        return True
    if getattr(res, "ok", True):
        return False
    rc = getattr(res, "exit_code", None)
    if rc is None:
        rc = getattr(res, "returncode", 0)
    if rc in (130, 143) or (isinstance(rc, int) and rc < 0):
        return True
    blob = f"{getattr(res, 'text', '')}\n{getattr(res, 'raw_stderr', '')}".lower()
    return (
        '"error":"interrupted"' in blob
        or '"error": "interrupted"' in blob
        or "error: interrupted" in blob
        or "no output produced" in blob
        or "keyboardinterrupt" in blob
    )


def classify_verification_failure(
    ver: VerificationReport,
    impl_res: Any,
    files_changed: list[str],
) -> FailureEnvelope:
    """Classify a failed verification report into ENV_SETUP, HARNESS_CRASH, or VERIFICATION_FAILED."""
    env_problem = detect_env_setup_failure(ver.checks)
    if env_problem:
        return make_failure_envelope(
            FailureClass.ENV_SETUP,
            env_problem,
            stage="verifier",
            meta={"env_problem": env_problem},
        )

    impl_text = str(getattr(impl_res, "text", "") or "")
    impl_ok = bool(getattr(impl_res, "ok", True))
    impl_stderr = str(getattr(impl_res, "raw_stderr", "") or "")

    extra = ""
    if not files_changed and impl_text:
        extra = f" | Implementer said: {impl_text.strip()[:400]}"
    if not impl_ok and impl_stderr:
        extra += f" | Harness stderr: {impl_stderr.strip()[:300]}"
    err_msg = f"Deterministic verification failed: {ver.summary}{extra}"

    combined_impl = f"{impl_text}\n{impl_stderr}"
    if not files_changed or not impl_ok or "denied_actions" in combined_impl:
        return make_failure_envelope(
            FailureClass.HARNESS_CRASH,
            err_msg,
            stage="verifier",
            meta={
                "empty_diff": not files_changed,
                "harness_ok": impl_ok,
            },
        )

    return make_failure_envelope(
        FailureClass.VERIFICATION_FAILED,
        err_msg,
        stage="verifier",
        meta={"files_changed": len(files_changed)},
    )
