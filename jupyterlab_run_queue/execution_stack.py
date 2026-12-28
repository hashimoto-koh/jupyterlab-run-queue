# Copyright (c) 2024-2025 Datalayer, Inc.
#
# Distributed under the terms of the Modified BSD License.

from __future__ import annotations

import asyncio
import inspect
import typing as t
import uuid
from collections import Counter
from dataclasses import asdict

import jupyter_server
import jupyter_server.services
import jupyter_server.services.kernels
import jupyter_server.services.kernels.kernelmanager
from jupyter_core.utils import ensure_async

from jupyterlab_run_queue.actions import (
    ExecuteReplyTimeoutError,
    _execute_snippet,
    _stdin_hook,
)
from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.resolver import BACKEND_YJS, YJS_ROOM_PREFIX
from jupyterlab_run_queue.run_queue import (
    CANCELLED,
    FAILED,
    LOST,
    QUEUED,
    SUCCEEDED,
    Cell,
    KernelQueue,
    QueueError,
    Request,
)

if t.TYPE_CHECKING:
    from jupyterlab_run_queue.resolver import DocumentResolver

#: Seconds between two looks at whether a kernel was restarted under a request.
WATCH_INTERVAL = 0.5

#: Seconds a kernel whose process died is waited for: it may be restarted.
DEAD_KERNEL_TIMEOUT = 30

RESTARTED = "The kernel was restarted or shut down."


