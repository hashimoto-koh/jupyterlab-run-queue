# Copyright (c) 2024-2025 Datalayer, Inc.
#
# Distributed under the terms of the Modified BSD License.

"""The HTTP and WebSocket routes of the Loro notebook rooms."""

from __future__ import annotations

import asyncio
import json
import typing as t
from http import HTTPStatus

import tornado
from jupyter_core.utils import ensure_async
from jupyter_server.auth import authorized
from jupyter_server.auth.decorator import ws_authenticated
from jupyter_server.base.handlers import APIHandler, JupyterHandler
from jupyter_server.base.websocket import WebSocketMixin
from loro_sync.protocol import KIND_NOTEBOOK
from loro_sync.rooms import tornado_handler

from jupyterlab_run_queue.file_ids import IndexUnavailableError, notebook_path
from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.queue_handlers import answers_queue_errors
from loro import ID

if t.TYPE_CHECKING:
    from jupyterlab_run_queue.loro_service import LoroRoomService


def room_websocket_handler(service: LoroRoomService) -> type:
    """The WebSocket handler class of the service's rooms.

    It is routed with the kind and the room id as its two groups. The
    connection is authenticated like any Jupyter WebSocket (token or cookie);
    what it may do in the room is decided by the service from Jupyter's
    authorizer.
    """

    class LoroRoomWebSocketHandler(WebSocketMixin, tornado_handler(service.server), JupyterHandler):
        auth_resource = "contents"

        @property
        def max_message_size(self) -> int:
            # One incoming edit can carry the same media as an outgoing snapshot.
            return service.server.max_queued_bytes

        @ws_authenticated
        async def get(self, *args: t.Any, **kwargs: t.Any) -> None:
            return await super().get(*args, **kwargs)

        async def open(self, *args: t.Any, **kwargs: t.Any) -> None:
            # Frames are small and frequent (keystrokes, output chunks): left
            # to Nagle's algorithm they wait for the peer's delayed ACK, tens
            # of milliseconds each.
            self.set_nodelay(True)
            try:
                await super().open(*args, **kwargs)
            except IndexUnavailableError:
                self.close(1013, "Notebook index busy")
                return
            if self.room_connection is not None and self.ws_connection is not None:
                # Tornado buffers each frame before delivery and can read ahead
                # by one chunk. Only adjust this admitted room's upgraded stream.
                stream = self.ws_connection.stream
                stream.max_buffer_size = max(
                    stream.max_buffer_size, self.max_message_size + stream.read_chunk_size
                )

        def log_exception(self, typ: t.Any, value: t.Any, tb: t.Any) -> None:
            # Tornado's log has the address of the request, token included.
            if not isinstance(value, tornado.web.HTTPError):
                get_logger().error("A room connection failed.", exc_info=(typ, value, tb))

    return LoroRoomWebSocketHandler


class LoroSessionHandler(APIHandler):
    """Resolves a notebook path to the room to join."""

    auth_resource = "contents"

    def initialize(self, service: LoroRoomService, *args: t.Any, **kwargs: t.Any) -> None:
        super().initialize(*args, **kwargs)
        self._service = service

    @tornado.web.authenticated
    @authorized(action="read")
    @answers_queue_errors
    async def get(self, path: str) -> None:
        """Identify the last disk write made by this live room."""
        room_id = self.get_query_argument("roomId")
        state = self._service.store.states.get(room_id)
        self.set_header("Cache-Control", "no-store")
        result: dict[str, t.Any] = {"saved": None, "mode": self._service.save_mode}
        room = self._service.server.get_room(KIND_NOTEBOOK, room_id)
        if state and room and self._service.require_path(room_id) == notebook_path(path):
            if state.path == notebook_path(path):
                result["saved"] = state.saved_at
            result.update(
                pending=room.dirty or room.canonical_dirty or room._flush_lock.locked(),
                changed=state.unpublished,
                conflict=state.conflict,
                failed=bool(state.failed_saves),
            )
        self.finish(result)

    @tornado.web.authenticated
    @authorized(action="write")
    @answers_queue_errors
    async def post(self, path: str) -> None:
        """Save the synchronized notebook without accepting a client snapshot."""
        body = self.get_json_body()
        try:
            room_id = body["roomId"]
            action = body.get("action", "save")
            if action not in ("save", "discard", "keep"):
                raise ValueError
            # Older servers require "frontiers" for publishing a notebook.
            # A draft operation must never be interpreted as such a request.
            edits = body["frontiers" if action == "save" else "draftFrontiers"]
            if not isinstance(room_id, str) or not isinstance(edits, list) or not edits:
                raise ValueError
            frontiers = [ID(int(item["peer"]), item["counter"]) for item in edits]
        except (AttributeError, TypeError, KeyError, ValueError, OverflowError) as error:
            raise tornado.web.HTTPError(400, reason="Invalid room or version.") from error
        try:
            if action == "discard":
                await self._service.discard_draft(path, room_id, frontiers)
            else:
                await self._service.save_room(path, room_id, frontiers, draft_only=action == "keep")
        except IndexUnavailableError:
            raise
        except Exception as error:
            get_logger().warning("Notebook save not confirmed (%s).", type(error).__name__)
            raise tornado.web.HTTPError(409, reason="Notebook save not confirmed.") from error
        self.set_status(204)
        self.finish()

    # A PUT that writes nothing: who may only read the notebook views its room.
    @tornado.web.authenticated
    @authorized(action="read")
    @answers_queue_errors
    async def put(self, path: str) -> None:
        """Answer ``{"roomId", "fileId"?, "format", "type"}`` for the notebook
        at `path`.

        The room is joined at ``/api/loro/ws/notebook/<roomId>``, and `roomId`
        is the `document_id` of an execution request.
        """
        path = path.strip("/")
        body = self.get_json_body() or {}
        if body.get("type", KIND_NOTEBOOK) != KIND_NOTEBOOK or body.get("format", "json") != "json":
            raise tornado.web.HTTPError(
                HTTPStatus.BAD_REQUEST, reason="Only notebooks (type notebook, format json)."
            )
        # 404 when there is no such file, as the contents API answers.
        model = await ensure_async(self.contents_manager.get(path, content=False))
        if model.get("type") != KIND_NOTEBOOK:
            raise tornado.web.HTTPError(
                HTTPStatus.BAD_REQUEST, reason=f"{path!r} is not a notebook."
            )
        try:
            room_id, file_id = self._service.room_id_for(path)
        except FileNotFoundError as error:
            raise tornado.web.HTTPError(HTTPStatus.NOT_FOUND, reason=str(error)) from error
        # Loaded while the client opens its WebSocket.
        preload = asyncio.ensure_future(self._service.server.open_room(KIND_NOTEBOOK, room_id))
        preload.add_done_callback(_log_failed_preload)
        answer = {"roomId": room_id, "format": "json", "type": KIND_NOTEBOOK}
        if file_id is not None:
            answer["fileId"] = file_id
        self.finish(json.dumps(answer))


def _log_failed_preload(task: asyncio.Future) -> None:
    if not task.cancelled() and task.exception() is not None:
        get_logger().warning(
            "Loading a room ahead of its first connection failed: %s", task.exception()
        )
