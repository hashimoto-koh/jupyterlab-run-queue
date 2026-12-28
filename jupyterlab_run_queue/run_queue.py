# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The run queue of one kernel, and the states of its requests.

Nothing here awaits. Jupyter Server runs its extensions on one event loop, so a
method of `KernelQueue` is a critical section: a request is claimed, removed or
stopped by whichever call runs first, and the others see the result. Whatever
takes time (the kernel, the documents, authorization) is done by the callers,
who check again when they come back.

Nothing here interrupts a kernel, stops it, or ends a worker either.
"""

from __future__ import annotations

import hashlib
import json
import time
import typing as t
import uuid
from collections import deque
from dataclasses import dataclass, field, replace

from jupyterlab_run_queue.models import PendingInput

QUEUED = "queued"
RUNNING = "running"
WAITING_INPUT = "waiting_input"
SUCCEEDED = "succeeded"
FAILED = "failed"
#: Failed because someone interrupted the kernel.
INTERRUPTED = "interrupted"
CANCELLED = "cancelled"
SKIPPED = "skipped"
#: Sent to the kernel, and its outcome is not known.
LOST = "lost"

ACTIVE = frozenset({RUNNING, WAITING_INPUT})
TERMINAL = frozenset({SUCCEEDED, FAILED, INTERRUPTED, CANCELLED, SKIPPED, LOST})

#: Of a cell, what a list of requests shows.
EXCERPT_LENGTH = 80

#: Tag of a cell whose exception does not stop the ones after it.
RAISES_EXCEPTION = "raises-exception"


class QueueError(Exception):
    """An operation the queue refuses, with the HTTP status that says so."""

    def __init__(
        self, status: int, reason: str, message: str, retry_after: float | None = None, **details
    ):
        super().__init__(message)
        self.status = status
        #: What went wrong, for a program.
        self.reason = reason
        #: Seconds after which it may work, when that is known.
        self.retry_after = retry_after
        self.details = details


@dataclass(frozen=True)
class Limits:
    """What a queue takes before it refuses more."""

    #: Requests that wait or run, and the bytes of their code.
    requests: int = 1000
    code_bytes: int = 16 * 1024 * 1024
    #: Operations remembered to answer them again, and the bytes of the answers.
    operations: int = 100_000
    operation_bytes: int = 32 * 1024 * 1024
    #: Of the operations, those kept for taking requests out.
    reserved: float = 0.1


@dataclass(frozen=True)
class Cell:
    """What a client asks to run: the code as it was when it asked."""

    code: str
    cell_id: str | None = None
    tags: tuple[str, ...] = ()
    record_timing: bool = False


@dataclass(eq=False)
class Request:
    """One execution asked for. Two of the same cell are two requests."""

    request_id: str
    kernel_id: str
    generation: str
    #: Its rank among all the requests the kernel queue accepted.
    seq: int
    cell: Cell
    #: The document it belongs to; requests without one are not related.
    document_id: str | None = None
    batch_id: str | None = None
    #: The path a client of the older routes named the document by.
    document_path: str | None = None
    state: str = QUEUED
    #: Counts the edits of its code while it waits.
    version: int = 1
    #: Why it ended so, when its state does not say.
    detail: str | None = None
    #: The outputs while it runs; the store has them once it ended.
    outputs: list[t.Any] = field(default_factory=list)
    execution_count: int | None = None
    #: Whether the kernel may have received it.
    sent: bool = False
    #: Whether the kernel was interrupted while it ran.
    interrupted: bool = False
    #: Whether outputs may be missing: the kernel did not say they were over.
    outputs_incomplete: bool = False
    #: The input it waits for, a new one each time.
    input_id: str | None = None
    #: Whether its outputs went to the shared document; None before it is known.
    document_updated: bool | None = None
    created: float = field(default_factory=time.time)
    started: float | None = None
    ended: float | None = None

    @property
    def terminal(self) -> bool:
        return self.state in TERMINAL

    @property
    def code_digest(self) -> str:
        """Compared with the source a page shows, to tell that it changed."""
        return hashlib.sha256(self.cell.code.encode("utf-8")).hexdigest()

    def summary(self) -> dict[str, t.Any]:
        """What a list shows: neither the outputs nor the whole code."""
        first = next((line.strip() for line in self.cell.code.splitlines() if line.strip()), "")
        # What runs can be compared with what a page shows; the ones that wait
        # may still change, and there can be many.
        digest = {"code_digest": self.code_digest} if self.state in ACTIVE else {}
        return {
            **digest,
            "request_id": self.request_id,
            "batch_id": self.batch_id,
            "cell_id": self.cell.cell_id,
            "seq": self.seq,
            "version": self.version,
            "state": self.state,
            "input_id": self.input_id,
            "excerpt": first[:EXCERPT_LENGTH],
        }

    def result(self) -> dict[str, t.Any]:
        """Everything but the code and the outputs."""
        return {
            **self.summary(),
            "kernel_id": self.kernel_id,
            "generation": self.generation,
            "document_id": self.document_id,
            "detail": self.detail,
            "execution_count": self.execution_count,
            "document_updated": self.document_updated,
            "outputs_incomplete": self.outputs_incomplete,
            "code_digest": self.code_digest,
            "created": self.created,
            "started": self.started,
            "ended": self.ended,
        }


@dataclass(frozen=True)
class _Operation:
    """An operation that was done, to answer it the same when it is sent again."""

    content: str
    answer: dict[str, t.Any]
    size: int


@dataclass(frozen=True)
class Seen:
    """A cell of the queue as a client saw it: its waiting requests and their versions."""

    cell_id: str
    versions: t.Mapping[str, int]


class KernelQueue:
    """The requests of one generation of a kernel, run one at a time in order.

    A kernel that restarts under the same id is another generation, and gets
    another queue: nothing goes from one to the other.
    """

    def __init__(
        self,
        kernel_id: str,
        *,
        epoch_lifetime: float = 600,
        limits: Limits | None = None,
        on_end: t.Callable[[Request], None] = lambda request: None,
        clock: t.Callable[[], float] = time.monotonic,
    ):
        self.kernel_id = kernel_id
        self.generation = uuid.uuid4().hex
        self.pending_input = PendingInput()
        #: Set when the kernel of this generation is gone.
        self.closed: str | None = None
        #: The request the worker has claimed.
        self.running: Request | None = None
        #: Changes with everything a list of the queue shows.
        self.revision = 0
        self._queued: deque[Request] = deque()
        self._seq = 0
        self._on_end = on_end
        self._clock = clock
        self._epoch_lifetime = epoch_lifetime
        self.limits = limits or Limits()
        self._code_bytes = 0
        self._operation_count = 0
        self._operation_bytes = 0
        # Epoch -> when it ends, oldest first.
        self._epochs: dict[str, float] = {}
        # Epoch -> document and operation id -> what was done.
        self._operations: dict[str, dict[tuple[str, str], _Operation]] = {}

    # -- reading

    @property
    def queued(self) -> tuple[Request, ...]:
        return tuple(self._queued)

    def requests(self) -> list[Request]:
        """The running request, then the queued ones in order."""
        return [*([self.running] if self.running else []), *self._queued]

    def view(self, document_id: str) -> dict[str, t.Any]:
        """What a client of `document_id` may know of the queue."""
        epoch, remaining = self._current_epoch()
        return {
            "kernel_id": self.kernel_id,
            "document_id": document_id,
            "generation": self.generation,
            "epoch": epoch,
            "epoch_expires_in": remaining,
            "revision": self.revision,
            "other_execution_active": (
                self.running is not None and self.running.document_id != document_id
            ),
            "requests": [r.summary() for r in self.requests() if r.document_id == document_id],
        }

    # -- operations, answered once

    def _current_epoch(self) -> tuple[str, float]:
        """The epoch new operations are made in, and the seconds it has left.

        A new one is issued halfway through, so that a client always holds
        one that is good for a while.
        """
        now = self._clock()
        for epoch, end in list(self._epochs.items()):
            if end <= now:
                del self._epochs[epoch]
                for operation in self._operations.pop(epoch, {}).values():
                    self._operation_count -= 1
                    self._operation_bytes -= operation.size
        last = next(reversed(self._epochs), None)
        if last is None or self._epochs[last] - now < self._epoch_lifetime / 2:
            last = uuid.uuid4().hex
            self._epochs[last] = now + self._epoch_lifetime
            self._operations[last] = {}
        return last, self._epochs[last] - now

    def _once(
        self,
        document_id: str,
        operation_id: str,
        generation: str,
        content: t.Any,
        do: t.Callable[[], dict[str, t.Any]],
        *,
        reserved: bool = False,
    ) -> dict[str, t.Any]:
        """Do an operation, or answer as it was answered if it was done.

        `operation_id` is ``<epoch>.<what the client made up>``. A `reserved`
        operation takes requests out: it is done when others are refused.
        """
        self.check_generation(generation)
        self._current_epoch()
        done = self._operations.get(operation_id.partition(".")[0])
        if done is None:
            raise QueueError(410, "epoch_expired", "The operation id is too old, or not ours.")
        key = (document_id, operation_id)
        digest = hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()
        if key in done:
            if done[key].content != digest:
                raise QueueError(
                    409, "operation_id_reused", "The operation id names another operation."
                )
            return done[key].answer
        share = 1 if reserved else 1 - self.limits.reserved
        if (
            self._operation_count >= self.limits.operations * share
            or self._operation_bytes >= self.limits.operation_bytes * share
        ):
            raise QueueError(
                429,
                "too_many_operations",
                "Too many operations are remembered.",
                # When the first of them are not any more.
                retry_after=max(0.0, min(self._epochs.values()) - self._clock()),
            )
        answer = do()
        size = len(digest) + len(operation_id) + len(json.dumps(answer))
        done[key] = _Operation(digest, answer, size)
        self._operation_count += 1
        self._operation_bytes += size
        return answer

    def operation(self, document_id: str, operation_id: str) -> dict[str, t.Any] | None:
        """How an operation was answered, None if it is not known."""
        self._current_epoch()
        done = self._operations.get(operation_id.partition(".")[0], {})
        operation = done.get((document_id, operation_id))
        return operation.answer if operation is not None else None

    def check_generation(self, generation: str) -> None:
        if self.closed is not None or generation != self.generation:
            raise QueueError(
                409, "generation_mismatch", "The kernel was restarted; read the queue again."
            )

    # -- changes

    def submit(
        self,
        document_id: str,
        batch_id: str,
        generation: str,
        cells: t.Sequence[Cell],
    ) -> dict[str, t.Any]:
        """Queue every cell, in order, or none."""

        def do() -> dict[str, t.Any]:
            self._check_room(cells)
            requests = [
                self.add(cell, document_id=document_id, batch_id=batch_id) for cell in cells
            ]
            return {
                "kernel_id": self.kernel_id,
                "document_id": document_id,
                "generation": self.generation,
                "batch_id": batch_id,
                "accepted": len(requests),
                "requests": [
                    {"request_id": r.request_id, "cell_id": r.cell.cell_id, "seq": r.seq}
                    for r in requests
                ],
            }

        content = [
            "batch",
            [[cell.cell_id, cell.code, sorted(cell.tags), cell.record_timing] for cell in cells],
        ]
        return self._once(document_id, batch_id, generation, content, do)

    def _check_room(self, cells: t.Sequence[Cell], replaced: int = 0) -> None:
        """Refuse what would make the queue too long."""
        code_bytes = sum(len(cell.code.encode("utf-8")) for cell in cells)
        count = len(self.requests()) + (0 if replaced else len(cells))
        if (
            count > self.limits.requests
            or self._code_bytes + code_bytes - replaced > self.limits.code_bytes
        ):
            raise QueueError(
                429, "queue_full", "Too many cells wait for this kernel.", retry_after=5
            )

    def add(
        self,
        cell: Cell,
        document_id: str | None = None,
        batch_id: str | None = None,
        document_path: str | None = None,
    ) -> Request:
        """Queue one request at the end."""
        self._check_room([cell])
        self._code_bytes += len(cell.code.encode("utf-8"))
        self._seq += 1
        self.revision += 1
        request = Request(
            request_id=str(uuid.uuid4()),
            kernel_id=self.kernel_id,
            generation=self.generation,
            seq=self._seq,
            cell=cell,
            document_id=document_id,
            batch_id=batch_id,
            document_path=document_path,
        )
        self._queued.append(request)
        return request

    def claim(self) -> Request | None:
        """Take the next request to run it. From here on it cannot be removed."""
        if self.running is not None:
            msg = "A request is already running."
            raise RuntimeError(msg)
        if self.closed is not None or not self._queued:
            return None
        self.running = request = self._queued.popleft()
        request.state = RUNNING
        request.started = time.time()
        self.revision += 1
        return request

    def input_requested(self, request: Request) -> None:
        """The kernel asks for an input, described by `pending_input`."""
        if self.running is request:
            request.state = WAITING_INPUT
            request.input_id = uuid.uuid4().hex
            self.revision += 1

    def take_input(
        self, document_id: str | None = None, request_id: str | None = None, input_id: str = ""
    ) -> Request:
        """Answer the pending input: only one answer gets here.

        A client names the input it answers; the older route cannot.
        """
        if (
            self.running is None
            or not self.pending_input.is_pending()
            or (
                request_id is not None
                and (self.running.document_id, self.running.request_id, self.running.input_id)
                != (document_id, request_id, input_id)
            )
        ):
            raise QueueError(409, "no_pending_input", "The kernel does not wait for this input.")
        self.pending_input.clear()
        self.running.state = RUNNING
        self.running.input_id = None
        self.revision += 1
        return self.running

    def finish(
        self,
        request: Request,
        state: str,
        detail: str | None = None,
        *,
        stop: bool | None = None,
    ) -> None:
        """End the running request.

        Args:
            stop: whether the ones behind it, in its document, are skipped. By
                default they are after an interrupt, and after a failure the
                cell is not tagged for.
        """
        if request.terminal:
            return
        if stop is None:
            stop = state == INTERRUPTED or (
                state == FAILED and RAISES_EXCEPTION not in request.cell.tags
            )
        if self.running is request:
            self.running = None
        self.pending_input.clear()
        self._end(request, state, detail)
        if stop:
            self._remove(
                lambda r: r.document_id == request.document_id,
                SKIPPED,
                "A request before it failed.",
            )

    def remove(self, document_id: str | None, request_id: str) -> Request:
        """Take one request out of the queue, before it is claimed.

        Asked again, it answers the same. A request that runs or ran is
        refused, whatever became of it.
        """

        def named(request: Request) -> bool:
            return request.request_id == request_id and request.document_id == document_id

        removed = self._remove(named, CANCELLED, "Execution cancelled before it started.")
        if removed:
            return removed[0]
        if self.running is not None and named(self.running):
            raise QueueError(409, "not_queued", "The request is already running.")
        raise QueueError(404, "unknown_request", "There is no such request in the queue.")

    def stop_after_current(
        self, document_id: str, operation_id: str, generation: str
    ) -> dict[str, t.Any]:
        """Take every queued request of a document out. The running one goes on."""

        def do() -> dict[str, t.Any]:
            removed = self._remove(
                lambda r: r.document_id == document_id, CANCELLED, "Stop after current."
            )
            return self._answer(document_id, operation_id, removed=[r.request_id for r in removed])

        return self._once(document_id, operation_id, generation, ["stop"], do, reserved=True)

    def edit(
        self,
        document_id: str,
        operation_id: str,
        generation: str,
        edits: t.Sequence[tuple[Seen, str, tuple[str, ...] | None]],
    ) -> dict[str, t.Any]:
        """Change the code (and the tags) of cells that wait: all of them or none.

        Every waiting request of a cell takes its new code.
        """

        def do() -> dict[str, t.Any]:
            changes = [
                (
                    request,
                    replace(
                        request.cell,
                        code=code,
                        tags=request.cell.tags if tags is None else tags,
                    ),
                )
                for seen, code, tags in edits
                for request in self._as_seen(document_id, seen)
            ]
            before = sum(len(request.cell.code.encode("utf-8")) for request, _ in changes)
            self._check_room([cell for _, cell in changes], before)
            for request, cell in changes:
                self._code_bytes += len(cell.code.encode("utf-8"))
                self._code_bytes -= len(request.cell.code.encode("utf-8"))
                request.cell = cell
                request.version += 1
            self.revision += 1
            return self._answer(
                document_id,
                operation_id,
                edited=[{"request_id": r.request_id, "version": r.version} for r, _ in changes],
            )

        content = ["edit", [[s.cell_id, dict(s.versions), code, tags] for s, code, tags in edits]]
        return self._once(document_id, operation_id, generation, content, do)

    def remove_cells(
        self, document_id: str, operation_id: str, generation: str, cells: t.Sequence[Seen]
    ) -> dict[str, t.Any]:
        """Take every waiting request of the cells out: all of them or none."""

        def do() -> dict[str, t.Any]:
            requests = [r for seen in cells for r in self._as_seen(document_id, seen)]
            ids = {r.request_id for r in requests}
            self._remove(lambda r: r.request_id in ids, CANCELLED, "Removed with its cell.")
            return self._answer(document_id, operation_id, removed=[r.request_id for r in requests])

        content = ["remove", [[seen.cell_id, dict(seen.versions)] for seen in cells]]
        return self._once(document_id, operation_id, generation, content, do, reserved=True)

    def _as_seen(self, document_id: str, seen: Seen) -> list[Request]:
        """The waiting requests of a cell, if they are those the client saw."""
        requests = [
            r
            for r in self._queued
            if r.document_id == document_id and r.cell.cell_id == seen.cell_id
        ]
        if {r.request_id: r.version for r in requests} != dict(seen.versions):
            raise QueueError(
                409, "queue_changed", "The queue is not as it was read; read it again."
            )
        return requests

    def _answer(self, document_id: str, operation_id: str, **done: t.Any) -> dict[str, t.Any]:
        return {
            "kernel_id": self.kernel_id,
            "document_id": document_id,
            "generation": self.generation,
            "operation_id": operation_id,
            **done,
        }

    def remove_document(self, document_id: str, detail: str) -> None:
        """The document runs on another kernel now."""
        self._remove(lambda r: r.document_id == document_id, CANCELLED, detail)

    def fail_queued(self, detail: str) -> None:
        """Nothing can be sent to the kernel: end what waits for it."""
        self._remove(lambda r: True, CANCELLED, detail)

    def close(self, detail: str) -> None:
        """The kernel of this generation is gone, and its requests with it."""
        if self.closed is not None:
            return
        self.closed = detail
        self.fail_queued(detail)
        if self.running is not None:
            self.finish(self.running, LOST if self.running.sent else CANCELLED, detail)

    def _remove(self, which: t.Callable[[Request], bool], state: str, detail: str) -> list[Request]:
        removed = [r for r in self._queued if which(r)]
        if removed:
            self._queued = deque(r for r in self._queued if not which(r))
            for request in removed:
                self._end(request, state, detail)
        return removed

    def _end(self, request: Request, state: str, detail: str | None) -> None:
        self._code_bytes -= len(request.cell.code.encode("utf-8"))
        request.state = state
        request.input_id = None
        request.detail = detail
        request.ended = time.time()
        self.revision += 1
        self._on_end(request)
