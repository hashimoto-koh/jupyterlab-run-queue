# Copyright (c) 2024-2025 Datalayer, Inc.
#
# Distributed under the terms of the Modified BSD License.

"""Loro notebook rooms inside Jupyter Server.

A `LoroRoomService` hosts one `loro_sync` room per open notebook: browsers and
agents join it over a WebSocket, and cells executed on the server write their
outputs into it in process. Rooms are loaded from and saved to the notebook
file (see `jupyterlab_run_queue.loro_store`).
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import typing as t
from contextlib import contextmanager
from pathlib import Path

from jupyter_core.utils import ensure_async
from loro_sync.kinds.notebook import NotebookHandler
from loro_sync.protocol import ACCESS_UPDATE, ACCESS_VIEW, KIND_NOTEBOOK
from loro_sync.rooms import (
    AdmissionRequest,
    Connection,
    KindMismatch,
    Room,
    RoomLoadError,
    RoomServer,
    RoomStore,
)
from nbmodel import (
    EXECUTION_IDLE,
    EXECUTION_RUNNING,
    NotebookModel,
)

from jupyterlab_run_queue.actions import EXECUTION_METADATA
from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.loro_history import HistoryFiles, RoomHistory, release_memory
from jupyterlab_run_queue.loro_store import (
    FILE_ORIGIN,
    ContentsRoomStore,
    merge_notebook,
    normalize_notebook,
)
from jupyterlab_run_queue.resolver import BACKEND_LORO, CellHandle
from loro import LoroList, LoroMap, LoroText

#: Origin of the commits the server makes for an execution.
SERVER_ORIGIN = "jupyterlab-run-queue"

#: A notebook that could not be saved is tried again after this many save delays.
SAVE_AGAIN = 5

#: Key of the room's `state` map holding the room id.
STATE_DOCUMENT_ID = "document_id"

# A room id made from a path starts with this; a file id never does.
_PATH_ID_PREFIX = "p-"


def path_room_id(path: str) -> str:
    """The room id of a notebook path, when there is no file id service: the
    path itself, URL-safe. It changes when the notebook is renamed."""
    encoded = base64.urlsafe_b64encode(path.encode("utf-8")).decode("ascii").rstrip("=")
    return _PATH_ID_PREFIX + encoded


def room_id_path(room_id: str) -> str | None:
    """The path a path-derived room id names, None for another id."""
    if not room_id.startswith(_PATH_ID_PREFIX):
        return None
    encoded = room_id[len(_PATH_ID_PREFIX) :]
    try:
        return base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).decode("utf-8")
    except (binascii.Error, ValueError):
        return None


class RoomWriter:
    """Writes the server makes to a room, committed together.

    Loro sends one update per commit. The writer's model never commits by
    itself: writes made outside a `transaction()` are committed on the next
    turn of the event loop, and no more often than every `flush_interval`
    seconds, so a kernel printing fast makes a few updates rather than one
    per chunk. A `transaction()` commits when it ends, what was pending
    included.
    """

    def __init__(self, room: Room, flush_interval: float = 0.0):
        self.room = room
        self.flush_interval = flush_interval
        #: How many documents the room had: its history may be cut.
        self.generation = 0
        self.bind()
        self._depth = 0
        self._timer: asyncio.Handle | None = None
        self._last_flush = 0.0
        #: How many times the writer committed.
        self.flushes = 0

    def bind(self) -> None:
        """Write into the document the room has now."""
        self.model = NotebookModel(self.room.doc, origin=SERVER_ORIGIN)
        # Never left: every commit of this model is made by `flush`.
        self._batch = self.model.batch()
        self._batch.__enter__()
        self.generation += 1

    def touch(self) -> None:
        """Something was written outside a transaction: commit it soon."""
        if self._depth or self._timer is not None:
            return
        loop = asyncio.get_running_loop()
        wait = self._last_flush + self.flush_interval - loop.time()
        if wait > 0:
            self._timer = loop.call_later(wait, self.flush)
        else:
            self._timer = loop.call_soon(self.flush)

    def flush(self, origin: str = SERVER_ORIGIN) -> None:
        """Commit what was written: one update goes to the room."""
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        self._last_flush = asyncio.get_running_loop().time()
        self.flushes += 1
        self.room.commit(origin)

    @contextmanager
    def transaction(self, origin: str = SERVER_ORIGIN) -> t.Iterator[None]:
        self._depth += 1
        try:
            yield
        finally:
            self._depth -= 1
            if not self._depth:
                self.flush(origin)

    def close(self) -> None:
        if self._timer is not None:
            self.flush()


class LoroCellHandle:
    """A code cell of a Loro notebook room.

    It holds the cell's Loro containers (see `nbmodel.notebook` for
    the schema), so a write costs no search of the notebook. Writes to a cell
    that was deleted meanwhile are dropped.
    """

    def __init__(self, server: NotebookRoomServer, writer: RoomWriter, node: t.Any, cell_id: str):
        self.cell_id = cell_id
        self.document_id = writer.room.id
        self._server = server
        self._writer = writer
        self._node = node
        self._bind()
        self._released = False

    def _bind(self) -> None:
        self._generation = self._writer.generation
        self._tree = self._writer.model.tree
        data: LoroMap = self._tree.get_meta(self._node)
        self._data = data
        self._outputs: LoroList = data.get("outputs").container
        self._metadata: LoroMap = data.get("metadata").container

    def _gone(self) -> bool:
        if self._generation != self._writer.generation:
            self._bind()
        return self._tree.is_node_deleted(self._node)

    def gone(self) -> bool:
        return self._gone()

    def transaction(self) -> t.ContextManager[None]:
        return self._writer.transaction()

    def clear_outputs(self) -> None:
        if self._gone():
            return
        self._outputs.clear()
        self._writer.touch()

    def last_output(self) -> dict[str, t.Any] | None:
        return self.get_output(self.output_count() - 1)

    def output_count(self) -> int:
        return 0 if self._gone() else len(self._outputs)

    def get_output(self, index: int) -> dict[str, t.Any] | None:
        if not 0 <= index < self.output_count():
            return None
        return self._outputs.get(index).container.get_deep_value()

    def replace_output(self, index: int, output: dict[str, t.Any]) -> None:
        if not 0 <= index < self.output_count():
            return
        entry = self._outputs.get(index).container
        for key, value in output.items():
            if entry.get(key) is None or entry.get(key).value != value:
                entry.insert(key, value)
        self._writer.touch()

    def append_output(self, output: dict[str, t.Any]) -> None:
        if self._gone():
            return
        entry = self._outputs.push_container(LoroMap())
        stream = output.get("output_type") == "stream"
        for key, value in output.items():
            if stream and key == "text":
                # A LoroText, so that it can grow as the kernel prints.
                text = "".join(value) if isinstance(value, list) else value
                target = entry.insert_container("text", LoroText())
                if text:
                    target.insert(0, text)
            else:
                entry.insert(key, value)
        self._writer.touch()

    def append_stream_text(self, text: str, position: int | None = None) -> None:
        if self._gone():
            return
        entry: LoroMap = self._outputs.get(len(self._outputs) - 1).container
        target = entry.get("text").container
        if not isinstance(target, LoroText):
            msg = "The last output is not a stream"
            raise ValueError(msg)
        # LoroText positions are character indexes.
        length = len(target)
        if position is not None and position < length:
            target.delete(position, length - position)
            length = position
        if text:
            target.insert(length, text)
        self._writer.touch()

    def set_execution_count(self, count: int | None) -> None:
        if self._gone():
            return
        self._data.insert("execution_count", count)
        self._writer.touch()

    def set_execution_state(self, state: str) -> None:
        if state not in (EXECUTION_IDLE, EXECUTION_RUNNING):
            msg = f"Unknown execution state {state!r}"
            raise ValueError(msg)
        if self._gone():
            return
        self._data.insert("execution_state", state)
        self._writer.touch()

    def set_metadata(self, key: str, value: t.Any) -> None:
        if self._gone():
            return
        self._metadata.insert(key, value)
        self._writer.touch()

    def delete_metadata(self, key: str) -> None:
        if self._gone() or self._metadata.get(key) is None:
            return
        self._metadata.delete(key)
        self._writer.touch()

    def release(self) -> None:
        if not self._released:
            self._released = True
            self._server.unpin(self._writer.room)


class NotebookRoomServer(RoomServer):
    """A room server of notebooks, with a `RoomWriter` per live room."""

    def __init__(
        self,
        store: RoomStore,
        *,
        output_flush_interval: float = 0.0,
        **options: t.Any,
    ):
        super().__init__(store, handlers={KIND_NOTEBOOK: NotebookHandler()}, **options)
        self.output_flush_interval = output_flush_interval
        self.writers: dict[tuple[str, str], RoomWriter] = {}
        self._pins: dict[tuple[str, str], int] = {}
        #: Called with a room that was just loaded, and with the id of one
        #: that left memory.
        self.on_open: t.Callable[[Room], None] | None = None
        self.on_evicted: t.Callable[[str], None] | None = None
        #: Cuts the history of the rooms; None keeps it all.
        self.history: RoomHistory | None = None

    async def open_room(self, kind: str, room_id: str) -> Room:
        room = await super().open_room(kind, room_id)
        writer = self.writers.get(room.key)
        if writer is None or writer.room is not room:
            self._adopt(room)
        return room

    def _adopt(self, room: Room) -> RoomWriter:
        """Prepare a room that was just loaded."""
        writer = self.writers[room.key] = RoomWriter(room, self.output_flush_interval)
        if writer.model.get_state(STATE_DOCUMENT_ID) != room.id:
            # About the room, not the notebook: the file is not written for it.
            canonical_dirty = room.canonical_dirty
            writer.model.set_state(STATE_DOCUMENT_ID, room.id)
            writer.flush()
            room.canonical_dirty = canonical_dirty
        if self.on_open is not None:
            self.on_open(room)
        return writer

    def writer(self, room: Room) -> RoomWriter:
        writer = self.writers.get(room.key)
        if writer is None or writer.room is not room:
            writer = self._adopt(room)
        return writer

    async def flush_room(self, room: Room, *, canonical: bool = True) -> None:
        writer = self.writers.get(room.key)
        if writer is not None and writer.room is room and not room.closed:
            # What was written since the last turn of the event loop is saved too.
            writer.flush()
        try:
            await super().flush_room(room, canonical=canonical)
        except Exception:
            self._save_again(room)
            raise
        if self.history is not None and not room.closed and await self.history.cut(room):
            # What was saved is the long one.
            await super().flush_room(room, canonical=False)

    async def _autosave(self, room: Room) -> None:
        await super()._autosave(room)
        if room.canonical_dirty and not room.dirty:
            # Only the snapshot was due.
            self._save_again(room)

    def _save_again(self, room: Room) -> None:
        """Save a room later, though nothing changes it and nobody has it open."""
        if room.closed:
            return
        room.dirty = True
        if room._autosave_handle is None:
            room._first_dirty_at = room.last_change_at
            room._autosave_handle = room._loop.call_later(
                SAVE_AGAIN * self.autosave_delay, room._autosave_due
            )

    def receive(self, connection: Connection, frame: bytes) -> None:
        if self.history is None or not self.history.receive(connection, frame):
            super().receive(connection, frame)

    async def evict(self, kind: str, room_id: str, **options: t.Any) -> bool:
        key = (kind, room_id)
        writer = self.writers.get(key)
        if writer is not None:
            writer.close()
        evicted = await super().evict(kind, room_id, **options)
        if key not in self.rooms:
            self.writers.pop(key, None)
            self._pins.pop(key, None)
            if self.history is not None:
                self.history.forget(room_id)
            if self.on_evicted is not None:
                self.on_evicted(room_id)
            if evicted:
                await asyncio.to_thread(release_memory)
        return evicted

    close_room = evict

    async def pin(self, kind: str, room_id: str) -> Room:
        """Open a room and keep it in memory until `unpin`: an execution
        writes into it, whoever is connected."""
        room = await self.pin_room(kind, room_id)
        self._pins[room.key] = self._pins.get(room.key, 0) + 1
        return room

    def unpin(self, room: Room) -> None:
        count = self._pins.get(room.key, 0) - 1
        if count > 0:
            self._pins[room.key] = count
            return
        self._pins.pop(room.key, None)
        if self.rooms.get(room.key) is not room or room.closed:
            return
        # Saved now, and forgotten after the idle timeout.
        self.unpin_room(*room.key)


class LoroDocumentResolver:
    """Resolves cells in the Loro notebook rooms of a `LoroRoomService`."""

    backend = BACKEND_LORO

    def __init__(self, service: LoroRoomService):
        self._service = service

    async def get_cell(
        self,
        cell_id: str,
        *,
        document_id: str | None = None,
        path: str | None = None,
    ) -> CellHandle | None:
        service = self._service
        server = service.server
        room_ids: list[str] = []
        if document_id is not None:
            room_ids.append(document_id)
        if path:
            room_id = service.find_room_id(path)
            if room_id is not None and room_id not in room_ids:
                room_ids.append(room_id)
        found = False
        for room_id in room_ids:
            try:
                room = await server.pin(KIND_NOTEBOOK, room_id)
            except (ValueError, KeyError, RoomLoadError, KindMismatch) as error:
                get_logger().debug("Room %s cannot be opened: %s", room_id, error)
                continue
            found = True
            writer = server.writer(room)
            tree = writer.model.tree
            for node in tree.children(writer.model.root_id) or []:
                data = tree.get_meta(node)
                if data.get("id").value != cell_id:
                    continue
                if data.get("cell_type").value != "code":
                    server.unpin(room)
                    msg = f"Cell with ID {cell_id} of document {room_id} is not of type code."
                    get_logger().error(msg)
                    raise KeyError(msg)
                return LoroCellHandle(server, writer, node, cell_id)
            server.unpin(room)
        if not found:
            get_logger().warning("Document at path %r with ID %r not found.", path, document_id)
        else:
            get_logger().warning(
                "Cell with ID %s not found in document at path %r with ID %r.",
                cell_id,
                path,
                document_id,
            )
        return None


class LoroRoomService:
    """The Loro notebook rooms of one Jupyter Server.

    Args:
        contents_manager: Jupyter Server's contents manager.
        file_id_manager: returns the ``jupyter_server_fileid`` manager, None
            when that extension is not there. With it a room id is the file
            id, which follows the notebook when it is renamed; without it the
            room id is made from the path.
        snapshot_dir: the directory of the Loro snapshots.
        save_delay: seconds of quiet after a change before the notebook file
            is written.
        file_poll_interval: seconds between two checks of the files of the
            live rooms for changes made outside them; 0 only checks when
            the room is saved.
        output_flush_interval: the least time between two updates carrying
            kernel outputs; 0 sends one per turn of the event loop.
        idle_timeout: seconds a room nobody is connected to stays in memory.
        history_limit: bytes of a room's snapshot above which its history is
            cut; 0 keeps it all.
        history_lag: seconds of history a room with pages connected keeps.
        history_max_bytes: what the history that was cut may take, per room.
        history_max_age: seconds it is kept, for the pages that were away.
    """

    def __init__(
        self,
        contents_manager: t.Any,
        file_id_manager: t.Callable[[], t.Any],
        snapshot_dir: str,
        *,
        save_delay: float = 1.0,
        file_poll_interval: float = 1.0,
        output_flush_interval: float = 0.016,
        idle_timeout: float = 60.0,
        history_limit: int = 0,
        history_lag: float = 60.0,
        history_max_bytes: int = 512 * 1024 * 1024,
        history_max_age: float = 7 * 86400,
    ):
        self.contents_manager = contents_manager
        self._file_id_manager = file_id_manager
        self._warned_no_file_ids = False
        self.file_poll_interval = file_poll_interval
        self.store = ContentsRoomStore(contents_manager, self.path_of, snapshot_dir)
        self.store.merge_live = self._merge_live
        self.server = NotebookRoomServer(
            self.store,
            admit=self._admit,
            output_flush_interval=output_flush_interval,
            autosave_delay=save_delay,
            autosave_max_delay=max(10 * save_delay, save_delay),
            # The notebook file is written at every save: it is what other
            # tools read.
            canonical_interval=0.0,
            idle_timeout=idle_timeout,
        )
        self.server.on_open = self._room_opened
        self.server.on_evicted = self.store.forget
        #: Whether an execution request runs in a room: a cell that says it does,
        #: and is not one of them, was left so by a server that stopped, or is
        #: in a copy of the notebook where it runs.
        self.is_active: t.Callable[[str, str], bool] = lambda request_id, room_id: False
        if history_limit > 0:
            self.server.history = RoomHistory(
                HistoryFiles(Path(snapshot_dir) / "history", history_max_bytes, history_max_age),
                limit=history_limit,
                lag=history_lag,
                flush=lambda room: self.server.writer(room).flush(),
                rebind=lambda room: self.server.writer(room).bind(),
                merge=self._merge_edits,
                name=lambda room_id: self.store._file(room_id, "").name,
            )
        self.resolver = LoroDocumentResolver(self)
        self._poller: asyncio.Task[None] | None = None

    # -- room ids

    def room_id_for(self, path: str) -> tuple[str, str | None]:
        """The room id of a notebook path, and its file id when there is a
        file id service. The file is indexed if it was not."""
        path = path.strip("/")
        manager = self._file_id_manager()
        if manager is not None:
            file_id = manager.index(path)
            if file_id is None:
                msg = f"Notebook {path!r} does not exist"
                raise FileNotFoundError(msg)
            return file_id, file_id
        if not self._warned_no_file_ids:
            self._warned_no_file_ids = True
            get_logger().warning(
                "jupyter_server_fileid is not enabled: the room of a notebook follows its "
                "path, not the file when it is renamed, and no cell can be queued. Run "
                "`jupyter server extension enable "
                "jupyter_server_fileid`, then restart the server."
            )
        return path_room_id(path), None

    def find_room_id(self, path: str) -> str | None:
        """The room id of a notebook path, None when the file is not known."""
        try:
            return self.room_id_for(path)[0]
        except FileNotFoundError:
            return None

    def path_of(self, room_id: str) -> str | None:
        """The path of the notebook a room id names."""
        path = room_id_path(room_id)
        if path is not None:
            return path
        manager = self._file_id_manager()
        if manager is None:
            return None
        return manager.get_path(room_id)

    # -- admission

    async def _admit(self, request: AdmissionRequest) -> str | None:
        """Jupyter's own authorization: who may write contents updates the
        room, who may only read them views it."""
        handler = request.context
        user = getattr(handler, "current_user", None)
        if not user:
            return None
        request.user = user
        authorizer = handler.authorizer
        if await ensure_async(authorizer.is_authorized(handler, user, "write", "contents")):
            return ACCESS_UPDATE
        if await ensure_async(authorizer.is_authorized(handler, user, "read", "contents")):
            return ACCESS_VIEW
        return None

    # -- files changed outside their room

    def _room_opened(self, room: Room) -> None:
        state = self.store.states.get(room.id)
        if state is not None and state.base is None:
            # Loaded from its snapshot: that is what the file holds.
            state.base = normalize_notebook(room.export_canonical())
        self._stop_abandoned(room)
        if self._poller is None and self.file_poll_interval > 0:
            self._poller = asyncio.get_running_loop().create_task(self._poll_files())

    def _stop_abandoned(self, room: Room) -> None:
        """No cell runs on the word of a server that stopped, or of another notebook."""
        writer = self.server.writer(room)
        tree = writer.model.tree
        for node in tree.children(writer.model.root_id) or []:
            data = tree.get_meta(node)
            state, metadata = data.get("execution_state"), data.get("metadata")
            execution = metadata.container.get(EXECUTION_METADATA) if metadata else None
            request = execution.value if execution is not None else None
            request_id = request.get("requestId") if isinstance(request, dict) else None
            running = state is not None and state.value == EXECUTION_RUNNING
            if not (running or request_id) or (request_id and self.is_active(request_id, room.id)):
                continue
            with writer.transaction():
                data.insert("execution_state", EXECUTION_IDLE)
                if execution is not None:
                    metadata.container.delete(EXECUTION_METADATA)

    def _merge_edits(self, room: Room, base: dict, incoming: dict) -> None:
        writer = self.server.writer(room)
        with writer.transaction():
            merge_notebook(writer.model, normalize_notebook(base), normalize_notebook(incoming))

    def _merge_live(
        self, room_id: str, base: dict[str, t.Any] | None, incoming: dict[str, t.Any]
    ) -> dict[str, t.Any] | None:
        room = self.server.get_room(KIND_NOTEBOOK, room_id)
        if room is None:
            return None
        writer = self.server.writer(room)
        with writer.transaction(FILE_ORIGIN):
            merge_notebook(writer.model, base, incoming)
        self.store.external_merges += 1
        get_logger().info("Merged into room %s the changes made to its file", room_id)
        return room.export_canonical()

    async def check_file(self, room_id: str) -> bool:
        """Merge into a live room what was changed in its file outside it.
        Returns whether there was something to merge."""
        incoming = await self.store.external_change(room_id)
        if incoming is None:
            return False
        state = self.store.states[room_id]
        merged = self._merge_live(room_id, state.base, incoming)
        state.base = incoming
        return merged is not None

    async def _poll_files(self) -> None:
        while True:
            await asyncio.sleep(self.file_poll_interval)
            for room in self.server.live_rooms():
                try:
                    await self.check_file(room.id)
                except Exception:
                    get_logger().exception("Checking the file of room %s failed", room.id)

    # -- lifecycle

    async def stop(self) -> None:
        """Save every room and close every connection."""
        if self._poller is not None:
            self._poller.cancel()
            self._poller = None
        if self.server.history is not None:
            self.server.history.stop()
        await self.server.shutdown()
