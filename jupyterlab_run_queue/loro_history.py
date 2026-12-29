# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The history of the Loro rooms, cut when it is long.

A Loro document holds every value it ever had: a cell that shows an image, run
ten times, makes ten images. When a room is much more history than notebook,
its document is replaced by one that starts at a recent version. The document
it had is put aside in a file, for a while.

A page that was away when it happened (a laptop that slept) asks for what it
missed since a version the room does not go back to. It gets it from the files.
If it was edited meanwhile, its changes follow a history the room, and the
pages that opened it since, do not have: they are merged as contents are, cell
by cell, and the page is told to load the notebook again.
"""

from __future__ import annotations

import asyncio
import ctypes
import shutil
import sys
import time
import typing as t
from pathlib import Path

from loro_sync._loro import LoroError, loro_call
from loro_sync.protocol import (
    ERROR_INVALID,
    REMOTE_ORIGIN,
    SYNC_DONE,
    SYNC_REQUEST,
    UPDATE,
    encode_error,
    is_empty_version,
)

from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.private_file import write_private
from loro import ExportMode, Frontiers, LoroDoc, VersionVector

if t.TYPE_CHECKING:
    from loro_sync.rooms import Connection, Room

#: The room refuses the page for good: it must load the notebook again.
CLOSE_RELOAD = 4003
RELOAD_MERGED = (
    "This page was edited while it was away for long. The edits are in the notebook: reload the "
    "page to go on."
)
RELOAD_TOO_OLD = "This page was away for too long to catch up: reload it to go on."


def release_memory() -> None:
    """Give the memory that was freed back to the system.

    glibc keeps what documents of many megabytes leave behind; the process
    would stay as large as it ever was.
    """
    if sys.platform == "linux":
        try:
            ctypes.CDLL("libc.so.6").malloc_trim(0)
        except (OSError, AttributeError):
            pass  # Another C library.


class HistoryFiles:
    """The documents the rooms had before they were cut.

    Args:
        directory: where they are, a folder for each room.
        max_bytes: what those of one room may take.
        max_age: seconds they are kept.
    """

    def __init__(self, directory: Path, max_bytes: int, max_age: float):
        self.directory = directory
        self.max_bytes = max_bytes
        self.max_age = max_age

    def _files(self, name: str) -> list[Path]:
        """Oldest first."""
        folder = self.directory / name
        return sorted(folder.glob("*.loro")) if folder.is_dir() else []

    def add(self, name: str, snapshot: bytes) -> None:
        folder = self.directory / name
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        write_private(folder / f"{time.time_ns():020d}.loro", snapshot)
        self.clean(name)

    def clean(self, name: str) -> None:
        files, total = self._files(name), 0
        for path in reversed(files):
            stat = path.stat()
            total += stat.st_size
            if total > self.max_bytes or time.time() - stat.st_mtime > self.max_age:
                # The older ones with it: they lead nowhere without this one.
                for old in files[: files.index(path) + 1]:
                    old.unlink(missing_ok=True)
                break

    def forget(self, name: str) -> None:
        shutil.rmtree(self.directory / name, ignore_errors=True)

    def since(self, name: str, version: VersionVector | None = None) -> LoroDoc | None:
        """A document that goes back to `version`, or as far as the files do."""
        parts: list[LoroDoc] = []
        for path in reversed(self._files(name)):
            part = LoroDoc()
            loro_call(part.import_, path.read_bytes())
            parts.append(part)
            if version is not None and _goes_back(part, version):
                break
        if not parts or (version is not None and not _goes_back(parts[-1], version)):
            return None
        document = parts.pop()
        while parts:
            missing = ExportMode.Updates(document.oplog_vv)
            loro_call(document.import_, loro_call(parts.pop().export, missing))
        return document


def _goes_back(document: LoroDoc, version: VersionVector) -> bool:
    return not document.is_shallow() or version.includes_vv(document.shallow_since_vv)


#: What a cut leaves of a document that has no history to lose is about a half:
#: a snapshot holds the content twice, as it is and as the edits that made it.
#: Under this share, most of the document is about what is not there any more.
HISTORY_FREE = 0.45


class RoomHistory:
    """What a room server does about the history of its rooms.

    Args:
        files: where the history that is cut goes.
        limit: the bytes of a document under which it is left alone.
        lag: seconds a connected page may be behind the others.
        flush: commits what the server is writing into a room.
        rebind: called when the document of a room was replaced.
        merge: merges a notebook into a room, given the one it was made from.
        name: the name of a room for the files.
    """

    def __init__(
        self,
        files: HistoryFiles,
        *,
        limit: int,
        lag: float,
        flush: t.Callable[[Room], None],
        rebind: t.Callable[[Room], None],
        merge: t.Callable[[Room, dict, dict], None],
        name: t.Callable[[str], str],
    ):
        self.files = files
        self.limit = limit
        self.lag = lag
        self._flush = flush
        self._rebind = rebind
        self._merge = merge
        self._name = name
        #: How many times a room was cut.
        self.cuts = 0
        # Room id -> the versions it had, with when.
        self._versions: dict[str, list[tuple[float, Frontiers]]] = {}
        # Room id -> the size under which cutting it again is not worth trying.
        self._not_under: dict[str, int] = {}
        self._cutting: set[str] = set()
        # Connection id -> updates that wait for the history they follow.
        self._waiting: dict[str, list[bytes]] = {}
        self._tasks: set[asyncio.Task] = set()

    def forget(self, room_id: str) -> None:
        """The room left memory."""
        self._versions.pop(room_id, None)
        self._not_under.pop(room_id, None)

    async def cut(self, room: Room) -> bool:
        """Cut the history of a room that was just saved, if it is long.

        Everybody connected must have the version it is cut at: it is one from
        `lag` seconds ago. With nobody connected it is the last one.
        """
        now = time.monotonic()
        frontiers = room.doc.oplog_frontiers
        versions = self._versions.setdefault(room.id, [])
        versions.append((now, frontiers))
        size = len(room.snapshot())
        if room.id in self._cutting or size < max(self.limit, self._not_under.get(room.id, 0)):
            del versions[:-100]
            return False
        if room.connections:
            due = [version for version in versions if version[0] <= now - self.lag]
            if not due:
                self._later(room)
                return False
            frontiers = due[-1][1]
        shallow = loro_call(room.doc.export, ExportMode.ShallowSnapshot(frontiers))
        if len(shallow) > size * HISTORY_FREE:
            if frontiers.encode() != room.doc.oplog_frontiers.encode():
                # The pages do not have all of it yet.
                self._later(room)
            else:
                # Not at the next save again, when the notebook itself grows.
                self._not_under[room.id] = int(max(len(shallow) / HISTORY_FREE, size * 1.25))
            return False
        self._cutting.add(room.id)
        try:
            await asyncio.to_thread(self.files.add, self._name(room.id), room.snapshot())
            if room.closed:
                return False
            # What changed meanwhile follows the version it is cut at.
            document = LoroDoc()
            room._drain()
            self._flush(room)
            shallow = loro_call(room.doc.export, ExportMode.ShallowSnapshot(frontiers))
            loro_call(document.import_, shallow)
            self._replace(room, document)
        finally:
            self._cutting.discard(room.id)
        self.cuts += 1
        self._not_under[room.id] = 2 * len(shallow)
        versions[:] = [version for version in versions if version[0] > now - self.lag]
        room.dirty = True
        await asyncio.to_thread(release_memory)
        get_logger().info("Cut the history of room %s: %d to %d bytes", room.id, size, len(shallow))
        return True

    def _later(self, room: Room) -> None:
        """Try again once the connected pages have had the time to follow."""

        async def again() -> None:
            await asyncio.sleep(self.lag)
            if not room.closed:
                await room.server.flush_room(room, canonical=False)

        # This may be called by the last try itself.
        others = self._tasks - {asyncio.current_task()}
        if not any(task.get_name() == room.id for task in others):
            self._spawn(again(), room.id)

    def _spawn(self, work: t.Coroutine, name: str = "") -> None:
        task = asyncio.create_task(work, name=name)
        self._tasks.add(task)
        task.add_done_callback(self._done)

    def _done(self, task: asyncio.Task) -> None:
        self._tasks.discard(task)
        if not task.cancelled() and task.exception() is not None:
            get_logger().error("The history of a room failed", exc_info=task.exception())

    def stop(self) -> None:
        for task in self._tasks:
            task.cancel()

    def _replace(self, room: Room, document: LoroDoc) -> None:
        room._subscriptions[0].unsubscribe()
        room._doc = document
        room._subscriptions[0] = document.subscribe_local_update(room._on_local_update)
        room._snapshot_frame = None
        self._rebind(room)

    # -- the pages that were away

    def receive(self, connection: Connection, frame: bytes) -> bool:
        """Handle a frame about a history that was cut. False when it is not."""
        room = connection.room
        if connection.closed or not isinstance(frame, bytes) or not frame:
            return False
        if frame[0] not in (SYNC_REQUEST, UPDATE) or not room.doc.is_shallow():
            return False
        payload = frame[1:]
        if frame[0] == SYNC_REQUEST:
            if is_empty_version(payload):
                return False
            try:
                version = loro_call(VersionVector.decode, payload)
            except LoroError:
                return False
            if version.includes_vv(room.doc.shallow_since_vv):
                return False
            self._spawn(self._catch_up(connection, version))
            return True
        if not connection.can_update:
            return False
        if connection.id in self._waiting:
            self._waiting[connection.id].append(payload)
            return True
        try:
            loro_call(room.doc.import_with, payload, REMOTE_ORIGIN)
        except LoroError as error:
            if "shallow" not in str(error):
                connection.send(encode_error(ERROR_INVALID, str(error)))
                return True
            self._waiting[connection.id] = [payload]
            self._spawn(self._merge_edits(connection))
            return True
        room._changed()
        room.broadcast(frame, exclude=connection)
        room._join()
        return True

    async def _since(self, room: Room, version: VersionVector | None = None) -> LoroDoc | None:
        """The document of a room, with its history back to `version`, or as far as it goes."""
        document = await asyncio.to_thread(self.files.since, self._name(room.id), version)
        if document is None or room.closed:
            return None
        loro_call(
            document.import_, loro_call(room.doc.export, ExportMode.Updates(document.oplog_vv))
        )
        return document

    async def _catch_up(self, connection: Connection, version: VersionVector) -> None:
        """Send a page what it missed since before the cut."""
        room = connection.room
        document = await self._since(room, version)
        if connection.closed or room.closed:
            return
        if document is None:
            get_logger().warning("A page of room %s is too old to catch up", room.id)
            await self._reload(connection, RELOAD_TOO_OLD)
            return
        updates = loro_call(document.export, ExportMode.Updates(version))
        connection.send(bytes((UPDATE,)) + updates)
        connection.send(bytes((SYNC_DONE,)) + room.version())
        connection.synced = True
        del document
        await asyncio.to_thread(release_memory)

    async def _merge_edits(self, connection: Connection) -> None:
        """Bring the edits of a page into the room, though it has not the history they follow."""
        room = connection.room
        reason = RELOAD_TOO_OLD
        try:
            document = await self._since(room)
            if document is not None and not room.closed:
                for update in self._waiting[connection.id]:
                    loro_call(document.import_, update)
                handler = room.handler
                self._merge(
                    room, handler.export_canonical(room.doc), handler.export_canonical(document)
                )
                reason = RELOAD_MERGED
        except LoroError as error:
            get_logger().warning("The edits of a page of room %s are lost: %s", room.id, error)
        finally:
            del self._waiting[connection.id]
        await self._reload(connection, reason)

    @staticmethod
    async def _reload(connection: Connection, reason: str) -> None:
        await connection.room.server.close_connection(connection, CLOSE_RELOAD, reason[:120])
