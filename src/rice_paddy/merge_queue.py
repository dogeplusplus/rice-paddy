"""Decoupled serialized merge queue worker for Rice Paddy Phase D finalization."""

from __future__ import annotations

import queue
import threading
from collections.abc import Callable
from concurrent.futures import Future
from dataclasses import dataclass
from typing import Any

from .browser_eval import BrowserEvalReport
from .config import RoleHarnessConfig
from .git_ops import WorktreeHandle
from .metrics import MetricEvalReport
from .models import JudgeVerdict, Task, VerificationReport

_STOP = object()


@dataclass(slots=True)
class MergeJob:
    task: Task
    wt: WorktreeHandle
    run_id: str
    commit_msg: str
    impl_cfg: RoleHarnessConfig
    files_changed: list[str]
    diff_lines: int
    prod_diff_lines: int
    ver: VerificationReport
    ver_dict: dict[str, Any]
    verdict: JudgeVerdict
    judge_dict: dict[str, Any]
    browser_eval: BrowserEvalReport | None
    metric_eval: MetricEvalReport | None
    metric_kv_key: str
    baseline_tests: int | None
    combined_contract_checks: list[str]


class SerializedMergeQueue:
    """Single-worker FIFO queue that serializes base-branch merges off the parallel worker pool."""

    def __init__(
        self,
        process_fn: Callable[[MergeJob], dict[str, Any]],
        *,
        thread_name: str = "rice-paddy-merge-queue",
    ) -> None:
        self._process_fn = process_fn
        self._thread_name = thread_name
        self._queue: queue.Queue[tuple[MergeJob, Future[dict[str, Any]]] | object] = queue.Queue()
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._closed = False
        self._pending = 0

    @property
    def is_closed(self) -> bool:
        with self._lock:
            return self._closed

    def _ensure_started_locked(self) -> None:
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(
                target=self._worker_loop,
                name=self._thread_name,
                daemon=True,
            )
            self._thread.start()

    def submit(self, job: MergeJob) -> Future[dict[str, Any]]:
        """Enqueue a MergeJob non-blockingly and return a Future for its Phase D outcome."""
        with self._lock:
            if self._closed:
                raise RuntimeError("SerializedMergeQueue is closed")
            fut: Future[dict[str, Any]] = Future()
            self._pending += 1
            self._ensure_started_locked()
            self._queue.put((job, fut))
            return fut

    def submit_and_wait(self, job: MergeJob) -> dict[str, Any]:
        """Submit a MergeJob and block until the serialized merge worker completes it."""
        return self.submit(job).result()

    def pending_count(self) -> int:
        """Return approximate count of queued + in-flight merge jobs."""
        with self._lock:
            return self._pending

    def close(self, wait: bool = True) -> None:
        """Stop the worker thread cleanly after draining queued jobs; safe to call repeatedly."""
        with self._lock:
            thread = self._thread
            if not self._closed:
                self._closed = True
                if thread is not None and thread.is_alive():
                    self._queue.put(_STOP)
        if wait and thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join()

    def _worker_loop(self) -> None:
        while True:
            item = self._queue.get()
            if item is _STOP:
                self._queue.task_done()
                break
            job, fut = item  # type: ignore[misc]
            try:
                if not fut.set_running_or_notify_cancel():
                    continue
                result = self._process_fn(job)
                fut.set_result(result)
            except BaseException as exc:
                if not fut.done():
                    fut.set_exception(exc)
            finally:
                with self._lock:
                    self._pending = max(0, self._pending - 1)
                self._queue.task_done()
