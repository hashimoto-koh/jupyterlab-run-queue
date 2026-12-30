# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The routes of the run queue, under ``/api/run-queue/v1``.

Every request is authorized anew, for the user who makes it: having queued a
cell, or knowing an id, gives no right. A document is only reached through a
kernel it runs on.
"""

from __future__ import annotations

import functools
import json
import math
import re
import typing as t
from dataclasses import asdict
from http import HTTPStatus

import tornado
from jupyter_core.utils import ensure_async
from jupyter_server.base.handlers import APIHandler
from jupyter_server.extension.handler import ExtensionHandlerMixin

from jupyterlab_run_queue.run_queue import (
    Cell,
    KernelQueue,
    QueueError,
    Seen,
    wall_time,
)

if t.TYPE_CHECKING:
    from jupyterlab_run_queue.documents import Documents
    from jupyterlab_run_queue.execution_stack import ExecutionStack

#: What seeing the queue and the results takes: they show code and outputs.
READ = (("read", "kernels"), ("execute", "kernels"), ("read", "contents"))
#: What changing the queue takes: an execution writes into the notebook.
CHANGE = (*READ, ("write", "contents"))

MAX_BATCH = 500

_OPERATION_ID = re.compile(r"[0-9a-f]{32}\.[A-Za-z0-9_-]{8,64}")


def answers_queue_errors(method: t.Callable[..., t.Any]) -> t.Callable[..., t.Any]:
    """Answer a `QueueError` with its status, and its reason for the client to act on."""

    @functools.wraps(method)
    async def wrapper(self: APIHandler, *args: t.Any, **kwargs: t.Any) -> None:
        try:
            await method(self, *args, **kwargs)
        except QueueError as error:
            body = {"reason": error.reason, "message": str(error), **error.details}
            if error.retry_after is not None:
                seconds = math.ceil(error.retry_after)
                self.set_header("Retry-After", str(seconds))
                body["retry_after"] = seconds
            self.set_status(error.status)
            self.finish(json.dumps(body))

    return wrapper


class QueueAPIHandler(ExtensionHandlerMixin, APIHandler):
    """What the routes have in common: authorization, documents and bodies."""

    def initialize(
        self,
        name: str,
        execution_stack: ExecutionStack,
        documents: Documents,
        *args: t.Any,
        **kwargs: t.Any,
    ) -> None:
        super().initialize(name, *args, **kwargs)
        self._stack = execution_stack
        self._documents = documents

    async def require(self, permissions: t.Iterable[tuple[str, str]]) -> None:
        for action, resource in permissions:
            allowed = self.authorizer.is_authorized(self, self.current_user, action, resource)
            if not await ensure_async(allowed):
                raise tornado.web.HTTPError(HTTPStatus.FORBIDDEN)

    async def queue_of(
        self, kernel_id: str, document_id: str, permissions: t.Iterable[tuple[str, str]]
    ) -> tuple[KernelQueue, str]:
        """The queue of a kernel, for a user with the rights and a document that runs on it.

        Nothing is awaited after the queue is had: what the caller does with it
        at once is done to the kernel that was checked.
        """
        await self.require(permissions)
        document_id = self._documents.normalize(document_id)
        if kernel_id not in self.kernel_manager or not await self._documents.runs_on(
            document_id, kernel_id
        ):
            # Which of the two it is, is not told.
            raise QueueError(404, "not_attached", "The document does not run on such a kernel.")
        return self._stack.queue(kernel_id), document_id

    def body(self, **fields: type) -> tuple[t.Any, ...]:
        """The fields of a JSON body, each of its type."""
        body = self.get_json_body()
        if not isinstance(body, dict):
            raise invalid("The body must be a JSON object.")
        for name, kind in fields.items():
            if not isinstance(body.get(name), kind) or not body[name]:
                raise invalid(f"{name!r} is missing or not valid.")
        return tuple(body[name] for name in fields)

    def answer(self, content: t.Any, status: int = HTTPStatus.OK) -> None:
        self.set_status(status)
        self.set_header("Cache-Control", "no-store")
        self.set_header("Content-Type", "application/json; charset=UTF-8")
        # Not escaped: an excerpt that is not in English would take twice the room.
        self.finish(json.dumps(content, ensure_ascii=False))


def invalid(message: str) -> QueueError:
    return QueueError(400, "invalid", message)


def operation_id(value: str) -> str:
    if not _OPERATION_ID.fullmatch(value):
        raise invalid("An operation id is an epoch of the queue, a dot, and a unique value.")
    return value


def which_outputs(handler: APIHandler) -> t.Callable[[list[t.Any]], list[t.Any]]:
    """The outputs a client wants of a result: ``?outputs=all|errors|none``."""
    wanted = handler.get_query_argument("outputs", "all")
    if wanted == "all":
        return lambda outputs: outputs
    if wanted == "errors":
        return lambda outputs: [o for o in outputs if o.get("output_type") == "error"]
    if wanted == "none":
        return lambda outputs: []
    raise invalid("'outputs' is one of all, errors and none.")


def seen_of(item: t.Any) -> Seen:
    """A cell as the client saw it in the queue."""
    if not isinstance(item, dict) or not isinstance(item.get("cell_id"), str):
        raise invalid("A cell needs its id.")
    requests = item.get("requests")
    if not isinstance(requests, list) or not requests:
        raise invalid("A cell needs the requests that wait for it.")
    versions = {}
    for request in requests:
        if (
            not isinstance(request, dict)
            or not isinstance(request.get("request_id"), str)
            or type(request.get("version")) is not int
        ):
            raise invalid("A request needs its id and its version.")
        versions[request["request_id"]] = request["version"]
    return Seen(item["cell_id"], versions)


def seen_once(cells: list[Seen]) -> None:
    if len({seen.cell_id for seen in cells}) != len(cells):
        raise invalid("A cell is named once.")


def code_of(item: dict[str, t.Any]) -> str:
    code = item.get("code")
    if not isinstance(code, str) or not code.strip():
        raise invalid("A cell needs code to run.")
    return code


def tags_of(item: dict[str, t.Any]) -> tuple[str, ...] | None:
    tags = item.get("tags")
    if tags is None:
        return None
    if not isinstance(tags, list) or not all(isinstance(tag, str) for tag in tags):
        raise invalid("The tags of a cell are a list of strings.")
    return tuple(tags)


def cells_of(items: list[t.Any]) -> list[Cell]:
    """The cells of a batch. One that is not valid refuses them all."""
    if len(items) > MAX_BATCH:
        raise invalid(f"A batch holds at most {MAX_BATCH} cells.")
    cells = []
    for item in items:
        if not isinstance(item, dict):
            raise invalid("A cell must be a JSON object.")
        cell_id, record_timing = item.get("cell_id"), item.get("record_timing", False)
        if not isinstance(cell_id, str) or not cell_id:
            raise invalid("A cell needs its id.")
        if not isinstance(record_timing, bool):
            raise invalid("'record_timing' is a boolean.")
        cells.append(Cell(code_of(item), cell_id, tags_of(item) or (), record_timing))
    return cells


class QueueHandler(QueueAPIHandler):
    """``/kernels/<kernel_id>/queue?document_id=[&changes=1]``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def get(self, kernel_id: str) -> None:
        """The requests of a document that run or wait, and what a client needs to add some."""
        queue, document_id = await self.queue_of(
            kernel_id, self.get_query_argument("document_id"), READ
        )
        view = queue.view(document_id, bool(self.get_query_argument("changes", "")))
        self.answer({**view, "idle_shutdown": self.idle_shutdown(kernel_id)})

    def idle_shutdown(self, kernel_id: str) -> dict[str, t.Any] | None:
        """When the server stops the kernel by itself, None if it does not.

        A page says it: the variables go with the kernel.
        """
        manager = self.kernel_manager
        if getattr(manager, "cull_idle_timeout", 0) <= 0:
            # It does not look at the kernels at all.
            return None
        spec = manager.get_kernel(kernel_id).kernel_spec
        metadata = spec.metadata if spec is not None else {}
        return {
            "seconds": metadata.get("cull_idle_timeout", manager.cull_idle_timeout),
            "busy": manager.cull_busy,
            "connected": manager.cull_connected,
        }


