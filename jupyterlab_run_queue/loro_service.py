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
from loro_sync._loro import LoroError, loro_call
from loro_sync.kinds.notebook import NotebookHandler
from loro_sync.protocol import (
    ACCESS_UPDATE,
    ACCESS_VIEW,
    CLOSE_REFUSED,
    KIND_NOTEBOOK,
    SYNC_REQUEST,
    encode_error,
    is_empty_version,
)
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
from jupyterlab_run_queue.file_ids import (
    FileIds,
    IndexUnavailableError,
    index_notebook,
    notebook_path,
)
from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.loro_drafts import DraftRoomStore, revision
from jupyterlab_run_queue.loro_history import HistoryFiles, RoomHistory, release_memory
from jupyterlab_run_queue.loro_store import (
    FILE_ORIGIN,
    ContentsRoomStore,
    merge_notebook,
    normalize_notebook,
    same_content,
)
from jupyterlab_run_queue.resolver import BACKEND_LORO, CellHandle, last_run_key
from loro import ID, Frontiers, LoroList, LoroMap, LoroText, Ordering, VersionVector

#: Origin of the commits the server makes for an execution.
SERVER_ORIGIN = "jupyterlab-run-queue"

# Loro sends the current state and its history in one frame. Embedded media
# can make a 400 MiB notebook require about 800 MiB in the outbound queue.
LORO_SEND_QUEUE_BYTES = 1024**3

#: Seconds between two looks at the file of a notebook that was just saved.
SAVE_CHECK = 1.0

#: A notebook that could not be saved is tried again after this many save delays.
SAVE_AGAIN = 5

#: Key of the room's `state` map holding the room id.
STATE_DOCUMENT_ID = "document_id"

