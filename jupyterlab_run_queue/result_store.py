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
import os
import shutil
import time
import typing as t
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.private_file import write_private
from jupyterlab_run_queue.run_queue import CANCELLED, SKIPPED

#: Why a result is not there any more.
TOO_OLD = "too_old"
KERNEL_LIMIT = "kernel_limit"
TOTAL_LIMIT = "total_limit"

#: Why a result is in memory only.
LOW_SPACE = "low_space"
WRITE_FAILED = "write_failed"

_Value = t.TypeVar("_Value")

_FORMAT = 1
_EXPIRED = "expired.jsonl"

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


def _content(meta: dict[str, t.Any], outputs: str) -> bytes:
    """The file of a result."""
    return f"{json.dumps({'format': _FORMAT, **meta})}\n{outputs}\n".encode()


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
        # Whether the file has expired results that are not remembered any more.
        self._expired_stale = False
        self._kernel_bytes: dict[str, int] = {}
        self._total_bytes = 0
        self._thread = ThreadPoolExecutor(1, "run-queue-results")
        self._tasks: set[asyncio.Task] = set()
        if directory is not None:
            try:
                self._load(directory)
            except OSError as error:
                get_logger().error("The results cannot be kept on disk: %s", type(error).__name__)
                self.directory = None

    # -- the index

    def keep(self, meta: dict[str, t.Any], outputs: str) -> None:
        """Keep a result. One without a document stays in memory."""
        entry = _Entry(meta, len(_content(meta, outputs)), outputs)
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
        self._forget_old()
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
        self._forget_old()
        return self._chosen(self._expired_of.get(document_id, {}), ids)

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
        self._resize(entry, len(_content(entry.meta, entry.outputs)))
        self._shrink()
        self._save_soon(entry)

    def _entry(self, request_id: str) -> _Entry | None:
        self._forget_old()
        return self._entries.get(request_id)

    def _add(self, entry: _Entry) -> None:
        self._entries[entry.request_id] = entry
        self._of.setdefault(entry.document_id, {})[entry.request_id] = entry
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

    def _forget_old(self) -> None:
        limit = self._now() - self.max_age
        # Only the first ones are looked at: this is done at every question.
        while self._entries and (entry := _first(self._entries)).meta["ended"] <= limit:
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
            "document_updated": entry.meta.get("document_updated"),
            "reason": reason,
            "expired": self._now(),
        }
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

    def _expired_on_disk(self) -> list[dict[str, t.Any]]:
        """What the file of the expired results should have."""
        self._expired_stale = False
        return [e for e in self._expired.values() if e["document_id"] is not None]

    def clean(self) -> None:
        """Forget what is too old, and try again to write what could not be."""
        self._shrink()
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
            await self._run(self._write, self._path(entry.request_id), entry.meta, outputs)
        except _LowSpaceError:
            problem = LOW_SPACE
        except (OSError, ValueError) as error:
            problem = WRITE_FAILED
            get_logger().error("A result cannot be written: %s", type(error).__name__)
        if problem is None and entry.outputs is outputs:
            entry.outputs = None
        entry.problem = problem

    def _write(self, path: Path, meta: dict[str, t.Any], outputs: str) -> None:
        data = _content(meta, outputs)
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
            with open(
                os.open(path.with_name(_EXPIRED), os.O_CREAT | os.O_WRONLY | os.O_APPEND, 0o600),
                "w",
                encoding="utf-8",
            ) as f:
                f.write(json.dumps(tombstone) + "\n")
        except OSError as error:
            get_logger().error("A result cannot be removed: %s", type(error).__name__)

    def _write_expired(self, tombstones: list[dict[str, t.Any]]) -> None:
        data = "".join(json.dumps(tombstone) + "\n" for tombstone in tombstones).encode()
        try:
            write_private(t.cast(Path, self.directory) / _EXPIRED, data)
        except OSError as error:
            get_logger().error("The list of old results failed: %s", type(error).__name__)

    def _load(self, directory: Path) -> None:
        """Read what an earlier server kept. What is not ours is left alone."""
        directory.mkdir(parents=True, exist_ok=True)
        directory.chmod(0o700)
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
                entries.append(_Entry({"kernel_id": "", **meta}, path.stat().st_size))
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                continue
        for entry in sorted(entries, key=lambda entry: entry.meta["ended"]):
            self._add(entry)
        expired = directory / _EXPIRED
        if expired.exists():
            with expired.open(encoding="utf-8", errors="replace") as f:
                for line in f:
                    try:
                        tombstone = json.loads(line)
                        if tombstone["expired"] > self._now() - self.max_age:
                            self._remember(tombstone)
                    except (ValueError, KeyError, TypeError):
                        continue
            self._write_expired(self._expired_on_disk())
        self._shrink()

    async def close(self) -> None:
        """Write what is not written yet."""
        for entry in list(self._entries.values()):
            if entry.timer is not None:
                self._patched(entry)
        if self._tasks:
            await asyncio.wait(set(self._tasks), timeout=30)
        await asyncio.to_thread(self._thread.shutdown)