class BatchesHandler(QueueAPIHandler):
    """``/kernels/<kernel_id>/batches``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def post(self, kernel_id: str) -> None:
        """Queue the cells of one gesture of the user, all of them or none.

        Sent again with the same ``batch_id``, it queues nothing more and
        answers the same.
        """
        document_id, generation, batch_id, items = self.body(
            document_id=str, generation=str, batch_id=str, cells=list
        )
        batch_id, cells = operation_id(batch_id), cells_of(items)
        queue, document_id = await self.queue_of(kernel_id, document_id, CHANGE)
        self._documents.require_lasting(document_id)
        answer = queue.submit(document_id, batch_id, generation, cells)
        self._stack.wake(queue)
        self.answer(answer, HTTPStatus.ACCEPTED)


class OperationHandler(QueueAPIHandler):
    """``/kernels/<kernel_id>/(batches|operations)/<operation_id>?document_id=``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def get(self, kernel_id: str, operation_id: str) -> None:
        """How the operation was answered, for a client that did not get the answer."""
        queue, document_id = await self.queue_of(
            kernel_id, self.get_query_argument("document_id"), READ
        )
        answer = queue.operation(document_id, operation_id)
        if answer is None:
            raise QueueError(404, "unknown_operation", "No such operation is known.")
        self.answer(answer)