#: The peer that last rebuilt the room from disk. Kept in Loro, never in ipynb.
STATE_FILE_BASE = "run_queue_file_base"
RELOAD_REBUILT = (
    "The room was rebuilt from disk. Copy any unsaved edits before reloading this page."
)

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

    def set_last_run(self, request_id: str) -> None:
        if self._gone():
            return
        self._writer.model.set_state(last_run_key(self.cell_id), request_id)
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
        self._stopping = False

    async def open_room(self, kind: str, room_id: str) -> Room:
        # A cold reconnect or an execution can race an index writer. Share
        # the ordinary open path and yield between attempts.
        for attempt in range(21):
            try:
                room = await super().open_room(kind, room_id)
                break
            except IndexUnavailableError:
                if attempt == 20:
                    raise
                await asyncio.sleep(0.2)
        writer = self.writers.get(room.key)
        if writer is None or writer.room is not room:
            self._adopt(room)
        return room

    def _adopt(self, room: Room) -> RoomWriter:
        """Prepare a room that was just loaded."""
        writer = self.writers[room.key] = RoomWriter(room, self.output_flush_interval)
        store = self.store
        state = store.states.get(room.id) if isinstance(store, ContentsRoomStore) else None
        if (state and state.rebuilt) or writer.model.get_state(STATE_DOCUMENT_ID) != room.id:
            # About the room, not the notebook: the file is not written for it.
            canonical_dirty = room.canonical_dirty
            writer.model.set_state(STATE_DOCUMENT_ID, room.id)
            if state and state.rebuilt:
                writer.model.set_state(STATE_FILE_BASE, str(room.doc.peer_id))
                state.rebuilt = False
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
        store = self.store
        try:
            await super().flush_room(room, canonical=canonical)
        except Exception:
            self._save_again(room)
            if isinstance(store, ContentsRoomStore):
                state = store.states.get(room.id)
                if state and state.failed_saves >= 2:
                    # One warning per connected page until a write succeeds.
                    state.warned.intersection_update(room.connections)
                    for connection in room.connections.values():
                        if connection.synced and connection.id not in state.warned:
                            connection.send(encode_error("notebook_save_failed"))
                            state.warned.add(connection.id)
            raise
        if isinstance(store, ContentsRoomStore) and room.id in store.pending_snapshots:
            # Another flush can already be waiting on this lock. A snapshot
            # alone cannot certify a save until its stamp has succeeded too.
            async with room._flush_lock:
                if not room.canonical_dirty and not room.dirty:
                    await store.retry_stamp(room.id)
                if room.id in store.pending_snapshots:
                    self._save_again(room)
            return
        if self.history is not None and not room.closed:
            try:
                cut = await self.history.cut(room)
            except OSError:
                get_logger().warning("Cannot archive room history. Keeping the full room.")
                return
            if cut:
                # What was saved is the long one.
                await super().flush_room(room, canonical=False)
                if isinstance(store, ContentsRoomStore) and room.id in store.pending_snapshots:
                    self._save_again(room)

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

    def _needs_reload(self, room: Room, payload: bytes) -> bool:
        """Reject unknown edits from before the last reconstruction.

        The file may already contain these changes under new operation IDs.
        A page that is only behind can still catch up in the usual way.
        """
        if is_empty_version(payload):
            return False
        base = self.writer(room).model.get_state(STATE_FILE_BASE)
        if not base:
            return False
        try:
            version = loro_call(VersionVector.decode, payload)
            marker = ID(int(base), 0)
        except (LoroError, TypeError, ValueError, OverflowError):
            return True
        return not version.includes_id(marker) and not room.doc.oplog_vv.includes_vv(version)

    def receive(self, connection: Connection, frame: bytes) -> None:
        if connection.closed:
            return
        if isinstance(frame, bytes) and frame and frame[0] == SYNC_REQUEST:
            room = connection.room
            if self._needs_reload(room, frame[1:]):
                # End synchronously so the very next frame cannot replay an edit.
                room._detach(connection)
                connection._end(CLOSE_REFUSED, RELOAD_REBUILT, drop_queued=True)
                return
            if is_empty_version(frame[1:]):
                # The room caches this frame. The snapshot and SYNC_DONE must
                # both fit before the writer can drain either of them.
                size = len(room._snapshot()) + 1 + len(room.version())
                if size > self.max_queued_bytes:
                    room._detach(connection)
                    connection._end(
                        CLOSE_REFUSED,
                        "Notebook snapshot too large to sync. Try a copy with fewer outputs.",
                        drop_queued=True,
                    )
                    return
        if self.history is None or not self.history.receive(connection, frame):
            super().receive(connection, frame)

    async def shutdown(self, **options: t.Any) -> None:
        self._stopping = True
        try:
            await super().shutdown(**options)
        finally:
            self._stopping = False

    async def evict(self, kind: str, room_id: str, **options: t.Any) -> bool:
        key = (kind, room_id)
        room = self.rooms.get(key)
        if (
            room is not None
            and not self._stopping
            and options.get("save", True)
            and isinstance(self.store, ContentsRoomStore)
        ):
            # Check after the final write: it can be the first one that fails.
            # Keep the only copy of the operation history until it is durable.
            idle = not room.connections and not room.always_on
            try:
                await self.flush_room(room)
            finally:
                if (
                    not room.closed
                    and not room.connections
                    and not room.always_on
                    and room._evict_handle is None
                ):
                    room._evict_handle = room._loop.call_later(
                        self.idle_timeout, self._evict_if_idle, room
                    )
            if room.closed:
                return False
            # Frames and output may have arrived during the write.
            room._drain()
            self.writer(room).flush()
            if (
                room.id in self.store.pending_snapshots
                or room.dirty
                or room.canonical_dirty
                or (idle and (room.connections or room.always_on))
            ):
                return False
            options["save"] = False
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

    async def last_runs(
        self, document_id: str, cell_ids: t.Iterable[str]
    ) -> dict[str, t.Any] | None:
        server = self._service.server
        room = server.get_room(KIND_NOTEBOOK, document_id)
        if room is None:
            return None
        model = server.writer(room).model
        return {cell_id: model.get_state(last_run_key(cell_id)) for cell_id in cell_ids}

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
            except (
                ValueError, KeyError, RoomLoadError, KindMismatch, IndexUnavailableError
            ) as error:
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
        file_id_manager: returns a file id manager that goes by the path,
            None when that extension is not there. With it a room id is the
            file id, which follows the notebook when it is renamed; without it
            the room id is made from the path.
        snapshot_dir: the directory of the Loro snapshots.
        save_mode: "auto" writes the file, "manual" writes recovery drafts.
        save_delay: seconds of quiet before writing the notebook or draft.
        file_poll_interval: seconds between two checks of the files of the
            live rooms for changes made outside them; 0 only checks when
            the room is saved, and just after.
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
        save_mode: str = "auto",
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
        if save_mode not in ("auto", "manual"):
            raise ValueError("Unknown Loro save mode")
        self.save_mode = save_mode
        if save_mode == "manual":
            snapshot_dir = str(Path(snapshot_dir) / "drafts")
        store_type = DraftRoomStore if save_mode == "manual" else ContentsRoomStore
        self.store = store_type(contents_manager, self.path_of, snapshot_dir)
        self.store.merge_live = self._merge_live
        self.store.resolve_load_path = self.require_path
        self.server = NotebookRoomServer(
            self.store,
            admit=self._admit,
            max_queued_bytes=LORO_SEND_QUEUE_BYTES,
            output_flush_interval=output_flush_interval,
            autosave_delay=save_delay,
            autosave_max_delay=max(10 * save_delay, save_delay),
            # Account for unpublished changes on every draft flush too.
            canonical_interval=0.0,
            idle_timeout=idle_timeout,
        )
        self.server.on_open = self._room_opened
        self.server.on_evicted = self.store.forget
        #: Whether an execution request runs in a room: a cell that says it does,
        #: and is not one of them, was left so by a server that stopped, or is
        #: in a copy of the notebook where it runs.
        self.document_busy: t.Callable[[str], bool] = lambda room_id: False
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
        path = notebook_path(path)
        if not path:
            raise FileNotFoundError
        manager = self._file_id_manager()
        if manager is not None:
            file_id = index_notebook(manager, path)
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
        except (FileNotFoundError, IndexUnavailableError):
            return None

    def require_path(self, room_id: str) -> str | None:
        """A temporarily inaccessible index does not invalidate the room."""
        manager = self._file_id_manager()
        if isinstance(manager, FileIds):
            return manager.require_path(room_id)
        return self.path_of(room_id)

    def path_of(self, room_id: str) -> str | None:
        """The path of the notebook a room id names."""
        path = room_id_path(room_id)
        manager = self._file_id_manager()
        if path is not None:
            if manager is None and path and path_room_id(notebook_path(path)) == room_id:
                return path
            return None
        return manager.get_path(room_id) if manager is not None else None

    async def save_room(
        self, path: str, room_id: str, frontiers: list[ID], *, draft_only: bool = False
    ) -> None:
        """Wait for the edits preceding Save, then persist the live room."""
        room = self.server.rooms.get((KIND_NOTEBOOK, room_id))
        for attempt in range(101):
            if room is None or room.closed:
                raise ValueError("The room is no longer open")
            room._drain()
            version = room.doc.oplog_vv
            if all(version.includes_id(item) for item in frontiers):
                break
            if attempt == 100:
                raise ValueError("The room has not received the edits")
            await asyncio.sleep(0.05)
        if self.require_path(room_id) != notebook_path(path):
            raise ValueError("The notebook moved")
        if draft_only and not isinstance(self.store, DraftRoomStore):
            raise ValueError("Manual saving is not enabled")
        if not draft_only and isinstance(self.store, DraftRoomStore):
            # Serialize publication with snapshots. Automatic flushes never publish.
            async with room._flush_lock:
                if room.closed:
                    raise ValueError("Closed notebook")
                room._drain()
                self.server.writer(room).flush()
                await self.store.publish(room_id, notebook_path(path), room.export_canonical())
                # Stamp the new baseline, including any edits arriving during I/O.
                room.dirty = room.canonical_dirty = True
        await self.server.flush_room(room)
        state = self.store.states.get(room_id)
        if (
            room.closed
            or state is None
            or state.undone is not None
            or self.require_path(room_id) != notebook_path(path)
            or await self.store.last_modified(state.path) is None
        ):
            raise ValueError("Cannot confirm the notebook save")

    async def discard_draft(self, path: str, room_id: str, frontiers: list[ID]) -> None:
        """Replace only the confirmed, idle shared draft with the file."""
        room = self.server.get_room(KIND_NOTEBOOK, room_id)
        store = self.store
        if not isinstance(store, DraftRoomStore) or not room:
            raise ValueError("No open draft")
        state = store.states[room_id]
        async with room._flush_lock, state.lock:
            if self.require_path(room_id) != notebook_path(path):
                raise ValueError("The notebook moved")
            incoming, modified = await store.read_current(room_id, state)
            room._drain()
            writer = self.server.writer(room)
            writer.flush()
            if (
                room.closed
                or room.always_on
                or self.document_busy(room_id)
                or len(room.connections) > 1
                or room.doc.cmp_with_frontiers(Frontiers.from_ids(frontiers)) != Ordering.Equal
            ):
                raise ValueError("The draft is in use or has changed")
            self._load_file(room, incoming, modified)
        await self.server.flush_room(room)

    def _load_file(self, room: Room, incoming: dict, modified: str | None) -> None:
        """Apply the current file to the shared document, retaining its history."""
        state = self.store.states[room.id]
        before = normalize_notebook(room.export_canonical())
        writer = self.server.writer(room)
        with writer.transaction(FILE_ORIGIN):
            merge_notebook(writer.model, before, incoming)
            for cell in before["cells"]:
                key = last_run_key(cell["id"])
                if writer.model.get_state(key):
                    writer.model.set_state(key, None)
        state.baseline = revision(incoming)
        state.base, state.last_modified = incoming, modified
        state.saved_at = modified
        state.conflict = state.unpublished = False
        room.dirty = room.canonical_dirty = True

    async def _check_draft(self, store: DraftRoomStore, room: Room) -> bool:
        state = store.states[room.id]
        async with room._flush_lock, state.lock:
            path = store.path_of(room.id)
            modified = await store.last_modified(path)
            if modified is None:
                state.last_modified = None
                state.conflict = True
                return False
            if modified == state.last_modified and path == state.path:
                return False
            incoming, modified = await store.read_current(room.id, state)
            if room.closed:
                return False
            state.path, state.last_modified = path, modified
            if revision(incoming) == state.baseline:
                state.base = incoming
                state.conflict = False
                return False
            room._drain()
            self.server.writer(room).flush()
            if state.conflict or not same_content(room.export_canonical(), state.base or {}):
                state.conflict = True
                return False
            self._load_file(room, incoming, modified)
            return True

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
        if self._poller is None:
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
        if isinstance(self.store, DraftRoomStore):
            room = self.server.get_room(KIND_NOTEBOOK, room_id)
            return await self._check_draft(self.store, room) if room else False
        incoming = await self.store.external_change(room_id)
        if incoming is None:
            return False
        state = self.store.states[room_id]
        merged = self._merge_live(room_id, state.base, incoming)
        state.base = incoming
        return merged is not None

    async def _poll_files(self) -> None:
        # More often just after a save, which Jupyter Server may undo.
        interval = self.file_poll_interval
        step = min(interval, SAVE_CHECK) if interval > 0 else SAVE_CHECK
        waited = 0.0
        while True:
            await asyncio.sleep(step)
            waited += step
            is_due = 0 < interval <= waited
            if is_due:
                waited = 0.0
            for room in self.server.live_rooms():
                state = self.store.states.get(room.id)
                is_new = state is not None and (state.written or state.undone) is not None
                # One that was deleted in Jupyter has no path any more.
                if not (is_due or is_new) or self.path_of(room.id) is None:
                    continue
                try:
                    await self.check_file(room.id)
                    if state is not None and state.undone is not None:
                        room.canonical_dirty = True
                        await self.server.flush_room(room)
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
