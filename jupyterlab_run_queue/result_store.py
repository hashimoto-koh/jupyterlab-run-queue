# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The results of the executions that ended, on disk.

One file per result: a line that describes it, then its outputs. The lines are
all that is read when the server starts, and all that stays in memory. A result
is forgotten when it is too old, or makes too much with the others; that it
was, and why, is remembered for a while.

A result that cannot be written stays in memory, and says so.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import shutil
import time
import typing as t
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.private_file import write_private
from jupyterlab_run_queue.run_queue import CANCELLED, SKIPPED, later_than

#: Why a result is not there any more.
TOO_OLD = "too_old"
KERNEL_LIMIT = "kernel_limit"
TOTAL_LIMIT = "total_limit"

#: Why a result is in memory only.
LOW_SPACE = "low_space"
WRITE_FAILED = "write_failed"

_Value = t.TypeVar("_Value")
#: A document and one of its cells.
_Cell = tuple[t.Any, t.Any]

_FORMAT = 1
_EXPIRED = "expired.jsonl"
_CLOSED = "runs.closed"
_OPEN = "runs.open-"
_HELD = "runs.held-"
_DRAIN_TIMEOUT = 30

#: Seconds an output updated after its execution ended waits to be written, with the next ones.
_PATCH_DELAY = 1.0


@dataclass(eq=False)
class _Entry:
    #: What `Request.result` said of it.
    meta: dict[str, t.Any]
    #: What its file takes, or would take.
    size: int
    #: The outputs as JSON, None once they are on disk.
    outputs: str | None = None
    #: The time of day when it was kept. `ended` may be later than that: it only
    #: tells which one is the last, also when the clock was set back.
    kept: float = 0.0
    #: The same, or when it was loaded, by a clock that is never set.
    since: float = field(default_factory=time.monotonic)
    #: The outputs being updated: newer than the others.
    patched: list[t.Any] | None = None
    problem: str | None = None
    timer: asyncio.TimerHandle | None = field(default=None, repr=False)

    @property
    def request_id(self) -> str:
        return self.meta["request_id"]

    @property
    def document_id(self) -> str | None:
        return self.meta["document_id"]


class _LowSpaceError(OSError):
    pass


def _content(meta: dict[str, t.Any], outputs: str, kept: float) -> bytes:
    """The file of a result."""
    return f"{json.dumps({'format': _FORMAT, 'kept': kept, **meta})}\n{outputs}\n".encode()


def _cell_of(run: dict[str, t.Any]) -> _Cell:
    return run["document_id"], run.get("cell_id")


def _has_run(run: dict[str, t.Any]) -> bool:
    """Whether the kernel had it, or may have had."""
    return run.get("state") not in (CANCELLED, SKIPPED) and run.get("delivered") is not False


def _started(run: dict[str, t.Any]) -> float:
    """When it was; what an older version forgot does not say, and may be the last."""
    started = run.get("started")
    return math.inf if started is None else started


def _first(items: dict[t.Any, _Value]) -> _Value:
    return next(iter(items.values()))