class QueuedHandler(QueueAPIHandler):
    """``/kernels/<kernel_id>/queued/<request_id>?document_id=&generation=``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def delete(self, kernel_id: str, request_id: str) -> None:
        """Take one request out of the queue. One that was claimed is refused: 409."""
        generation = self.get_query_argument("generation")
        queue, document_id = await self.queue_of(
            kernel_id, self.get_query_argument("document_id"), CHANGE
        )
        queue.check_generation(generation)
        self.answer(self._stack.remove(queue, document_id, request_id).summary())


class EditQueuedHandler(QueueAPIHandler):
    """``/kernels/<kernel_id>/queued``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def patch(self, kernel_id: str) -> None:
        """Change the code of cells that wait, all of them or none.

        The client names every waiting request of a cell, with its version. If
        the queue is not as it says, nothing changes: 409.
        """
        document_id, generation, operation, items = self.body(
            document_id=str, generation=str, operation_id=str, cells=list
        )
        operation = operation_id(operation)
        edits = [(seen_of(item), code_of(item), tags_of(item)) for item in items]
        seen_once([seen for seen, _, _ in edits])
        queue, document_id = await self.queue_of(kernel_id, document_id, CHANGE)
        self.answer(queue.edit(document_id, operation, generation, edits))


class RemoveQueuedHandler(QueueAPIHandler):
    """``/kernels/<kernel_id>/queued/remove``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def post(self, kernel_id: str) -> None:
        """Take every waiting request of the cells out, as `EditQueuedHandler` changes them."""
        document_id, generation, operation, items = self.body(
            document_id=str, generation=str, operation_id=str, cells=list
        )
        operation, cells = operation_id(operation), [seen_of(item) for item in items]
        seen_once(cells)
        queue, document_id = await self.queue_of(kernel_id, document_id, CHANGE)
        self.answer(queue.remove_cells(document_id, operation, generation, cells))


class RequestInputHandler(QueueAPIHandler):
    """``/kernels/<kernel_id>/requests/<request_id>/input``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def post(self, kernel_id: str, request_id: str) -> None:
        """Answer the input a request waits for. The second answer is refused: 409.

        The value is neither kept nor written anywhere.
        """
        document_id, generation, input_id = self.body(document_id=str, generation=str, input_id=str)
        value = self.get_json_body().get("value")
        if not isinstance(value, str):
            # An empty string is an answer.
            raise invalid("'value' is missing or not valid.")
        queue, document_id = await self.queue_of(kernel_id, document_id, CHANGE)
        queue.check_generation(generation)
        await self._stack.send_input(kernel_id, value, document_id, request_id, input_id)
        self.answer({"request_id": request_id, "input_id": input_id})


class StopAfterCurrentHandler(QueueAPIHandler):
    """``/kernels/<kernel_id>/stop-after-current``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def post(self, kernel_id: str) -> None:
        """Take every queued request of the document out. Nothing is interrupted."""
        document_id, generation, operation = self.body(
            document_id=str, generation=str, operation_id=str
        )
        operation = operation_id(operation)
        queue, document_id = await self.queue_of(kernel_id, document_id, CHANGE)
        self.answer(queue.stop_after_current(document_id, operation, generation))


class KernelResultHandler(QueueAPIHandler):
    """``/kernels/<kernel_id>/results/<request_id>?document_id=``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def get(self, kernel_id: str, request_id: str) -> None:
        """A request of the current generation, with its outputs so far."""
        select = which_outputs(self)
        queue, document_id = await self.queue_of(
            kernel_id, self.get_query_argument("document_id"), READ
        )
        request = self._stack.request(request_id)
        if (
            request is None
            or request.generation != queue.generation
            or request.document_id != document_id
        ):
            raise QueueError(404, "unknown_request", "There is no such request.")
        waiting = queue.pending_input
        asked = waiting.content if waiting.request_id == request_id else None
        # Described before anything is awaited: never older than its outputs.
        answer = self._stack.describe(request)
        if asked is not None:
            answer["input"] = asdict(asked.input_request)
        outputs = select(await self._stack.outputs(request))
        self.answer({**answer, "outputs": outputs})