class _KernelReplacedError(Exception):
    """The kernel is not the one the request was accepted for."""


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
        max_result_bytes: int = 1_000_000_000,
    ):
        self.__manager = manager
        # Finds the executing cell in the collaboration backend's documents.
        self.__resolver = resolver
        # Seconds to wait for an execute reply once the kernel is idle.
        self.__execute_reply_timeout = execute_reply_timeout
        self.__document_timeout = document_timeout
        self.__epoch_lifetime = epoch_lifetime
        self.__max_result_bytes = max_result_bytes
        # Cache kernel clients
        self.__kernel_clients: dict[str, t.Any] = {}
        # The queue of the current generation of each kernel, and that generation.
        self.__queues: dict[str, tuple[KernelQueue, tuple[t.Any, t.Any]]] = {}
        self.__workers: dict[str, asyncio.Task] = {}
        # Every request, oldest first, those of past generations included.
        self.__requests: dict[str, Request] = {}
        self.__result_bytes: Counter[str] = Counter()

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
        queue = KernelQueue(kernel_id, epoch_lifetime=self.__epoch_lifetime, on_end=self._ended)
        self.__queues[kernel_id] = (queue, process)
        return queue

    def _close(self, queue: KernelQueue, detail: str) -> None:
        """End a generation: its requests, its worker and its client."""
        kernel_id = queue.kernel_id
        if self.__queues.get(kernel_id, (None,))[0] is not queue:
            # Closed already: the worker and the client are of the next one.
            return
        del self.__queues[kernel_id]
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

    async def _while_current(self, queue: KernelQueue, work: t.Awaitable[t.Any]) -> t.Any:
        """Await `work`, and give it up if the kernel is replaced meanwhile.

        A kernel that is gone answers nothing: without this, what waits for it
        waits forever.
        """
        task = asyncio.ensure_future(work)
        try:
            while True:
                done, _ = await asyncio.wait({task}, timeout=WATCH_INTERVAL)
                if done:
                    return task.result()
                if not self._is_current(queue):
                    raise _KernelReplacedError
        finally:
            if not task.done():
                task.cancel()
                await asyncio.wait({task}, timeout=3)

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
                    client = await self._while_current(queue, self._get_client(queue.kernel_id))
                except _KernelReplacedError:
                    raise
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

    async def _run(self, queue: KernelQueue, request: Request, client: t.Any) -> None:
        """Run the claimed request to its end."""
        kernel_id = queue.kernel_id
        # The execution appends to the outputs of the request as they come.
        progress: dict[str, t.Any] = {"outputs": request.outputs}

        async def before_send() -> None:
            await self._check_kernel(queue)
            request.sent = True

        def stdin_hook(msg: dict) -> None:
            _stdin_hook(kernel_id, request.request_id, queue.pending_input, msg)
            queue.input_requested(request)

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
                )
            finally:
                request.document_updated = progress.get("document_updated")

        try:
            reply = await self._while_current(queue, execute())
        except _KernelReplacedError:
            raise
        except ExecuteReplyTimeoutError as error:
            # Only this request is lost. The ones behind it did nothing wrong;
            # they run on a client whose route to the kernel is its own.
            get_logger().warning("Reconnecting to kernel %s after a lost execute reply.", kernel_id)
            queue.finish(request, LOST, str(error))
            self._drop_client(kernel_id)
        except Exception as error:
            get_logger().error(
                "Failed to process execution request %s for kernel %s: %s.",
                request.request_id,
                kernel_id,
                type(error).__name__,
            )
            queue.finish(request, LOST if request.sent else CANCELLED, str(error))
            self._drop_client(kernel_id)
        else:
            request.execution_count = reply["execution_count"]
            queue.finish(request, SUCCEEDED if reply["status"] == "ok" else FAILED)

    def _metadata(self, request: Request) -> dict[str, t.Any]:
        document_id = request.document_id
        if (
            document_id is not None
            and self.__resolver is not None
            and self.__resolver.backend == BACKEND_YJS
        ):
            document_id = YJS_ROOM_PREFIX + document_id
        return {
            "cell_id": request.cell.cell_id,
            "document_id": document_id,
            "document_path": request.document_path,
            "record_timing": request.cell.record_timing,
            "request_id": request.request_id,
            "kernel_id": request.kernel_id,
        }

    async def dispose(self) -> None:
        get_logger().debug("Disposing ExecutionStack…")
        workers = [worker for worker in self.__workers.values() if not worker.done()]
        for queue, _ in list(self.__queues.values()):
            self._close(queue, "The server is stopping.")
        if workers:
            # They were just cancelled: that is how they are expected to end.
            await asyncio.wait(workers, timeout=3)
        self.__workers.clear()
        for kernel_id in list(self.__kernel_clients):
            self._drop_client(kernel_id)
        get_logger().debug("ExecutionStack has been disposed.")

    # -- results

    def _ended(self, request: Request) -> None:
        """Count a result in, and forget the oldest ones of its kernel if they are too many."""
        kernel_id = request.kernel_id
        self.__result_bytes[kernel_id] += len(request.outputs)
        if self.__result_bytes[kernel_id] <= self.__max_result_bytes:
            return
        for old in [r for r in self.__requests.values() if r.kernel_id == kernel_id]:
            if self.__result_bytes[kernel_id] <= self.__max_result_bytes:
                break
            if old.terminal and old is not request:
                del self.__requests[old.request_id]
                self.__result_bytes[kernel_id] -= len(old.outputs)

    def request(self, request_id: str) -> Request | None:
        """A request that is queued, running or ended; reading it changes nothing."""
        return self.__requests.get(request_id)

    def batch(self, document_id: str, batch_id: str) -> list[Request]:
        """The requests of a batch that are still known."""
        return [
            r
            for r in self.__requests.values()
            if r.batch_id == batch_id and r.document_id == document_id
        ]

    def results(self, document_id: str) -> list[Request]:
        """The ended requests of a document, whatever became of their kernels."""
        return [r for r in self.__requests.values() if r.terminal and r.document_id == document_id]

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

    async def send_input(self, kernel_id: str, value: str) -> None:
        """Send input ``value`` to the kernel ``kernel_id``, which asked for one.

        Raises:
            QueueError: it did not, or it was answered already.
        """
        client = self.__kernel_clients.get(kernel_id)
        # Taken before anything is awaited: a second answer finds nothing.
        self.queue(kernel_id).take_input()

        # only send stdin reply if there *was not* another request
        # or execution finished while we were reading.
        stdin_ready = client.stdin_channel.msg_ready()
        shell_ready = client.shell_channel.msg_ready()
        if inspect.isawaitable(stdin_ready):
            stdin_ready = await stdin_ready
        if inspect.isawaitable(shell_ready):
            shell_ready = await shell_ready
        if not (stdin_ready or shell_ready):
            client.input(value)

    def get(self, kernel_id: str, uid: str) -> dict[str, t.Any]:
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

        context = {
            "request_id": uid,
            "kernel_id": kernel_id,
            "request_url": f"/api/kernels/{kernel_id}/requests/{uid}",
            "cell_id": request.cell.cell_id,
            "document_path": request.document_path,
            "pending": not request.terminal,
        }
        if not request.terminal:
            entry = self.__queues.get(kernel_id)
            pending_input = entry[0].pending_input if entry is not None else None
            if pending_input is not None and pending_input.request_id == uid:
                return {**asdict(pending_input.content), **context, "request_status": "input"}
            return {
                **context,
                "request_status": "queued" if request.state == QUEUED else "running",
                "outputs": request.outputs_json(),
            }
        context["request_status"] = "complete"
        if request.state not in (SUCCEEDED, FAILED):
            return {"error": request.detail or request.state, **context}
        return {
            "status": "ok" if request.state == SUCCEEDED else "error",
            "execution_count": request.execution_count,
            "outputs": request.outputs_json(),
            **context,
        }

    def pending(self, kernel_id: str) -> list[dict[str, t.Any]]:
        """Describe the active requests."""
        return [
            {**self.get(kernel_id, r.request_id), "pending": True}
            for r in self.__requests.values()
            if r.kernel_id == kernel_id and not r.terminal
        ]
