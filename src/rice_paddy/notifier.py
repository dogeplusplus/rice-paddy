"""Coalesced native macOS/desktop notifications and optional gentle chimes.

Inspired by flokr's "the one interruption allowed":
- Only notifies on high-signal events where the human is actually needed
  (Blocked/Question > Circuit/Config Error > PR Review Ready > Milestone Shipped).
- Coalesces bursts across parallel workers (250 ms window) so 3 workers finishing
  together deliver one summary banner + one sound instead of overlapping chimes.
- Enforces a sound cooldown gap (2.0 s) and runs entirely on a background thread
  so delivery never blocks an orchestrator cycle or UI request.
"""

from __future__ import annotations

import os
import queue
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from enum import IntEnum
from pathlib import Path


class AlertUrgency(IntEnum):
    """Higher value wins when a burst mixes alert kinds."""

    MILESTONE = 1  # Milestone completed
    REVIEW = 2     # PR ready for human review
    BLOCKED = 3    # Agent asked a question, circuit breaker tripped, or env setup error


@dataclass(slots=True)
class PendingAlert:
    urgency: AlertUrgency
    category: str  # "question" | "blocked" | "review" | "milestone"
    title: str
    detail: str
    project: str = ""
    task_id: str = ""
    review_ref: str = ""


_SOUND_EXTS = (".mp3", ".wav", ".aiff", ".m4a", ".ogg", ".flac")
_DEFAULT_MACOS_SOUNDS = {
    AlertUrgency.BLOCKED: "/System/Library/Sounds/Basso.aiff",
    AlertUrgency.REVIEW: "/System/Library/Sounds/Glass.aiff",
    AlertUrgency.MILESTONE: "/System/Library/Sounds/Hero.aiff",
}


def resolve_alert_sound(urgency: AlertUrgency, sounds_dir: Path | None = None) -> Path | None:
    """Resolve user override in `~/.rice-paddy/sounds/` or fall back to macOS system chime."""
    base = sounds_dir or (Path.home() / ".rice-paddy" / "sounds")
    if urgency >= AlertUrgency.BLOCKED:
        stems = ("blocked", "notification")
    elif urgency == AlertUrgency.REVIEW:
        stems = ("review", "done", "notification")
    else:
        stems = ("milestone", "done", "notification")

    if base.is_dir():
        for stem in stems:
            for ext in _SOUND_EXTS:
                cand = base / f"{stem}{ext}"
                if cand.is_file():
                    return cand

    if sys.platform == "darwin":
        fallback = Path(_DEFAULT_MACOS_SOUNDS.get(urgency, "/System/Library/Sounds/Glass.aiff"))
        if fallback.is_file():
            return fallback
    return None


def summarize_burst(alerts: list[PendingAlert]) -> tuple[AlertUrgency, str, str]:
    """Collapse a burst of 1..N alerts into `(highest_urgency, title, body)`."""
    assert alerts
    ordered = sorted(alerts, key=lambda a: int(a.urgency), reverse=True)
    top = ordered[0]
    proj_prefix = f"Rice Paddy · {top.project}" if top.project else "Rice Paddy"

    if len(ordered) == 1:
        return top.urgency, f"{proj_prefix} — {top.title}", top.detail

    blocked_n = sum(1 for a in ordered if a.urgency >= AlertUrgency.BLOCKED)
    review_n = sum(1 for a in ordered if a.urgency == AlertUrgency.REVIEW)
    milestone_n = sum(1 for a in ordered if a.urgency == AlertUrgency.MILESTONE)

    parts: list[str] = []
    if blocked_n:
        parts.append(f"{blocked_n} need input")
    if review_n:
        parts.append(f"{review_n} PR{'s' if review_n != 1 else ''} ready")
    if milestone_n:
        parts.append(f"{milestone_n} milestone{'s' if milestone_n != 1 else ''} shipped")

    headline = ", ".join(parts) or f"{len(ordered)} updates"
    detail = top.detail or top.title
    return top.urgency, f"{proj_prefix} — {headline}", detail


def _escape_applescript(text: str) -> str:
    return text.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ").strip()


_desktop_deliver_fn = None


def set_desktop_notification_handler(handler) -> None:
    """Register a native desktop notification handler (e.g. macOS NSUserNotificationCenter).

    Called by `desktop.py` so notifications are owned by `Rice Paddy.app` (never Script Editor)
    and clicking a notification brings Rice Paddy to the front and opens the exact task/PR.
    """
    global _desktop_deliver_fn
    _desktop_deliver_fn = handler


