"""Rolling-window token/quota budget manager, 429 pacing, and circuit breaker."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from .config import BudgetConfig
from .db import FactoryDB
from .models import BudgetSnapshot, FactoryState, HarnessUsage


def _now_utc() -> datetime:
    return datetime.now(timezone.utc)


def _parse_iso(ts: str) -> datetime | None:
    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


class BudgetManager:
    """Tracks fixed-quota subscription windows, daily USD caps, and rate-limit cooldowns."""

    def __init__(self, db: FactoryDB, cfg: BudgetConfig) -> None:
        self.db = db
        self.cfg = cfg

    def snapshot(self) -> BudgetSnapshot:
        now = _now_utc()
        window_since = (now - timedelta(hours=self.cfg.window_hours)).replace(microsecond=0).isoformat()
        day_since = (now - timedelta(hours=24)).replace(microsecond=0).isoformat()

        w_usage = self.db.query_usage_since(window_since)
        d_usage = self.db.query_usage_since(day_since)

        tokens_used = w_usage["total_tokens"]
        reqs_used = w_usage["requests"]
        daily_usd = d_usage["cost_usd"]

        ratios = [0.0]
        if self.cfg.max_tokens_per_window > 0:
            ratios.append(tokens_used / self.cfg.max_tokens_per_window)
        if self.cfg.max_requests_per_window > 0:
            ratios.append(reqs_used / self.cfg.max_requests_per_window)
        if self.cfg.max_usd_per_day > 0:
            ratios.append(daily_usd / self.cfg.max_usd_per_day)
        utilization = max(ratios)

        cooldown_until_str = self.db.get_kv("cooldown_until", "")
        cooldown_dt = _parse_iso(cooldown_until_str)
        in_cooldown = cooldown_dt is not None and cooldown_dt > now

        exhausted = False
        reason = ""
        resume_at = ""

        if in_cooldown and cooldown_dt is not None:
            exhausted = True
            reason = "Rate-limit cooldown active"
            resume_at = cooldown_dt.replace(microsecond=0).isoformat()
        elif self.cfg.max_tokens_per_window > 0 and tokens_used >= self.cfg.max_tokens_per_window:
            exhausted = True
            reason = f"Rolling {self.cfg.window_hours}h token quota reached ({tokens_used}/{self.cfg.max_tokens_per_window})"
        elif self.cfg.max_requests_per_window > 0 and reqs_used >= self.cfg.max_requests_per_window:
            exhausted = True
            reason = f"Rolling {self.cfg.window_hours}h request quota reached ({reqs_used}/{self.cfg.max_requests_per_window})"
        elif self.cfg.max_usd_per_day > 0 and daily_usd >= self.cfg.max_usd_per_day:
            exhausted = True
            reason = f"Daily USD cap reached (${daily_usd:.2f}/${self.cfg.max_usd_per_day:.2f})"

        throttled = exhausted or utilization >= self.cfg.soft_throttle_ratio

        return BudgetSnapshot(
            window_hours=self.cfg.window_hours,
            window_tokens_used=tokens_used,
            window_tokens_limit=self.cfg.max_tokens_per_window,
            window_requests_used=reqs_used,
            window_requests_limit=self.cfg.max_requests_per_window,
            daily_usd_used=daily_usd,
            daily_usd_limit=self.cfg.max_usd_per_day,
            utilization_ratio=utilization,
            throttled=throttled,
            exhausted=exhausted,
            reason=reason,
            resume_at=resume_at,
        )

    def task_over_budget(self, task_id: str) -> bool:
        if self.cfg.max_tokens_per_task <= 0:
            return False
        return self.db.query_task_tokens(task_id) >= self.cfg.max_tokens_per_task

    def record_call(
        self,
        *,
        task_id: str,
        role: str,
        harness: str,
        model: str,
        usage: HarnessUsage,
        duration_seconds: float,
        ok: bool,
        rate_limited: bool,
    ) -> None:
        self.db.record_usage(
            task_id=task_id,
            role=role,
            harness=harness,
            model=model,
            input_tokens=usage.input_tokens,
            output_tokens=usage.output_tokens,
            cached_tokens=usage.cached_tokens,
            cost_usd=usage.cost_usd,
            estimated=usage.estimated,
            duration_seconds=duration_seconds,
            ok=ok,
            rate_limited=rate_limited,
        )
        if rate_limited:
            self.trigger_rate_limit_cooldown()

    def trigger_rate_limit_cooldown(self) -> str:
        resume = (_now_utc() + timedelta(seconds=self.cfg.cooldown_seconds_on_rate_limit)).replace(
            microsecond=0
        )
        resume_iso = resume.isoformat()
        self.db.set_kv("cooldown_until", resume_iso)
        self.db.set_kv("factory_state", FactoryState.THROTTLED.value)
        self.db.log_event(
            "rate_limit",
            f"Harness hit rate limit/quota; pausing until {resume_iso}",
            level="warn",
            meta={"cooldown_until": resume_iso},
        )
        return resume_iso

    def clear_cooldown(self) -> None:
        self.db.set_kv("cooldown_until", "")
