# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""Which id a notebook has in the Loro rooms: that of its path."""

from __future__ import annotations

import posixpath
import sqlite3
import typing as t
import uuid
from collections import deque
from pathlib import Path, PurePosixPath

from jupyter_server_fileid.manager import ArbitraryFileIdManager

from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.run_queue import QueueError

#: The events Jupyter Server emits when a file is saved, renamed, copied, deleted…
CONTENTS_EVENTS = "https://events.jupyter.org/jupyter_server/contents_service/v1"


def notebook_path(path: str) -> str:
    """One spelling for a Jupyter API path. Never resolve a parent through a symlink."""
    path = path.strip("/")
    if ".." in path.split("/") or "\\" in path:
        return ""
    path = posixpath.normpath(path)
    return "" if path == "." else path


class IndexUnavailableError(QueueError):
    """The caller can retry without changing the identity of the notebook."""

    def __init__(self):
        super().__init__(503, "index_unavailable", "Notebook ids are temporarily unavailable.", 1)


def index_notebook(manager: t.Any, path: str) -> str | None:
    """Index the notebook and the folders that may be renamed with it."""
    path = notebook_path(path)
    if not path:
        return None
    index = manager.require_index if isinstance(manager, FileIds) else manager.index
    for folder in PurePosixPath(path).parents[:-1]:
        index(str(folder))
    return index(path)


class _RoomIds:
    """A private Files table, compatible with the previous ArbitraryFileIdManager."""

    def __init__(self, root_dir: str, db_path: str):
        self.root_dir = (root_dir or "").replace("\\", "/").rstrip("/")
        # Bound the wait even for the first schema query. Longer waits and
        # retries belong outside the server's event loop.
        self.con = sqlite3.connect(db_path, timeout=0.05)
        try:
            self.con.execute(
                "CREATE TABLE IF NOT EXISTS Files("
                "id TEXT PRIMARY KEY NOT NULL, path TEXT NOT NULL UNIQUE)"
            )
            # A read-only connection can read an existing table but cannot
            # track renames. Check that it is writable before issuing any ids.
            self.con.execute("BEGIN IMMEDIATE")
            if self.con.execute("PRAGMA integrity_check(1)").fetchone() != ("ok",):
                raise sqlite3.DatabaseError("Damaged notebook index")
            self.con.execute("SELECT id, path FROM Files LIMIT 0")
            version = self.con.execute("PRAGMA user_version").fetchone()[0]
            self.con.execute(f"PRAGMA user_version = {version}")
            self.con.rollback()
        except sqlite3.Error:
            self.con.close()
            raise

    def _normalize_path(self, path: str) -> str:
        return self.root_dir + "/" + path

    def get_id(self, path: str) -> str | None:
        row = self.con.execute(
            "SELECT id FROM Files WHERE path = ?", (self._normalize_path(path),)
        ).fetchone()
        return row[0] if row else None

    def index(self, path: str) -> str:
        key = self.get_id(path)
        if key is not None:
            return key
        with self.con:
            self.con.execute(
                "INSERT OR IGNORE INTO Files(id, path) VALUES (?, ?)",
                (str(uuid.uuid4()), self._normalize_path(path)),
            )
            return t.cast(str, self.get_id(path))

    def initialize(self, server: t.Any) -> None:
        """Keep previous path ids on upgrade, but never import a retired id again."""
        if self.con.execute("PRAGMA user_version").fetchone()[0]:
            return
        with self.con:
            if isinstance(server, ArbitraryFileIdManager):
                # Only the rows for this root. An existing local mapping wins.
                prefix = (self.root_dir or "").rstrip("/") + "/"
                # Do not block the event loop on the server's busy timeout.
                wait = server.con.execute("PRAGMA busy_timeout").fetchone()[0]
                try:
                    server.con.execute("PRAGMA busy_timeout = 0")
                    rows = server.con.execute(
                        "SELECT id, path FROM Files WHERE path >= ? AND path < ?",
                        (prefix, prefix[:-1] + "0"),
                    )
                    self.con.executemany(
                        "INSERT OR IGNORE INTO Files(id, path) VALUES (?, ?)",
                        (
                            (key, path)
                            for key, path in rows
                            if notebook_path(path) == path.lstrip("/")
                        ),
                    )
                finally:
                    server.con.execute(f"PRAGMA busy_timeout = {wait}")
            self.con.execute("PRAGMA user_version = 1")

    def get_path(self, file_id: str) -> str | None:
        # A former version could index './x' beside 'x'. Only the canonical row
        # may resolve to a notebook, even for a reconnect with an old room id.
        row = self.con.execute("SELECT path FROM Files WHERE id = ?", (file_id,)).fetchone()
        prefix = self.root_dir + "/"
        if not row or not row[0].startswith(prefix):
            return None
        path = row[0][len(prefix) :]
        return path if path and notebook_path(path) == path else None

    def replace(self, path: str, source: str | None = None) -> None:
        """Retire the destination and move the source tree in one transaction."""
        target = self._normalize_path(path)
        with self.con:
            # In SQLite's binary ordering, "0" immediately follows "/".
            # This indexed range matches a literal prefix, including wildcards.
            self.con.execute(
                "DELETE FROM Files WHERE path = ? OR (path >= ? AND path < ?)",
                (target, target + "/", target + "0"),
            )
            if source is not None:
                old = self._normalize_path(source)
                self.con.execute(
                    "UPDATE Files SET path = ? || substr(path, length(?) + 1) "
                    "WHERE path = ? OR (path >= ? AND path < ?)",
                    (target, old, old, old + "/", old + "0"),
                )
                # An unindexed source gets a fresh id on its first lookup.