class ResultStore:
    """The results of a server.

    The index belongs to the event loop. The files are used by one thread, so
    that a result is written, read and removed in the order it was asked.

    Args:
        directory: where the files are; None keeps the results in memory.
        max_age: seconds a result is kept.
        max_kernel_bytes: what the results of one kernel may take.
        max_total_bytes: what all of them may take.
        min_free_bytes: nothing is written that leaves less than this on the disk.
        max_expired: how many forgotten results are remembered.
        on_forget: called with the id of a result that is forgotten.
    """

    def __init__(
        self,
        directory: Path | None,
        *,
        max_age: float = 7 * 86400,
        max_kernel_bytes: int = 1_000_000_000,
        max_total_bytes: int = 5_000_000_000,
        min_free_bytes: int = 2_000_000_000,
        max_expired: int = 100_000,
        on_forget: t.Callable[[str], None] = lambda request_id: None,
        now: t.Callable[[], float] = time.time,
    ):
        self.directory = directory
        self.max_age = max_age
        self.max_kernel_bytes = max_kernel_bytes
        self.max_total_bytes = max_total_bytes
        self.min_free_bytes = min_free_bytes
        self.max_expired = max_expired
        self.on_forget = on_forget
        self._now = now
        # By request, oldest first; then the same by document.
        self._entries: dict[str, _Entry] = {}
        self._of: dict[str | None, dict[str, _Entry]] = {}
        self._expired: dict[str, dict[str, t.Any]] = {}
        self._expired_of: dict[str | None, dict[str, dict[str, t.Any]]] = {}
        # How many results are kept of a cell, and its last run if that is not
        # one of them: without it, an older one would be taken for the last.
        self._kept_of: Counter[_Cell] = Counter()
        self._last_run: dict[_Cell, dict[str, t.Any]] = {}
        # Whether the file has lines that are not needed any more.
        self._expired_stale = False
        # An interrupted writer can lose the last run of any cell. Results up
        # to this point remain readable but cannot be put back in a cell.
        self._uncertain_through: float | None = None
        self._history_failed = False
        self._session: t.BinaryIO | None = None
        self._kernel_bytes: dict[str, int] = {}
        self._total_bytes = 0
        self._thread = ThreadPoolExecutor(1, "run-queue-results")
        self._tasks: set[asyncio.Task] = set()
        if directory is not None:
            try:
                self._load(directory)
            except OSError as error:
                get_logger().error("The results cannot be kept on disk: %s", type(error).__name__)
                self._release_session(clean=False)
                self.directory = None

    # -- the index

    def keep(self, meta: dict[str, t.Any], outputs: str) -> None:
        """Keep a result. One without a document stays in memory."""
        kept = self._now()
        entry = _Entry(meta, len(_content(meta, outputs, kept)), outputs, kept)
        self._add(entry)
        self._shrink()
        self._save_soon(entry)

    def describe(self, request_id: str) -> dict[str, t.Any] | None:
        """What is known of a result but its outputs."""
        entry = self._entry(request_id)
        return None if entry is None else self._describe(entry)

    @staticmethod
    def _describe(entry: _Entry) -> dict[str, t.Any]:
        return {
            **entry.meta,
            "saved": entry.outputs is None and entry.patched is None,
            "save_problem": entry.problem,
        }

    @staticmethod
    def _chosen(items: dict[str, _Value], ids: t.Iterable[str] | None) -> list[_Value]:
        """The items with these ids, or all of them."""
        if ids is None:
            return list(items.values())
        return [items[item_id] for item_id in dict.fromkeys(ids) if item_id in items]

    def of_document(
        self, document_id: str, ids: t.Iterable[str] | None = None
    ) -> list[dict[str, t.Any]]:
        """The results of a document, or those of them that have these ids."""
        self._forget_old(document_id)
        entries = self._chosen(self._of.get(document_id, {}), ids)
        return [self._describe(entry) for entry in entries]

    def latest(
        self, document_id: str, ids: t.Iterable[str] | None = None
    ) -> list[dict[str, t.Any]]:
        """Of each cell, the last request that was sent to the kernel.

        If the kernel was not given that one, the cell shows the one before:
        the last that it was given is there too.
        """
        last: dict[tuple[str, bool], dict[str, t.Any]] = {}
        for result in self.of_document(document_id, ids):
            if result["started"] is None or result["state"] in (CANCELLED, SKIPPED):
                continue
            # An older server did not say.
            key = (result["cell_id"], result.get("delivered", True))
            if key not in last or last[key]["started"] <= result["started"]:
                last[key] = result
        return [
            result
            for (cell_id, delivered), result in last.items()
            if delivered
            or (cell_id, True) not in last
            or last[cell_id, True]["started"] <= result["started"]
        ]

    def expired(
        self, document_id: str, ids: t.Iterable[str] | None = None
    ) -> list[dict[str, t.Any]]:
        """The results of a document that were forgotten, and why."""
        self._forget_old(document_id)
        return self._chosen(self._expired_of.get(document_id, {}), ids)

    def ran_again(self, result: dict[str, t.Any]) -> bool:
        """Whether the cell of a result was run after it, or may have been."""
        if self._uncertain_through is not None and result["started"] <= self._uncertain_through:
            return True
        document_id = result["document_id"]
        last = self._last_run.get(_cell_of(result))
        for other in (
            *([] if last is None else [last]),
            *(entry.meta for entry in self._of.get(document_id, {}).values()),
            *self._expired_of.get(document_id, {}).values(),
        ):
            if (
                other.get("cell_id") != result["cell_id"]
                or other["request_id"] == result["request_id"]
                or not _has_run(other)
            ):
                continue
            if _started(other) > result["started"]:
                return True
        return False

    def ran(self, document_id: str, cell_id: str, request_id: str, started: float) -> None:
        """A cell runs: what is kept of it is not its last run any more.

        Queue the record now. Only a drained writer can certify a clean stop.
        """
        if self._kept_of[document_id, cell_id] == 0:
            return
        run = {
            "request_id": request_id,
            "document_id": document_id,
            "cell_id": cell_id,
            "started": started,
            "last_run": True,
        }
        self._note_run(run)
        if self.directory is not None:
            self._thread.submit(self._append, self.directory / _EXPIRED, run)

    def _note_run(self, run: dict[str, t.Any]) -> None:
        """Remember a run as the last one of its cell, if it is, and a result of it is kept."""
        cell = _cell_of(run)
        if self._kept_of[cell] == 0 or not _has_run(run):
            return
        last = self._last_run.get(cell)
        if last is None or _started(last) <= _started(run):
            # The line of the other one is not needed any more.
            self._expired_stale |= last is not None
            self._last_run[cell] = {**run, "last_run": True}

    async def outputs(self, request_id: str) -> list[t.Any] | None:
        """The outputs of a result, None when they are not there any more."""
        entry = self._entry(request_id)
        if entry is None:
            return None
        if entry.patched is not None:
            return entry.patched
        outputs = entry.outputs
        if outputs is None:
            outputs = await self._run(self._read, self._path(request_id))
        return None if outputs is None else json.loads(outputs)

    async def patch(self, request_id: str, index: int, output: dict[str, t.Any]) -> None:
        """Replace an output of a result: a later cell updated it."""
        outputs = await self.outputs(request_id)
        entry = self._entries.get(request_id)
        if entry is None or outputs is None or not 0 <= index < len(outputs):
            return
        outputs[index] = output
        entry.patched = outputs
        if entry.timer is None:
            entry.timer = asyncio.get_running_loop().call_later(_PATCH_DELAY, self._patched, entry)

    def _patched(self, entry: _Entry) -> None:
        """Keep what `patch` made of a result."""
        if entry.timer is not None:
            entry.timer.cancel()
            entry.timer = None
        if self._entries.get(entry.request_id) is not entry:
            return
        entry.outputs, entry.patched = json.dumps(entry.patched), None
        self._resize(entry, len(_content(entry.meta, entry.outputs, entry.kept)))
        self._shrink()
        self._save_soon(entry)

    def _entry(self, request_id: str) -> _Entry | None:
        self._forget_old()
        entry = self._entries.get(request_id)
        if entry is not None and self._is_old(entry):
            self._forget(entry, TOO_OLD)
            return None
        return entry

    def _add(self, entry: _Entry) -> None:
        self._entries[entry.request_id] = entry
        self._of.setdefault(entry.document_id, {})[entry.request_id] = entry
        self._kept_of[_cell_of(entry.meta)] += 1
        size, entry.size = entry.size, 0
        self._resize(entry, size)

    def _resize(self, entry: _Entry, size: int) -> None:
        kernel_id = entry.meta["kernel_id"]
        change, entry.size = size - entry.size, size
        self._total_bytes += change
        left = self._kernel_bytes.get(kernel_id, 0) + change
        if left:
            self._kernel_bytes[kernel_id] = left
        else:
            self._kernel_bytes.pop(kernel_id, None)

    # -- forgetting

    def _is_old(self, entry: _Entry) -> bool:
        age = max(self._now() - entry.kept, time.monotonic() - entry.since)
        return age >= self.max_age

    def _forget_old(self, document_id: str | None = None) -> None:
        # Of all of them only the first ones are looked at: this is done at every
        # question. The clock may have been set between two of them, so the ones
        # of the document that is asked for are looked at one by one.
        while self._entries and self._is_old(entry := _first(self._entries)):
            self._forget(entry, TOO_OLD)
        if document_id is not None:
            for entry in [e for e in self._of.get(document_id, {}).values() if self._is_old(e)]:
                self._forget(entry, TOO_OLD)

    def _shrink(self) -> None:
        self._forget_old()
        for kernel_id in [k for k, n in self._kernel_bytes.items() if n > self.max_kernel_bytes]:
            excess = self._kernel_bytes[kernel_id] - self.max_kernel_bytes
            oldest = []
            for entry in self._entries.values():
                if excess <= 0:
                    break
                if entry.meta["kernel_id"] == kernel_id:
                    oldest.append(entry)
                    excess -= entry.size
            for entry in oldest:
                self._forget(entry, KERNEL_LIMIT)
        while self._entries and self._total_bytes > self.max_total_bytes:
            self._forget(_first(self._entries), TOTAL_LIMIT)

    def _forget(self, entry: _Entry, reason: str) -> None:
        del self._entries[entry.request_id]
        self._drop(self._of, entry.document_id, entry.request_id)
        self._resize(entry, 0)
        if entry.timer is not None:
            entry.timer.cancel()
        tombstone = {
            "request_id": entry.request_id,
            "document_id": entry.meta["document_id"],
            "kernel_id": entry.meta["kernel_id"],
            "cell_id": entry.meta.get("cell_id"),
            "state": entry.meta.get("state"),
            "started": entry.meta.get("started"),
            "delivered": entry.meta.get("delivered"),
            "document_updated": entry.meta.get("document_updated"),
            "reason": reason,
            "expired": self._now(),
        }
        cell = _cell_of(entry.meta)
        self._kept_of[cell] -= 1
        if self._kept_of[cell] == 0:
            del self._kept_of[cell]
            self._expired_stale |= self._last_run.pop(cell, None) is not None
        self._remember(tombstone)
        if self.directory is not None and entry.meta["document_id"] is not None:
            self._thread.submit(self._remove, self._path(entry.request_id), tombstone)
        self.on_forget(entry.request_id)

    @staticmethod
    def _drop(
        index: dict[str | None, dict[str, t.Any]], document_id: str | None, request_id: str
    ) -> None:
        of_document = index[document_id]
        del of_document[request_id]
        if not of_document:
            del index[document_id]

    def _remember(self, tombstone: dict[str, t.Any]) -> None:
        """Remember that a result was forgotten, and no more of them than `max_expired`."""
        request_id, document_id = tombstone["request_id"], tombstone["document_id"]
        if request_id in self._expired:
            self._drop(self._expired_of, self._expired.pop(request_id)["document_id"], request_id)
        self._expired[request_id] = tombstone
        self._expired_of.setdefault(document_id, {})[request_id] = tombstone
        while len(self._expired) > self.max_expired:
            self._drop_expired(_first(self._expired))

    def _drop_expired(self, tombstone: dict[str, t.Any]) -> None:
        del self._expired[tombstone["request_id"]]
        self._drop(self._expired_of, tombstone["document_id"], tombstone["request_id"])
        self._expired_stale = True
        self._note_run(tombstone)

    def _expired_on_disk(self) -> list[dict[str, t.Any]]:
        """What the file of the expired results should have."""
        self._expired_stale = False
        lines = (*self._last_run.values(), *self._expired.values())
        return [line for line in lines if line["document_id"] is not None]

    def clean(self) -> None:
        """Forget what is too old, and try again to write what could not be."""
        self._shrink()
        # The clock may have been set between two of them.
        for entry in [e for e in self._entries.values() if self._is_old(e)]:
            self._forget(entry, TOO_OLD)
        limit = self._now() - self.max_age
        for tombstone in [e for e in self._expired.values() if e["expired"] <= limit]:
            self._drop_expired(tombstone)
        # The others were added to the file, which only grows otherwise.
        if self._expired_stale and self.directory is not None:
            self._thread.submit(self._write_expired, self._expired_on_disk())
        for entry in list(self._entries.values()):
            if entry.problem is not None:
                self._save_soon(entry)

    # -- the files

    def _path(self, request_id: str) -> Path:
        return t.cast(Path, self.directory) / f"{request_id}.json"

    async def _run(self, function: t.Callable[..., t.Any], *args: t.Any) -> t.Any:
        return await asyncio.get_running_loop().run_in_executor(self._thread, function, *args)

    def _save_soon(self, entry: _Entry) -> None:
        if self.directory is not None and entry.meta["document_id"] is not None:
            task = asyncio.ensure_future(self._save(entry))
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)

    async def _save(self, entry: _Entry) -> None:
        outputs = entry.outputs
        if outputs is None or self._entries.get(entry.request_id) is not entry:
            return
        problem = None
        try:
            data = _content(entry.meta, outputs, entry.kept)
            await self._run(self._write, self._path(entry.request_id), data)
        except _LowSpaceError:
            problem = LOW_SPACE
        except (OSError, ValueError) as error:
            problem = WRITE_FAILED
            get_logger().error("A result cannot be written: %s", type(error).__name__)
        if problem is None and entry.outputs is outputs:
            entry.outputs = None
        entry.problem = problem

    def _write(self, path: Path, data: bytes) -> None:
        if shutil.disk_usage(path.parent).free - len(data) < self.min_free_bytes:
            raise _LowSpaceError
        write_private(path, data)

    @staticmethod
    def _read(path: Path) -> str | None:
        try:
            with path.open(encoding="utf-8") as f:
                f.readline()
                return f.readline()
        except OSError:
            return None

    def _remove(self, path: Path, tombstone: dict[str, t.Any]) -> None:
        try:
            path.unlink(missing_ok=True)
        except OSError as error:
            get_logger().error("A result cannot be removed: %s", type(error).__name__)
        self._append(path.with_name(_EXPIRED), tombstone)

    def _append(self, path: Path, line: dict[str, t.Any]) -> None:
        try:
            flags = os.O_CREAT | os.O_WRONLY | os.O_APPEND
            with open(os.open(path, flags, 0o600), "w", encoding="utf-8") as f:
                f.write(json.dumps(line) + "\n")
        except OSError as error:
            self._history_failed = True
            get_logger().error("The list of old results failed: %s", type(error).__name__)

    def _write_expired(self, tombstones: list[dict[str, t.Any]]) -> None:
        data = "".join(json.dumps(tombstone) + "\n" for tombstone in tombstones).encode()
        try:
            write_private(t.cast(Path, self.directory) / _EXPIRED, data)
            # The same worker serializes appends and complete rewrites.
            self._history_failed = False
        except OSError as error:
            self._history_failed = True
            get_logger().error("The list of old results failed: %s", type(error).__name__)

    def _start_session(self, directory: Path) -> None:
        """Publish our own marker before reading any results.

        A different server may finish while this one is running. Its clean
        stop cannot certify that our writer drained. The lock lasts only as
        long as this process and lets a later server retire abandoned markers.
        """
        path = directory / (_OPEN + uuid.uuid4().hex)
        if os.name == "posix":
            import fcntl

            temporary = path.with_name("." + path.name)
            self._session = open(temporary, "xb")
            os.fchmod(self._session.fileno(), 0o600)
            try:
                fcntl.flock(self._session, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as error:
                # A later server may have working locks. Tell it that taking
                # this lock would not prove the owner has stopped.
                self._session.write(b"unlocked")
                self._session.flush()
                get_logger().warning(
                    "Cannot lock the results marker (%s). After a crash, remove it "
                    "only with all servers stopped: %s",
                    type(error).__name__,
                    path,
                )
            temporary.rename(path)
        else:
            # On Windows an open file cannot be unlinked.
            self._session = open(path, "xb")
        self._session_path = path

    def _release_session(self, *, clean: bool) -> None:
        if self._session is None:
            return
        self._session.close()
        self._session = None
        if clean:
            try:
                self._session_path.unlink(missing_ok=True)
            except OSError as error:
                get_logger().warning("Cannot remove the open marker: %s", type(error).__name__)

    def _other_sessions(self, directory: Path) -> bool:
        found = False
        for path in directory.glob(_OPEN + "?" * 32):
            if path == self._session_path:
                continue
            try:
                uuid.UUID(hex=path.name[len(_OPEN) :])
            except ValueError:
                continue
            found = True
            try:
                if os.name == "posix":
                    import fcntl

                    # NFS requires write access for an exclusive lock.
                    with path.open("r+b") as marker:
                        fcntl.flock(marker, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        if not marker.read(1):
                            path.unlink()
                else:
                    path.unlink()
            except OSError:
                # A live owner removes its own marker at shutdown.
                continue
        return found

    def _hold_loaded_results(self) -> None:
        for entry in self._entries.values():
            self._hold_through(entry.meta["ended"])

    def _hold_through(self, cutoff: float) -> None:
        if self._uncertain_through is None or cutoff > self._uncertain_through:
            self._uncertain_through = cutoff
            later_than(cutoff)

    @staticmethod
    def _holds(directory: Path) -> t.Iterator[tuple[Path, float]]:
        for path in directory.glob(_HELD + "*"):
            try:
                cutoff = float.fromhex(path.name[len(_HELD) :])
            except (ValueError, OverflowError):
                continue
            if math.isfinite(cutoff) and path.name == _HELD + cutoff.hex():
                yield path, cutoff

    def _record_stop(self, directory: Path) -> None:
        # A single mutable cutoff loses updates if servers stop together.
        # Publish each distinct cutoff independently, even without flock.
        # Retire only strictly older ones after the new one is visible.
        holds = list(self._holds(directory))
        cutoff = self._uncertain_through
        for _, prior in holds:
            if cutoff is None or prior > cutoff:
                cutoff = prior
        if cutoff is not None:
            marker = directory / (_HELD + float(cutoff).hex())
            os.close(os.open(marker, os.O_CREAT | os.O_WRONLY, 0o600))
            for path, prior in holds:
                if prior < cutoff:
                    path.unlink(missing_ok=True)
        data = json.dumps({"uncertain_through": cutoff}).encode()
        write_private(directory / _CLOSED, data)

    def _resume(self, directory: Path) -> None:
        """Consume a previous clean stop only when no other writer is outstanding."""
        marker = directory / _CLOSED
        try:
            data = marker.read_bytes()
            marker.unlink()
            cutoff = json.loads(data)["uncertain_through"]
            if cutoff is not None and not (
                isinstance(cutoff, (float, int)) and math.isfinite(cutoff)
            ):
                raise ValueError
        except (FileNotFoundError, ValueError, KeyError, TypeError):
            self._hold_loaded_results()
        else:
            if cutoff is not None:
                self._hold_through(cutoff)
        for _, prior in self._holds(directory):
            self._hold_through(prior)
        if self._other_sessions(directory):
            self._hold_loaded_results()
            get_logger().warning("Another server uses this results directory or ended abruptly.")

    def _load(self, directory: Path) -> None:
        """Read what an earlier server kept. What is not ours is left alone."""
        directory.mkdir(parents=True, exist_ok=True)
        directory.chmod(0o700)
        self._start_session(directory)
        entries = []
        for path in directory.glob("*.json"):
            try:
                uuid.UUID(path.stem)
                with path.open(encoding="utf-8") as f:
                    meta = json.loads(f.readline())
                if meta.pop("format") != _FORMAT or meta["request_id"] != path.stem:
                    continue
                if not isinstance(meta["ended"], (int, float)) or not meta["document_id"]:
                    continue
                # One of an older version does not say when it was kept.
                kept = min(float(meta.pop("kept", meta["ended"])), self._now())
                meta = {"kernel_id": "", **meta}
                entries.append(_Entry(meta, path.stat().st_size, kept=kept))
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                continue
        for entry in sorted(entries, key=lambda entry: entry.meta["ended"]):
            self._add(entry)
            later_than(entry.meta["ended"])
        self._resume(directory)
        expired = directory / _EXPIRED
        if expired.exists():
            damaged = False
            with expired.open(encoding="utf-8", errors="replace") as f:
                for line in f:
                    try:
                        tombstone = json.loads(line)
                        later_than(tombstone.get("started") or 0)
                        if tombstone.get("last_run"):
                            self._note_run(tombstone)
                        elif tombstone["expired"] > self._now() - self.max_age:
                            self._remember(tombstone)
                        else:
                            self._note_run(tombstone)
                    except (ValueError, KeyError, TypeError, AttributeError):
                        # The damaged row predates this server. The rewrite
                        # below discards it. Only a failed write taints new runs.
                        damaged = True
            if damaged:
                self._hold_loaded_results()
            self._write_expired(self._expired_on_disk())
        self._shrink()

    async def _drain(self) -> None:
        for entry in list(self._entries.values()):
            if entry.timer is not None:
                self._patched(entry)
        if self._tasks:
            await asyncio.wait(set(self._tasks))
        # This barrier covers queued history appends as well as result files.
        # Do not make another thread join a stalled writer.
        if self.directory is not None:
            await self._run(lambda: None)
            if self._history_failed:
                await self._run(self._write_expired, self._expired_on_disk())
            if not self._history_failed and any(e.document_id for e in self._entries.values()):
                await self._run(self._record_stop, self.directory)

    async def close(self) -> None:
        """Drain the writer. A timeout or failure leaves the open marker behind."""
        clean = False
        try:
            await asyncio.wait_for(self._drain(), timeout=_DRAIN_TIMEOUT)
            clean = not self._history_failed
        except asyncio.TimeoutError:
            get_logger().warning("Timed out writing results. Some results may be unsaved.")
        except OSError as error:
            get_logger().error("Cannot record a clean stop: %s", type(error).__name__)
        finally:
            self._thread.shutdown(wait=False, cancel_futures=not clean)
            self._release_session(clean=clean)