class DocumentHandler(QueueAPIHandler):
    """``/documents?path=``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def get(self) -> None:
        """The id of a notebook, for a page that did not open it in a shared room."""
        await self.require(READ)
        path = self.get_query_argument("path").strip("/")
        exists = await ensure_async(self.contents_manager.file_exists(path))
        document_id = self._documents.id_of(path) if exists else None
        if document_id is None:
            raise QueueError(404, "unknown_document", "There is no such document.")
        self.answer({"document_id": document_id})


class DocumentResultsHandler(QueueAPIHandler):
    """``/documents/<document_id>/results[/<request_id>]``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def get(self, document_id: str, request_id: str | None = None) -> None:
        """The results kept for a document, whatever kernel they came from.

        The list takes ``?request_id=`` (as many as wanted) or ``?batch_id=``
        for these only, or ``?latest=1`` for the last execution of each cell.
        """
        select = which_outputs(self)
        await self.require(READ)
        document_id = self._documents.normalize(document_id)
        if self._documents.path_of(document_id) is None:
            raise QueueError(404, "unknown_document", "There is no such document.")
        store = self._stack.store
        # Nobody knows which notebook the others are of.
        known = self._documents.is_lasting(document_id)
        if request_id is None:
            ids = self.get_query_arguments("request_id") or None
            batch_id = self.get_query_argument("batch_id", None)
            results, expired = [], []
            if known:
                expired = store.expired(document_id, ids)
                if self.get_query_argument("latest", ""):
                    results = store.latest(document_id, ids)
                else:
                    results = store.of_document(document_id, ids)
            if batch_id is not None:
                results = [r for r in results if r["batch_id"] == batch_id]
            cells = {result["cell_id"] for result in (*results, *expired)}
            runs, is_read = await self._stack.last_runs(document_id, cells)

            def shown(items: list[dict[str, t.Any]]) -> list[dict[str, t.Any]]:
                """With whether the shared document has each; None if that is not known."""
                return [
                    {**i, "in_document": runs and runs[i["cell_id"]] == i["request_id"]}
                    for i in items
                ]

            self.answer(
                {
                    "document_id": document_id,
                    "results": shown(results),
                    "expired": shown(expired),
                    # Whether it is worth asking again.
                    "document_unread": not is_read,
                    # With it a client sees which ones ended since it is there.
                    "now": wall_time(),
                }
            )
            return
        result = store.describe(request_id) if known else None
        if result is None or result["document_id"] != document_id:
            for tombstone in store.expired(document_id, [request_id]) if known else ():
                message = "The result was not kept."
                raise QueueError(410, "result_expired", message, cause=tombstone["reason"])
            raise QueueError(404, "unknown_request", "There is no such result.")
        outputs = await store.outputs(request_id)
        if outputs is None:
            raise QueueError(410, "result_expired", "The result was removed.", cause="missing")
        # Nothing is awaited from here on: this is how it is now.
        superseded = self._stack.is_superseded(result)
        self.answer({**result, "outputs": select(outputs), "superseded": superseded})


def queue_routes(options: dict[str, t.Any], kernel_id: str) -> list[tuple]:
    """The routes, for the regular expression of a kernel id."""
    kernels = rf"/api/run-queue/v1/kernels/{kernel_id}"
    documents = r"/api/run-queue/v1/documents/(?P<document_id>[^/]+)/results"
    request_id = r"(?P<request_id>[\w-]+)"
    return [
        (rf"{kernels}/queue", QueueHandler, options),
        (rf"{kernels}/batches", BatchesHandler, options),
        (rf"{kernels}/(?:batches|operations)/(?P<operation_id>[\w.-]+)", OperationHandler, options),
        (rf"{kernels}/queued", EditQueuedHandler, options),
        (rf"{kernels}/queued/remove", RemoveQueuedHandler, options),
        (rf"{kernels}/queued/{request_id}", QueuedHandler, options),
        (rf"{kernels}/requests/{request_id}/input", RequestInputHandler, options),
        (rf"{kernels}/stop-after-current", StopAfterCurrentHandler, options),
        (rf"{kernels}/results/{request_id}", KernelResultHandler, options),
        (r"/api/run-queue/v1/documents", DocumentHandler, options),
        (documents, DocumentResultsHandler, options),
        (rf"{documents}/{request_id}", DocumentResultsHandler, options),
    ]