class FileIds:
    """Loro rooms follow Jupyter renames independently of the server's listener."""

    def __init__(self, manager: t.Callable[[], t.Any], database: Path):
        self._manager = manager
        self._database = database
        self._own: _RoomIds | None = None
        self._initialized = False
        self._pending: deque[tuple[str, str | None]] = deque()
        self._failed = False

    def __call__(self) -> FileIds | None:
        # Only a disabled extension permits path-derived room ids. A busy
        # database must never select that fallback, even temporarily.
        return self if self._manager() is not None else None

    def _open(self, server: t.Any) -> _RoomIds:
        try:
            self._database.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            return _RoomIds(server.root_dir, str(self._database.absolute()))
        except (OSError, sqlite3.Error) as error:
            if isinstance(error, sqlite3.Error) and (
                getattr(error, "sqlite_errorcode", 0) & 0xFF
            ) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                raise
            # Do not move a shared database out from under another server.
            # Start with fresh ids, without reimporting potentially retired ids.
            get_logger().error(
                "Cannot open notebook index %s (%s). Using temporary ids. "
                "Results and room snapshots for these ids will not follow a restart.",
                self._database,
                getattr(error, "sqlite_errorname", type(error).__name__),
            )
            ids = _RoomIds(server.root_dir, ":memory:")
            ids.initialize(None)
            return ids

    def _report(self, error: Exception) -> None:
        if not self._failed:
            get_logger().warning(
                "Notebook index %s unavailable. Retrying on next access (%s).",
                self._database,
                type(error).__name__,
            )
        self._failed = True

    def _ready(self) -> _RoomIds | None:
        server = self._manager()
        if server is None:
            return None
        try:
            if self._own is None:
                self._own = self._open(server)
            if not self._initialized:
                self._own.initialize(server)
                self._initialized = True
            while self._pending:
                self._own.replace(*self._pending[0])
                self._pending.popleft()
                self._failed = False
        except (OSError, sqlite3.Error) as error:
            self._report(error)
        return self._own if self._initialized else None

    def _blocked(self, path: str) -> bool:
        return any(
            path == root or path.startswith(root + "/")
            for change in self._pending
            for root in change
            if root
        )

    def require_path(self, file_id: str) -> str | None:
        ids = self._ready()
        if ids is None:
            raise IndexUnavailableError
        try:
            path = ids.get_path(file_id)
            if path and self._blocked(path):
                raise IndexUnavailableError
            if not self._pending:
                self._failed = False
            return path
        except (OSError, sqlite3.Error) as error:
            self._report(error)
            raise IndexUnavailableError from error

    def get_path(self, file_id: str) -> str | None:
        # Background room saves must skip an unresolved destination.
        try:
            return self.require_path(file_id)
        except IndexUnavailableError:
            return None

    def get_id(self, path: str) -> str | None:
        try:
            return self._lookup(path, create=False)
        except IndexUnavailableError:
            return None

    def index(self, path: str) -> str | None:
        try:
            return self.require_index(path)
        except IndexUnavailableError:
            return None

    def require_index(self, path: str) -> str | None:
        return self._lookup(path, create=True)

    def _lookup(self, path: str, *, create: bool) -> str | None:
        path = notebook_path(path)
        if not path:
            return None
        ids = self._ready()
        if ids is None or self._blocked(path):
            raise IndexUnavailableError
        try:
            key = ids.index(path) if create else ids.get_id(path)
            if not self._pending:
                self._failed = False
            return key
        except (OSError, sqlite3.Error) as error:
            self._report(error)
            raise IndexUnavailableError from error

    def follow(self, schema_id: str, data: dict[str, t.Any]) -> dict[str, t.Any]:
        """Update ids synchronously at emission, before an asynchronous listener
        can change the server index or a new lookup can see the old destination.
        Leave the event itself unchanged.
        """
        action = data["action"]
        if action not in ("rename", "delete", "copy"):
            return data
        if self._manager() is None:
            return data
        path = notebook_path(data["path"])
        source = notebook_path(data["source_path"]) if action == "rename" else None
        if path and path != source:
            self._pending.append((path, source or None))
        elif source and not path:
            self._pending.append((source, None))
        # The file operation has already succeeded. Keep each change until
        # its transaction commits, including both ends of a folder rename.
        self._ready()
        return data
