# Copyright (c) 2024-2025 Datalayer, Inc.
#
# Distributed under the terms of the Modified BSD License.

from __future__ import annotations

import asyncio
import json
import typing as t
import uuid
from dataclasses import asdict
from itertools import groupby

import jupyter_server
import jupyter_server.services
import jupyter_server.services.kernels
import jupyter_server.services.kernels.kernelmanager
import zmq
from jupyter_core.utils import ensure_async

from jupyterlab_run_queue.actions import (
    _apply_terminal_controls,
    _execute_snippet,
    _get_cell_in_time,
    _stdin_hook,
    _stream_text,
)
from jupyterlab_run_queue.displays import DisplayRegistry, ExecutionDisplays
from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.models import InputDescription
from jupyterlab_run_queue.resolver import BACKEND_YJS, YJS_ROOM_PREFIX
from jupyterlab_run_queue.result_store import ResultStore
from jupyterlab_run_queue.run_queue import (
    CANCELLED,
    FAILED,
    INTERRUPTED,
    LOST,
    QUEUED,
    SUCCEEDED,
    Cell,
    KernelQueue,
    Limits,
    QueueError,
    Request,
)

if t.TYPE_CHECKING:
    from jupyterlab_run_queue.resolver import DocumentResolver

#: Seconds between two looks at whether the kernels are those of the queues.
WATCH_INTERVAL = 0.5

#: Seconds between two cleanings of the results.
CLEAN_INTERVAL = 600

#: Seconds a document that is being opened is waited for, to look at its cells.
LOOK_TIMEOUT = 5

#: Seconds a kernel whose process died is waited for: it may be restarted.
DEAD_KERNEL_TIMEOUT = 30

#: Seconds the channel of the inputs is waited for, on a kernel that answers.
STDIN_TIMEOUT = 5

#: Shown for what was typed into a password field, as JupyterLab does.
HIDDEN_INPUT = "·" * 8
RESTARTED = "The kernel was restarted or shut down."
DIED = "The kernel died."
MOVED = "The notebook was connected to another kernel."


class _KernelReplacedError(Exception):
    """The kernel is not the one the request was accepted for."""


class _DocumentMovedError(Exception):
    """The document runs on another kernel than the one the request was accepted for."""


async def _connect_stdin(client: t.Any) -> None:
    """Connect the channel of the inputs, and wait until the kernel can use it.

    It is connected on its first use otherwise, along with the first request:
    a kernel that asks for an input before that drops what it asks, and waits
    for an answer that nobody knows to give.
    """
    context = client.context
    # The default of the sockets made next: writable once connected, not before.
    context.setsockopt(zmq.IMMEDIATE, 1)
    try:
        socket = client.stdin_channel.socket
    finally:
        context.setsockopt(zmq.IMMEDIATE, 0)
    if not await ensure_async(socket.poll(STDIN_TIMEOUT * 1000, zmq.POLLOUT)):
        get_logger().warning("The kernel may not be able to ask for an input yet.")


def _size(outputs: list[dict[str, t.Any]]) -> dict[str, int]:
    """How much a notebook has of these: with it, a page sees whether some did not come.

    What a stream gets in a row is one output, and shows what a terminal would.
    Its text is measured as a browser does, in units of UTF-16.
    """
    count = length = 0
    for name, group in groupby(outputs, _stream_name):
        if name is None:
            count += len(list(group))
            continue
        text, _ = _apply_terminal_controls("", "".join(_stream_text(o["text"]) for o in group), 0)
        count += 1
        length += len(text.encode("utf-16-le", "surrogatepass")) // 2
    return {"outputs_count": count, "outputs_length": length}


def _stream_name(output: dict[str, t.Any]) -> str | None:
    return output.get("name") if output.get("output_type") == "stream" else None


