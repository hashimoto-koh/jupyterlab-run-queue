# Copyright (c) 2024-2025 Datalayer, Inc.
#
# Distributed under the terms of the Modified BSD License.

from __future__ import annotations

import json
import os
import re
import typing as t
from http import HTTPStatus
from pathlib import Path

import tornado
from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from jupyter_server.extension.handler import ExtensionHandlerMixin

from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.queue_handlers import (
    READ,
    QueueAPIHandler,
    answers_queue_errors,
    invalid,
)
from jupyterlab_run_queue.run_queue import QueueError


class ExecuteHandler(QueueAPIHandler):
    """Handle request for snippet execution."""

    @tornado.web.authenticated
    async def get(self, kernel_id: str) -> None:
        """Return active executions for the kernel without consuming them."""
        await self.require(READ)
        self.finish(
            json.dumps(
                {
                    "kernel_id": kernel_id,
                    "requests": self._stack.pending(kernel_id),
                }
            )
        )

    @tornado.web.authenticated
    @answers_queue_errors
    async def post(self, kernel_id: str) -> None:
        """
        Execute a code snippet within the kernel

        Args:
            kernel_id: Kernel ID

        Json Body Required:
            code (str): code to execute
            metadata (dict): [optional]
                document_id (str): Realtime collaboration document unique identifier
                cell_id (str): to-execute cell identifier
        """
        await self.require((("execute", "kernels"),))
        body = self.get_json_body()
        if not isinstance(body, dict) or not isinstance(body.get("code"), str):
            raise invalid("'code' is missing or not valid.")
        if body.get("server") is not None:
            raise invalid("Only the kernels of this server can run code.")
        snippet = body["code"]
        metadata = body.get("metadata") or {}
        if not isinstance(metadata, dict):
            raise invalid("'metadata' must be a JSON object.")

        if kernel_id not in self.kernel_manager:
            msg = f"Unknown kernel with id: {kernel_id}"
            get_logger().error(msg)
            raise tornado.web.HTTPError(status_code=HTTPStatus.NOT_FOUND, reason=msg)
        document_id = await self._document(kernel_id, metadata)
        uid = self._stack.put(kernel_id, snippet, metadata, document_id)
        location = f"/api/kernels/{kernel_id}/requests/{uid}"
        self.set_status(HTTPStatus.ACCEPTED)
        self.set_header("Location", location)
        # Location is not CORS-safelisted: without this a page served from
        # another origin cannot read where to poll. The body repeats it in
        # `request_url` for clients that predate either side.
        self.set_header("Access-Control-Expose-Headers", "Location")
        self.finish(
            json.dumps(
                {
                    "request_id": uid,
                    "kernel_id": kernel_id,
                    "cell_id": metadata.get("cell_id"),
                    "document_path": metadata.get("document_path"),
                    "pending": True,
                    "request_status": "queued",
                    "request_url": location,
                    "outputs": "[]",
                }
            )
        )

    async def _document(self, kernel_id: str, metadata: dict[str, t.Any]) -> str | None:
        """The document the outputs go to, once the user may write there.

        A client names it by an id, which may be from before a server restart,
        and by a path. A kernel with sessions only runs the notebooks of those.
        """
        named, path = metadata.get("document_id"), metadata.get("document_path")
        if not isinstance(named, str):
            named = None
        if not isinstance(path, str):
            path = None
        if not named and not path:
            return None
        await self.require((("write", "contents"),))
        document_id = self._documents.normalize(named) if named else None
        if path and (document_id is None or self._documents.path_of(document_id) is None):
            document_id = self._documents.id_of(path) or document_id
        if document_id is not None:
            self._documents.require_lasting(document_id)
            if await self._documents.has_sessions(kernel_id) and not await self._documents.runs_on(
                document_id, kernel_id
            ):
                raise QueueError(404, "not_attached", "The document does not run on this kernel.")
        return document_id


class InputHandler(QueueAPIHandler):
    """Handle request for input reply."""

    @tornado.web.authenticated
    @answers_queue_errors
    async def post(self, kernel_id: str) -> None:
        """
        Send an input value to kernel ``kernel_id``.

        Args:
            kernel_id: Kernel identifier

        Json Body Required:
            input (str): Input value
        """
        await self.require((("execute", "kernels"),))
        if kernel_id not in self.kernel_manager:
            msg = f"Unknown kernel with id: {kernel_id}"
            get_logger().error(msg)
            raise tornado.web.HTTPError(status_code=HTTPStatus.NOT_FOUND, reason=msg)

        body = self.get_json_body()
        # An empty string is an answer.
        value = body.get("input") if isinstance(body, dict) else None
        if not isinstance(value, str):
            raise invalid("'input' is missing or not valid.")
        running = self._stack.queue(kernel_id).running
        if running is not None and running.document_id is not None:
            await self.require((("write", "contents"),))
        await self._stack.send_input(kernel_id, value)

        self.set_status(HTTPStatus.CREATED)