def _deliver_native(
    urgency: AlertUrgency,
    title: str,
    body: str,
    *,
    play_sound: bool = True,
    meta: dict[str, str] | None = None,
) -> None:
    """Deliver one native desktop notification + optional chime (non-blocking)."""
    handled_banner = False
    if _desktop_deliver_fn is not None:
        try:
            handled_banner = bool(_desktop_deliver_fn(urgency, title, body, meta or {}))
        except Exception:
            handled_banner = False

    if sys.platform == "darwin":
        if not handled_banner:
            review_ref = (meta or {}).get("review_ref", "")
            if shutil.which("terminal-notifier"):
                cmd = ["terminal-notifier", "-title", title[:140], "-message", body[:240], "-sender", "dev.ricepaddy.app"]
                if review_ref.startswith(("http://", "https://")):
                    cmd.extend(["-open", review_ref])
                try:
                    subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    handled_banner = True
                except OSError:
                    pass
            elif shutil.which("osascript"):
                t_esc = _escape_applescript(title[:140])
                b_esc = _escape_applescript(body[:240])
                script = f'display notification "{b_esc}" with title "{t_esc}"'
                try:
                    subprocess.Popen(
                        ["osascript", "-e", script],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                except OSError:
                    pass
        if play_sound and shutil.which("afplay"):
            snd = resolve_alert_sound(urgency)
            if snd is not None:
                try:
                    subprocess.Popen(
                        ["afplay", "-v", "0.45", str(snd)],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                except OSError:
                    pass
    elif not handled_banner and shutil.which("notify-send"):
        urg_flag = "critical" if urgency >= AlertUrgency.BLOCKED else "normal"
        try:
            subprocess.Popen(
                ["notify-send", "-u", urg_flag, title[:140], body[:240]],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except OSError:
            pass


class CoalescedNotifier:
    """Thread-safe burst-coalescing desktop notifier."""

    def __init__(
        self,
        *,
        burst_window_seconds: float = 0.25,
        sound_gap_seconds: float = 2.0,
        deliver_fn=None,
    ) -> None:
        self.burst_window_seconds = burst_window_seconds
        self.sound_gap_seconds = sound_gap_seconds
        self._deliver_fn = deliver_fn or _deliver_native
        self._queue: queue.Queue[PendingAlert | None] = queue.Queue()
        self._last_sound_at: float = 0.0
        self._started = False
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None

    def _ensure_started(self) -> None:
        with self._lock:
            if self._started:
                return
            self._started = True
            self._thread = threading.Thread(
                target=self._worker_loop,
                name="rice-paddy-notifier",
                daemon=True,
            )
            self._thread.start()

    def submit(self, alert: PendingAlert) -> None:
        if os.environ.get("RICE_PADDY_DISABLE_NOTIFICATIONS") == "1":
            return
        if self._deliver_fn is _deliver_native and os.environ.get("PYTEST_CURRENT_TEST"):
            return
        self._ensure_started()
        self._queue.put(alert)

    def stop(self) -> None:
        if self._started:
            self._queue.put(None)
            if self._thread is not None:
                self._thread.join(timeout=1.0)

    def _worker_loop(self) -> None:
        while True:
            first = self._queue.get()
            if first is None:
                return
            batch = [first]
            deadline = time.monotonic() + self.burst_window_seconds
            while True:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    break
                try:
                    nxt = self._queue.get(timeout=rem)
                except queue.Empty:
                    break
                if nxt is None:
                    self._flush_batch(batch)
                    return
                batch.append(nxt)
            self._flush_batch(batch)

    def _flush_batch(self, batch: list[PendingAlert]) -> None:
        urgency, title, body = summarize_burst(batch)
        top = sorted(batch, key=lambda a: int(a.urgency), reverse=True)[0]
        meta = {
            "task_id": top.task_id,
            "review_ref": top.review_ref,
            "category": top.category,
            "project": top.project,
        }
        now = time.monotonic()
        play_sound = (now - self._last_sound_at) >= self.sound_gap_seconds
        if play_sound:
            self._last_sound_at = now
        try:
            if self._deliver_fn is _deliver_native:
                _deliver_native(urgency, title, body, play_sound=play_sound, meta=meta)
            else:
                self._deliver_fn(urgency, title, body, play_sound=play_sound)
        except Exception:
            pass


_global_notifier: CoalescedNotifier | None = None
_global_lock = threading.Lock()


def get_notifier() -> CoalescedNotifier:
    global _global_notifier
    with _global_lock:
        if _global_notifier is None:
            _global_notifier = CoalescedNotifier()
        return _global_notifier


def notify_attention(
    urgency: AlertUrgency,
    *,
    category: str,
    title: str,
    detail: str,
    project: str = "",
    task_id: str = "",
    review_ref: str = "",
) -> None:
    """Queue a high-signal desktop notification (coalesced automatically)."""
    get_notifier().submit(
        PendingAlert(
            urgency=urgency,
            category=category,
            title=title,
            detail=detail,
            project=project,
            task_id=task_id,
            review_ref=review_ref,
        )
    )
