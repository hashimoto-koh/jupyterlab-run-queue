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
from dataclasses import dataclass, field

from jupyterlab_run_queue.models import PendingInput

QUEUED = "queued"
RUNNING = "running"
WAITING_INPUT = "waiting_input"
SUCCEEDED = "succeeded"
FAILED = "failed"
CANCELLED = "cancelled"
SKIPPED = "skipped"
#: Sent to the kernel, and its outcome is not known.
LOST = "lost"

ACTIVE = frozenset({RUNNING, WAITING_INPUT})
TERMINAL = frozenset({SUCCEEDED, FAILED, CANCELLED, SKIPPED, LOST})

#: Of a cell, what a list of requests shows.
EXCERPT_LENGTH = 80

#: Tag of a cell whose exception does not stop the ones after it.
RAISES_EXCEPTION = "raises-exception"


class QueueError(Exception):
    """An operation the queue refuses, with the HTTP status that says so."""

    def __init__(self, status: int, reason: str, message: str):
        super().__init__(message)
        self.status = status
        #: What went wrong, for a program.
        self.reason = reason


@dataclass(frozen=True)
class Cell:
    """What a client asks to run: the code as it was when it asked."""

    code: str
    cell_id: str | None = None
    tags: tuple[str, ...] = ()
    record_timing: bool = False


@dataclass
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
    #: Why it ended so, when its state does not say.
    detail: str | None = None
    #: The outputs: a list while it runs, its JSON once it ended.
    outputs: list[t.Any] | str = field(default_factory=list)
    execution_count: int | None = None
    #: Whether the kernel may have received it.
    sent: bool = False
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

    def outputs_json(self) -> str:
        return self.outputs if isinstance(self.outputs, str) else json.dumps(self.outputs)

    def summary(self) -> dict[str, t.Any]:
        """What a list shows: neither the outputs nor the whole code."""
        first = next((line.strip() for line in self.cell.code.splitlines() if line.strip()), "")
        return {
            "request_id": self.request_id,
            "batch_id": self.batch_id,
            "cell_id": self.cell.cell_id,
            "seq": self.seq,
            "state": self.state,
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
                self._operations.pop(epoch, None)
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
    ) -> dict[str, t.Any]:
        """Do an operation, or answer as it was answered if it was done.

        `operation_id` is ``<epoch>.<what the client made up>``.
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
        answer = do()
        done[key] = _Operation(digest, answer)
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

    def add(
        self,
        cell: Cell,
        document_id: str | None = None,
        batch_id: str | None = None,
        document_path: str | None = None,
    ) -> Request:
        """Queue one request at the end."""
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
            self.revision += 1

    def take_input(self) -> Request:
        """Answer the pending input: only one answer gets here."""
        if self.running is None or not self.pending_input.is_pending():
            raise QueueError(409, "no_pending_input", "The kernel is not waiting for an input.")
        self.pending_input.clear()
        self.running.state = RUNNING
        self.revision += 1
        return self.running

    def finish(self, request: Request, state: str, detail: str | None = None) -> None:
        """End the running request; a failure takes the ones behind it along."""
        if request.terminal:
            return
        if self.running is request:
            self.running = None
        self.pending_input.clear()
        self._end(request, state, detail)
        if state == FAILED and RAISES_EXCEPTION not in request.cell.tags:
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
            return {
                "kernel_id": self.kernel_id,
                "document_id": document_id,
                "generation": self.generation,
                "operation_id": operation_id,
                "removed": [r.request_id for r in removed],
            }

        return self._once(document_id, operation_id, generation, ["stop"], do)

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
        request.state = state
        request.detail = detail
        request.ended = time.time()
        request.outputs = request.outputs_json()
        self.revision += 1
        self._on_end(request)