class RequestHandler(QueueAPIHandler):
    """Handler for /api/kernels/<kernel_id>/requests/<request_id>"""

    @tornado.web.authenticated
    async def get(self, kernel_id: str, request_id: str) -> None:
        """`GET /api/kernels/<kernel_id>/requests/<request_id>` Returns the request ``uid`` status.

        Status are:

        * 200: Request result is returned
        * 202: Request is pending
        * 300: Request has a pending input
        * 500: Request ends with errors

        The result can be read again.

        Args:
            kernel_id: Kernel identifier
            request_id: Request identifier

        Raises:
            404 if request ``request_id`` for ``kernel_id`` does not exist
        """
        await self.require(READ)
        try:
            r = await self._stack.get(kernel_id, request_id)
        except ValueError as err:
            raise tornado.web.HTTPError(404, reason=str(err)) from err
        if "error" in r:
            self.set_status(500)
        elif "input_request" in r:
            self.set_status(300)
            self.set_header("Location", f"/api/kernels/{kernel_id}/input")
            self.set_header("Access-Control-Expose-Headers", "Location")
        elif r["pending"]:
            self.set_status(202)
        else:
            self.set_status(200)
        self.finish(json.dumps(r))

    @tornado.web.authenticated
    @answers_queue_errors
    async def delete(self, kernel_id: str, request_id: str) -> None:
        """`DELETE /api/kernels/<kernel_id>/requests/<request_id>` takes a request out of the queue.

        Only while it waits. A request that runs is refused, and nothing is
        interrupted: `POST /api/kernels/<kernel_id>/interrupt` does that.

        Args:
            kernel_id: Kernel identifier
            request_id: Request identifier

        Raises:
            404 if request ``request_id`` for ``kernel_id`` does not exist
            409 if it runs, or ended otherwise than by being taken out
        """
        await self.require((("execute", "kernels"),))
        request = self._stack.request(request_id)
        if request is not None and request.document_id is not None:
            await self.require((("write", "contents"),))
        if request is None or request.kernel_id != kernel_id:
            msg = f"Execution request {request_id} for kernel {kernel_id} does not exists."
            raise tornado.web.HTTPError(HTTPStatus.NOT_FOUND, reason=msg)
        self._stack.remove(self._stack.queue(kernel_id), request.document_id, request_id)
        self.set_status(HTTPStatus.NO_CONTENT)
        self.finish()


# ---------------------------------------------------------------------------
# The "Recover the outputs over HTTP" switch.
#
# The option itself belongs to the frontend — it decides whether the lab
# extension polls the execution requests and writes the outputs back — and it
# lives where every JupyterLab setting lives: the user-settings file of the
# `notebook-cell-executor` plugin. These handlers are a bridge so any client
# of the *server* (the Datalayer home view among them) can read and flip the
# switch without being a JupyterLab page.
# ---------------------------------------------------------------------------

#: The plugin whose settings hold the switch.
SETTINGS_PLUGIN_PACKAGE = "jupyterlab-run-queue"
SETTINGS_PLUGIN_SCHEMA = "notebook-cell-executor"

#: The key inside those settings, and its schema default.
OUTPUT_RECOVERY_KEY = "outputRecovery"
OUTPUT_RECOVERY_DEFAULT = False


def _user_settings_path() -> Path:
    """Where JupyterLab keeps the user overrides of the plugin.

    Honours ``JUPYTERLAB_SETTINGS_DIR`` the way JupyterLab does, so a server
    started with a custom settings directory reads and writes the same file
    the lab does.
    """
    from jupyter_core.paths import jupyter_config_dir

    settings_dir = os.environ.get("JUPYTERLAB_SETTINGS_DIR") or os.path.join(
        jupyter_config_dir(), "lab", "user-settings"
    )
    return (
        Path(settings_dir)
        / SETTINGS_PLUGIN_PACKAGE
        / f"{SETTINGS_PLUGIN_SCHEMA}.jupyterlab-settings"
    )


def _read_user_settings() -> dict:
    """The user overrides, or an empty dict when absent or unreadable.

    JupyterLab settings files may carry comments when edited by hand; they
    are stripped before parsing rather than failing the read — an unreadable
    file answers with the defaults, never with an error.
    """
    path = _user_settings_path()
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError:
        return {}
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        pass
    try:
        without_comments = re.sub(r"//[^\n]*|/\*.*?\*/", "", raw, flags=re.DOTALL)
        parsed = json.loads(without_comments)
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        return {}


class OutputRecoverySettingHandler(ExtensionHandlerMixin, APIHandler):
    """Read and flip the *Recover the outputs over HTTP* option."""

    auth_resource = "config"

    @tornado.web.authenticated
    @authorized
    def get(self) -> None:
        settings = _read_user_settings()
        value = settings.get(OUTPUT_RECOVERY_KEY, OUTPUT_RECOVERY_DEFAULT)
        if not isinstance(value, bool):
            # A hand-edited file may hold "false" or worse; a string is
            # truthy, so anything but a boolean answers the schema default.
            value = OUTPUT_RECOVERY_DEFAULT
        self.finish(json.dumps({OUTPUT_RECOVERY_KEY: value}))

    @tornado.web.authenticated
    @authorized
    def put(self) -> None:
        try:
            body = json.loads(self.request.body or b"{}")
        except ValueError as error:
            raise tornado.web.HTTPError(
                HTTPStatus.BAD_REQUEST, reason="Body must be JSON."
            ) from error
        if not isinstance(body, dict) or not isinstance(body.get(OUTPUT_RECOVERY_KEY), bool):
            raise tornado.web.HTTPError(
                HTTPStatus.BAD_REQUEST,
                reason=f"Body must carry a boolean {OUTPUT_RECOVERY_KEY!r}.",
            )
        settings = _read_user_settings()
        settings[OUTPUT_RECOVERY_KEY] = body[OUTPUT_RECOVERY_KEY]
        path = _user_settings_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        # Written as plain JSON: a hand-written comment in the file does not
        # survive a flip of the switch, which is the price of not owning a
        # JSON5 writer here.
        path.write_text(json.dumps(settings, indent=4), encoding="utf-8")
        get_logger().info(
            "%s set to %s in %s",
            OUTPUT_RECOVERY_KEY,
            body[OUTPUT_RECOVERY_KEY],
            path,
        )
        self.finish(json.dumps({OUTPUT_RECOVERY_KEY: body[OUTPUT_RECOVERY_KEY]}))