class ExecutionStack:
    """Runs the requests of the kernels, each kernel's in the order it took them.

    Every request goes through the `KernelQueue` of its kernel, whichever route
    it came by, and one worker per kernel sends them one at a time. The results
    stay available, however often they are read.
    """

    def __init__(
        self,
        manager: jupyter_server.services.kernels.kernelmanager.AsyncMappingKernelManager,
        resolver: DocumentResolver | None,
        execute_reply_timeout: float | None = None,
        document_timeout: float | None = 2,
        epoch_lifetime: float = 600,
        limits: Limits | None = None,
        store: ResultStore | None = None,
        moved: t.Callable[[str, str], t.Awaitable[bool]] | None = None,
    ):
        """
        Args:
            manager: the kernel manager of the server.
            resolver: finds the cells in the shared documents.
            execute_reply_timeout: seconds the reply and the end of the outputs
                of a cell may come apart.
            document_timeout: seconds to wait for the document of a cell.
            epoch_lifetime: seconds an operation can be sent again.
            limits: what a queue takes.
            store: where the results go, in memory by default.
            moved: whether a document was connected to another kernel than the
                one given.
        """
        self.__manager = manager
        # Finds the executing cell in the collaboration backend's documents.
        self.__resolver = resolver
        # Seconds to wait for an execute reply once the kernel is idle.
        self.__execute_reply_timeout = execute_reply_timeout
        self.__document_timeout = document_timeout
        self.__epoch_lifetime = epoch_lifetime
        self.__limits = limits
        self.__moved = moved
        self.store = store if store is not None else ResultStore(None)
        self.store.on_forget = self._forget
        self.__displays: dict[str, DisplayRegistry] = {}
        # Kernel id -> writes the input that was given into the running cell.
        self.__echo: dict[str, t.Callable[[str], None]] = {}
        # Document and cell -> its last execution, whatever the kernel, until its
        # result is forgotten; and the same the other way round.
        self.__latest: dict[tuple[str, str], str] = {}
        self.__cell_of: dict[str, tuple[str, str]] = {}
        self.__watcher: asyncio.Task | None = None
        # Cache kernel clients
        self.__kernel_clients: dict[str, t.Any] = {}
        # The queue of the current generation of each kernel, and that generation.
        self.__queues: dict[str, tuple[KernelQueue, tuple[t.Any, t.Any]]] = {}
        self.__workers: dict[str, asyncio.Task] = {}
        # Every request, oldest first, those of past generations included.
        self.__requests: dict[str, Request] = {}

    # -- kernels and their generations

    def _process(self, kernel_id: str) -> tuple[t.Any, t.Any] | None:
        """What a generation of a kernel is told by: its manager and process.

        None when there is no such kernel, or it is being stopped or restarted.
        """
        try:
            manager = self.__manager.get_kernel(kernel_id)
        except Exception:
            return None
        if getattr(manager, "shutting_down", False) is True:
            return None
        provisioner = getattr(manager, "provisioner", None)
        process = getattr(provisioner, "process", None)
        return manager, process if process is not None else getattr(provisioner, "pid", None)

    def _is_current(self, queue: KernelQueue) -> bool:
        """Whether the kernel is still the one of `queue`, as far as can be told at once."""
        known, process = self.__queues.get(queue.kernel_id, (None, None))
        if known is not queue or queue.closed is not None:
            return False
        now = self._process(queue.kernel_id)
        return now is not None and now[0] is process[0] and now[1] is process[1]

    def queue(self, kernel_id: str) -> KernelQueue:
        """The queue of a kernel, a new one if the kernel was restarted.

        Raises:
            QueueError: there is no such kernel, or it is not up at the moment.
        """
        entry = self.__queues.get(kernel_id)
        if entry is not None:
            if self._is_current(entry[0]):
                return entry[0]
            self._close(entry[0], RESTARTED)
        if kernel_id not in self.__manager:
            raise QueueError(404, "unknown_kernel", f"Unknown kernel with id: {kernel_id}")
        process = self._process(kernel_id)
        if process is None or (
            process[1] is None and getattr(self.__manager, "use_pending_kernels", False) is True
        ):
            raise QueueError(409, "kernel_not_ready", "The kernel is starting or stopping.")
        queue = KernelQueue(
            kernel_id,
            epoch_lifetime=self.__epoch_lifetime,
            limits=self.__limits,
            on_end=self._ended,
        )
        self.__queues[kernel_id] = (queue, process)
        self.__displays[kernel_id] = DisplayRegistry(self._other_cell, self.store.patch)
        if self.__watcher is None or self.__watcher.done():
            self.__watcher = asyncio.create_task(self._watch())
        return queue

    async def _watch(self) -> None:
        """End the queues of the kernels that are replaced or gone.

        A kernel that is gone answers nothing: what waits for it would wait
        forever.
        """
        loop = asyncio.get_running_loop()
        dead: dict[KernelQueue, float] = {}
        cleaned = loop.time()
        while True:
            await asyncio.sleep(WATCH_INTERVAL)
            for queue, _ in list(self.__queues.values()):
                try:
                    if not self._is_current(queue):
                        self._close(queue, RESTARTED)
                    elif await ensure_async(self.__manager.get_kernel(queue.kernel_id).is_alive()):
                        dead.pop(queue, None)
                    elif loop.time() - dead.setdefault(queue, loop.time()) > DEAD_KERNEL_TIMEOUT:
                        # Nothing restarted it.
                        self._close(queue, DIED)
                except Exception as error:
                    get_logger().warning(
                        "Kernel %s cannot be watched: %s", queue.kernel_id, type(error).__name__
                    )
            for queue in [queue for queue in dead if queue.closed is not None]:
                del dead[queue]
            if loop.time() - cleaned > CLEAN_INTERVAL:
                cleaned = loop.time()
                self.store.clean()

    def interrupted(self, kernel_id: str) -> None:
        """The kernel was interrupted: it is the request it runs that ends so."""
        entry = self.__queues.get(kernel_id)
        running = entry[0].running if entry is not None else None
        if running is not None and running.sent:
            running.interrupted = True

    def _close(self, queue: KernelQueue, detail: str) -> None:
        """End a generation: its requests, its worker and its client."""
        kernel_id = queue.kernel_id
        if self.__queues.get(kernel_id, (None,))[0] is not queue:
            # Closed already: the worker and the client are of the next one.
            return
        del self.__queues[kernel_id]
        self.__displays.pop(kernel_id, None)
        queue.close(detail)
        worker = self.__workers.pop(kernel_id, None)
        client = self.__kernel_clients.pop(kernel_id, None)
        if worker is None or worker.done() or worker is asyncio.current_task():
            self._stop_client(client)
        else:
            # The worker lets go of the sockets first.
            worker.add_done_callback(lambda _: self._stop_client(client))
            worker.cancel()

    async def _check_kernel(self, queue: KernelQueue) -> None:
        """Return once the kernel can be sent a request of `queue`.

        A process that died is waited for: it may be about to be replaced.

        Raises:
            _KernelReplacedError: it is not, or no longer, that kernel.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + DEAD_KERNEL_TIMEOUT
        while self._is_current(queue):
            manager = self.__manager.get_kernel(queue.kernel_id)
            # Checked again after the await, and not after anything else.
            if await ensure_async(manager.is_alive()) and self._is_current(queue):
                return
            if loop.time() > deadline:
                break
            await asyncio.sleep(0.1)
        raise _KernelReplacedError

    # -- clients

    def _get_local_client(self, kernel_id: str) -> t.Any:
        """Get or create a client managed by the local Jupyter server.

        ``KernelManager.client()`` hands the client a clone of the manager's
        session, session id included, and jupyter_client uses the session id
        as the ZMQ identity of the shell and stdin sockets. ipykernel sets
        ``ROUTER_HANDOVER`` on them, so any other ``km.client()`` connecting to
        the kernel takes that identity over: its replies stop reaching this
        client, the pending ``execute_reply`` with them, and the request it was
        waiting on never ends. A session id of its own keeps the identity
        distinct; the signing key is shared, so the kernel still accepts the
        messages.
        """
        if kernel_id not in self.__kernel_clients:
            km = self.__manager.get_kernel(kernel_id)
            client = km.client()
            session = getattr(client, "session", None)
            if session is not None and hasattr(session, "session"):
                session.session = str(uuid.uuid4())
            self.__kernel_clients[kernel_id] = client
        return self.__kernel_clients[kernel_id]

    async def _get_client(self, kernel_id: str) -> t.Any:
        """Get the cached kernel client for ``kernel_id``.

        Args:
            kernel_id: The kernel ID
        Returns:
            The client for the given kernel.
        """
        if kernel_id not in self.__kernel_clients:
            client = self._get_local_client(kernel_id)
            # A newly connected IOPub SUB socket can otherwise miss the
            # first execution messages while its subscription propagates.
            # The readiness handshake also drains startup messages before
            # the worker submits its first execution request.
            try:
                await client.wait_for_ready()
                await _connect_stdin(client)
            except BaseException:
                if self.__kernel_clients.get(kernel_id) is client:
                    self._drop_client(kernel_id)
                raise
        return self.__kernel_clients[kernel_id]

    def _drop_client(self, kernel_id: str) -> None:
        """Close and forget the cached client of ``kernel_id``, if any."""
        self._stop_client(self.__kernel_clients.pop(kernel_id, None))

    @staticmethod
    def _stop_client(client: t.Any) -> None:
        if client is not None:
            client.stop_channels()
            # Destroy the ZMQ context to release internal signaling FDs
            # (eventfd/pipe pair). stop_channels() only closes the sockets.
            # Without this, each dropped client leaks 2 FDs until GC
            # collects it.
            if getattr(client, "_created_context", False) and client.context:
                client.context.destroy(linger=0)

    # -- the worker

    def wake(self, queue: KernelQueue) -> None:
        """Make sure a worker runs the queued requests.

        A worker ends with the queue empty, and nothing can be queued between
        its last look and its end: both are in the same turn of the event loop.
        """
        for request in queue.queued:
            self.__requests.setdefault(request.request_id, request)
        worker = self.__workers.get(queue.kernel_id)
        if queue.queued and (worker is None or worker.done()):
            self.__workers[queue.kernel_id] = asyncio.create_task(self._run_worker(queue))

    async def _run_worker(self, queue: KernelQueue) -> None:
        """Send the requests of a queue to its kernel, one at a time, until it is empty."""
        try:
            while queue.queued:
                await self._check_kernel(queue)
                try:
                    # Before the claim: a request is removable until then.
                    client = await self._get_client(queue.kernel_id)
                except Exception as error:
                    get_logger().error(
                        "Failed to connect to kernel %s.", queue.kernel_id, exc_info=error
                    )
                    queue.fail_queued(str(error))
                    return
                request = queue.claim()
                if request is not None:
                    await self._run(queue, request, client)
        except _KernelReplacedError:
            self._close(queue, RESTARTED)
        except Exception as error:
            # Not expected. Nothing is left waiting for a worker that is gone.
            get_logger().error("The worker of kernel %s failed.", queue.kernel_id, exc_info=error)
            if queue.running is not None:
                state = LOST if queue.running.sent else CANCELLED
                queue.finish(queue.running, state, "The server failed.")
            queue.fail_queued("The server failed.")
            self._drop_client(queue.kernel_id)

    async def _run(self, queue: KernelQueue, request: Request, client: t.Any) -> None:
        """Run the claimed request to its end."""
        kernel_id = queue.kernel_id
        # The execution appends to the outputs of the request as they come.
        progress: dict[str, t.Any] = {"outputs": request.outputs}

        async def before_send() -> None:
            if (
                self.__moved is not None
                and request.document_id is not None
                and await self.__moved(request.document_id, kernel_id)
            ):
                raise _DocumentMovedError
            await self._check_kernel(queue)
            # The next thing done. If it fails, nobody knows how far it went.
            request.sent = True

        def on_sent() -> None:
            queue.deliver(request)
            if cell is not None:
                self.__cell_of.pop(self.__latest.get(cell, ""), None)
                self.__latest[cell] = request.request_id
                self.__cell_of[request.request_id] = cell
                self.store.ran(*cell, request.request_id, t.cast(float, request.started))

        cell = (
            (request.document_id, request.cell.cell_id)
            if request.document_id is not None and request.cell.cell_id is not None
            else None
        )

        def is_latest() -> bool:
            return cell is None or self.is_latest(request.request_id)

        def stdin_hook(msg: dict) -> None:
            _stdin_hook(kernel_id, request.request_id, queue.pending_input, msg)
            queue.input_requested(request)

        def echo(text: str) -> None:
            if "echo" in progress and not request.terminal:
                progress["echo"](text)

        self.__echo[kernel_id] = echo
        displays = ExecutionDisplays(self.__displays[kernel_id], request)

        async def execute() -> dict[str, t.Any]:
            try:
                return await _execute_snippet(
                    client,
                    self.__resolver,
                    request.cell.code,
                    self._metadata(request),
                    stdin_hook,
                    progress,
                    execute_reply_timeout=self.__execute_reply_timeout,
                    document_timeout=self.__document_timeout,
                    before_send=before_send,
                    on_sent=on_sent,
                    is_latest=is_latest,
                    displays=displays,
                )
            finally:
                self.__echo.pop(kernel_id, None)
                displays.finish()
                request.document_updated = progress.get("document_updated")
                request.execution_count = progress.get("execution_count")

        try:
            reply = await execute()
        except _KernelReplacedError:
            raise
        except _DocumentMovedError:
            queue.finish(request, CANCELLED, MOVED)
            queue.remove_document(t.cast(str, request.document_id), MOVED)
        except Exception as error:
            get_logger().error(
                "Failed to process execution request %s for kernel %s: %s.",
                request.request_id,
                kernel_id,
                type(error).__name__,
            )
            # Once sent, what it did is not known: neither is what the ones that
            # count on it would do. Those of other documents wait for the
            # kernel to answer a new client.
            queue.finish(
                request, LOST if request.sent else CANCELLED, str(error), stop=request.sent
            )
            self._drop_client(kernel_id)
        else:
            await self._finish(queue, request, reply)

    async def _finish(self, queue: KernelQueue, request: Request, reply: dict[str, t.Any]) -> None:
        """End a request the kernel is done with."""
        # Let who interrupted the kernel say so first.
        await asyncio.sleep(0)
        if request.terminal:
            return
        request.execution_count = reply["execution_count"]
        request.outputs_incomplete = reply["outputs_incomplete"]
        detail = reply["reply_lost"]
        if reply["outputs_incomplete"]:
            detail = "The kernel did not say that the outputs were over; some may be missing."
        if reply["status"] is None:
            # It ended without an error to be seen: the ones behind it did
            # nothing wrong, and run. After an interrupt they do not, though
            # the cell may have caught it: that is what the reply would say.
            queue.finish(request, LOST, detail, stop=request.interrupted)
        elif reply["status"] == "ok":
            queue.finish(request, SUCCEEDED, detail)
        else:
            queue.finish(request, INTERRUPTED if request.interrupted else FAILED, detail)
        if detail is not None:
            # A route to the kernel is broken: the next request takes another.
            get_logger().warning("Reconnecting to kernel %s: %s", queue.kernel_id, detail)
            self._drop_client(queue.kernel_id)

    def _room_id(self, document_id: str) -> str:
        if self.__resolver is not None and self.__resolver.backend == BACKEND_YJS:
            return YJS_ROOM_PREFIX + document_id
        return document_id

    async def _other_cell(self, document_id: str, cell_id: str) -> t.Any:
        """A cell the running one updates a display of."""
        metadata = {"document_id": self._room_id(document_id), "cell_id": cell_id}
        return await _get_cell_in_time(self.__resolver, metadata, self.__document_timeout)

    def _metadata(self, request: Request) -> dict[str, t.Any]:
        document_id = request.document_id
        if document_id is not None:
            document_id = self._room_id(document_id)
        return {
            "cell_id": request.cell.cell_id,
            "document_id": document_id,
            "document_path": request.document_path,
            "record_timing": request.cell.record_timing,
            "request_id": request.request_id,
            "kernel_id": request.kernel_id,
        }

    async def last_runs(
        self, document_id: str, cell_ids: set[str]
    ) -> tuple[dict[str, t.Any] | None, bool]:
        """The last run of each cell that the shared document has, and whether it could be read.

        None too when it is not open here, or not shared: that is no failure.
        """
        if self.__resolver is None or not cell_ids:
            return None, True
        try:
            runs = self.__resolver.last_runs(self._room_id(document_id), cell_ids)
            return await asyncio.wait_for(runs, LOOK_TIMEOUT), True
        except Exception as error:
            get_logger().debug("The document cannot be read: %s", type(error).__name__)
            return None, False

    def is_superseded(self, result: dict[str, t.Any]) -> bool:
        """Whether the cell of a result runs again or did, or that cannot be told."""
        request_id = result["request_id"]
        cell = (result["document_id"], result["cell_id"])
        running = (queue.running for queue, _ in self.__queues.values())
        return (
            result["started"] is None
            or self.__latest.get(cell, request_id) != request_id
            or any(
                (other.document_id, other.cell.cell_id) == cell and other.request_id != request_id
                for other in running
                if other is not None
            )
            or self.store.ran_again(result)
        )

    async def dispose(self) -> None:
        get_logger().debug("Disposing ExecutionStack…")
        if self.__watcher is not None:
            self.__watcher.cancel()
        workers = [worker for worker in self.__workers.values() if not worker.done()]
        for queue, _ in list(self.__queues.values()):
            self._close(queue, "The server is stopping.")
        if workers:
            # They were just cancelled: that is how they are expected to end.
            await asyncio.wait(workers, timeout=3)
        self.__workers.clear()
        for kernel_id in list(self.__kernel_clients):
            self._drop_client(kernel_id)
        await self.store.close()
        get_logger().debug("ExecutionStack has been disposed.")

    # -- results

    def _ended(self, request: Request) -> None:
        """Hand the result over to the store."""
        outputs, request.outputs = request.outputs, []
        result = {**request.result(), **_size(outputs)}
        self.store.keep(result, json.dumps(outputs))

    def _forget(self, request_id: str) -> None:
        self.__requests.pop(request_id, None)
        cell = self.__cell_of.pop(request_id, None)
        if cell is not None:
            del self.__latest[cell]

    def is_latest(self, request_id: str) -> bool:
        """Whether its cell was not run again since, for sure.

        False too when that is not known: of what ran before the server was
        started, and of a cell whose last result was forgotten.
        """
        return request_id in self.__cell_of

    def request(self, request_id: str) -> Request | None:
        """A request that is queued, running or ended; reading it changes nothing."""
        return self.__requests.get(request_id)

    def document_busy(self, document_id: str) -> bool:
        """Whether any queue can still deliver a result to this document."""
        return any(
            request.document_id == document_id and not request.terminal
            for request in self.__requests.values()
        )

    def is_active(self, request_id: str, document_id: str) -> bool:
        """Whether a request waits or runs, for all that is known in this notebook."""
        request = self.__requests.get(request_id)
        return (
            request is not None
            and not request.terminal
            # The older routes may not say which notebook it is.
            and request.document_id in (None, document_id)
        )

    def describe(self, request: Request) -> dict[str, t.Any]:
        """Everything but the outputs."""
        return {
            **request.result(),
            **(self.store.describe(request.request_id) or {"saved": False, "save_problem": None}),
        }

    async def outputs(self, request: Request) -> list[t.Any]:
        """The outputs of a request, so far or for good."""
        if request.terminal:
            return await self.store.outputs(request.request_id) or []
        return request.outputs

    def batch(self, document_id: str, batch_id: str) -> list[Request]:
        """The requests of a batch that are still known."""
        return [
            r
            for r in self.__requests.values()
            if r.batch_id == batch_id and r.document_id == document_id
        ]

    def remove(self, queue: KernelQueue, document_id: str | None, request_id: str) -> Request:
        """Take a request out of the queue; asked again, it answers the same.

        Raises:
            QueueError: it is unknown, or was claimed first. Nothing is interrupted.
        """
        request = self.__requests.get(request_id)
        if (
            request is not None
            and request.terminal
            and request.kernel_id == queue.kernel_id
            and request.document_id == document_id
        ):
            if request.state == CANCELLED:
                return request
            raise QueueError(409, "not_queued", "The request has already ended.")
        return queue.remove(document_id, request_id)

    # -- the older routes

    def put(
        self,
        kernel_id: str,
        snippet: str,
        metadata: dict | None = None,
        document_id: str | None = None,
    ) -> str:
        """Queue one execution request.

        Args:
            kernel_id: Kernel ID
            snippet: Snippet to be executed
            metadata: [optional] Snippet metadata
            document_id: [optional] The document the snippet belongs to

        Returns:
            Request identifier
        """
        metadata = metadata or {}
        queue = self.queue(kernel_id)
        request = queue.add(
            Cell(
                code=snippet,
                cell_id=metadata.get("cell_id"),
                record_timing=bool(metadata.get("record_timing", False)),
            ),
            document_id=document_id,
            document_path=metadata.get("document_path"),
        )
        self.wake(queue)
        return request.request_id

    async def send_input(
        self,
        kernel_id: str,
        value: str,
        document_id: str | None = None,
        request_id: str | None = None,
        input_id: str = "",
    ) -> None:
        """Send input ``value`` to the kernel ``kernel_id``, which asked for one.

        Raises:
            QueueError: it did not ask for this one, or it was answered
                already; or the value was not sent, and it still waits.
        """
        queue = self.queue(kernel_id)
        request = queue.input_expected(document_id, request_id, input_id)
        this_one = (request.document_id, request.request_id, request.input_id)
        try:
            client = self.__kernel_clients[kernel_id]
            # A message nobody read yet: the cell is over, or asks for another input.
            answered = [
                await ensure_async(channel.msg_ready())
                for channel in (client.stdin_channel, client.shell_channel)
            ]
            # Nothing is awaited from here on: of two answers, the second finds
            # that nothing is asked. So does one that comes after an interrupt.
            queue.input_expected(*this_one)
            if any(answered) or client is not self.__kernel_clients.get(kernel_id):
                raise QueueError(409, "no_pending_input", "The kernel waits for nothing any more.")
            asked = t.cast(InputDescription, queue.pending_input.content).input_request
            client.input(value)
        except QueueError:
            raise
        except Exception as error:
            # Its message, and where it was raised, may tell the value.
            get_logger().error("An input was not sent: %s", type(error).__name__)
            raise QueueError(
                500, "input_not_sent", "The kernel was not given the input: answer again."
            ) from None
        queue.input_given(request)
        # A page of the older route writes this itself.
        if request_id is not None and kernel_id in self.__echo:
            shown = HIDDEN_INPUT if asked.password else value
            self.__echo[kernel_id](f"{asked.prompt} {shown}\n")

    async def get(self, kernel_id: str, uid: str) -> dict[str, t.Any]:
        """Describe the request ``uid``: its result, its pending input or its progress.

        Args:
            kernel_id : Kernel identifier
            uid : Request identifier

        Raises:
            ValueError: If the request ``uid`` does not exists.
        """
        request = self.__requests.get(uid)
        if request is None or request.kernel_id != kernel_id:
            raise ValueError(f"Execution request {uid} for kernel {kernel_id} does not exists.")

        outputs = await self.outputs(request)
        if not request.terminal:
            return self._progress(request)
        context = {**self._context(request), "request_status": "complete"}
        if request.state not in (SUCCEEDED, FAILED, INTERRUPTED):
            return {"error": request.detail or request.state, **context}
        return {
            "status": "ok" if request.state == SUCCEEDED else "error",
            "execution_count": request.execution_count,
            "outputs": json.dumps(outputs),
            **context,
        }

    @staticmethod
    def _context(request: Request) -> dict[str, t.Any]:
        return {
            "request_id": request.request_id,
            "kernel_id": request.kernel_id,
            "request_url": f"/api/kernels/{request.kernel_id}/requests/{request.request_id}",
            "cell_id": request.cell.cell_id,
            "document_path": request.document_path,
            "pending": not request.terminal,
        }

    def _progress(self, request: Request) -> dict[str, t.Any]:
        context = self._context(request)
        entry = self.__queues.get(request.kernel_id)
        pending_input = entry[0].pending_input if entry is not None else None
        if pending_input is not None and pending_input.request_id == request.request_id:
            return {**asdict(pending_input.content), **context, "request_status": "input"}
        return {
            **context,
            "request_status": "queued" if request.state == QUEUED else "running",
            "outputs": json.dumps(request.outputs),
        }

    def pending(self, kernel_id: str) -> list[dict[str, t.Any]]:
        """Describe the active requests."""
        entry = self.__queues.get(kernel_id)
        return [self._progress(r) for r in entry[0].requests()] if entry is not None else []
