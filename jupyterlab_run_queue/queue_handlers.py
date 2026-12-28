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
import re
import typing as t
from http import HTTPStatus

import tornado
from jupyter_core.utils import ensure_async
from jupyter_server.base.handlers import APIHandler
from jupyter_server.extension.handler import ExtensionHandlerMixin

from jupyterlab_run_queue.run_queue import Cell, KernelQueue, QueueError, Request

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
            self.set_status(error.status)
            self.finish(json.dumps({"reason": error.reason, "message": str(error)}))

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


def cells_of(items: list[t.Any]) -> list[Cell]:
    """The cells of a batch. One that is not valid refuses them all."""
    if len(items) > MAX_BATCH:
        raise invalid(f"A batch holds at most {MAX_BATCH} cells.")
    cells = []
    for item in items:
        if not isinstance(item, dict):
            raise invalid("A cell must be a JSON object.")
        code, cell_id = item.get("code"), item.get("cell_id")
        tags, record_timing = item.get("tags", []), item.get("record_timing", False)
        if not isinstance(cell_id, str) or not cell_id:
            raise invalid("A cell needs its id.")
        if not isinstance(code, str) or not code.strip():
            raise invalid("A cell needs code to run.")
        if not isinstance(tags, list) or not all(isinstance(tag, str) for tag in tags):
            raise invalid("The tags of a cell are a list of strings.")
        if not isinstance(record_timing, bool):
            raise invalid("'record_timing' is a boolean.")
        cells.append(Cell(code, cell_id, tuple(tags), record_timing))
    return cells


def detailed(request: Request) -> dict[str, t.Any]:
    return {**request.result(), "outputs": json.loads(request.outputs_json())}


class QueueHandler(QueueAPIHandler):
    """``/kernels/<kernel_id>/queue?document_id=``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def get(self, kernel_id: str) -> None:
        """The requests of a document that run or wait, and what a client needs to add some."""
        queue, document_id = await self.queue_of(
            kernel_id, self.get_query_argument("document_id"), READ
        )
        self.answer(queue.view(document_id))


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
        self.answer(detailed(request))


class DocumentResultsHandler(QueueAPIHandler):
    """``/documents/<document_id>/results[/<request_id>]``"""

    @tornado.web.authenticated
    @answers_queue_errors
    async def get(self, document_id: str, request_id: str | None = None) -> None:
        """The results kept for a document, whatever kernel they came from."""
        await self.require(READ)
        document_id = self._documents.normalize(document_id)
        if self._documents.path_of(document_id) is None:
            raise QueueError(404, "unknown_document", "There is no such document.")
        results = self._stack.results(document_id)
        if request_id is None:
            self.answer({"document_id": document_id, "results": [r.result() for r in results]})
            return
        request = next((r for r in results if r.request_id == request_id), None)
        if request is None:
            raise QueueError(404, "unknown_request", "There is no such result.")
        self.answer(detailed(request))


def queue_routes(options: dict[str, t.Any], kernel_id: str) -> list[tuple]:
    """The routes, for the regular expression of a kernel id."""
    kernels = rf"/api/run-queue/v1/kernels/{kernel_id}"
    documents = r"/api/run-queue/v1/documents/(?P<document_id>[^/]+)/results"
    request_id = r"(?P<request_id>[\w-]+)"
    return [
        (rf"{kernels}/queue", QueueHandler, options),
        (rf"{kernels}/batches", BatchesHandler, options),
        (rf"{kernels}/(?:batches|operations)/(?P<operation_id>[\w.-]+)", OperationHandler, options),
        (rf"{kernels}/queued/{request_id}", QueuedHandler, options),
        (rf"{kernels}/stop-after-current", StopAfterCurrentHandler, options),
        (rf"{kernels}/results/{request_id}", KernelResultHandler, options),
        (documents, DocumentResultsHandler, options),
        (rf"{documents}/{request_id}", DocumentResultsHandler, options),
    ]
