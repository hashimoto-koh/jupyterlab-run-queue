# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""Which notebook a document id names, and which kernel runs it."""

from __future__ import annotations

import typing as t

from jupyter_core.utils import ensure_async

from jupyterlab_run_queue.loro_service import path_room_id, room_id_path
from jupyterlab_run_queue.resolver import YJS_ROOM_PREFIX


class Documents:
    """The document ids of a server: the file id of a notebook, or an id made
    from its path when there is no file id service.

    Args:
        file_id_manager: returns the ``jupyter_server_fileid`` manager, or None.
        session_manager: returns the session manager of the server.
    """

    def __init__(
        self, file_id_manager: t.Callable[[], t.Any], session_manager: t.Callable[[], t.Any]
    ):
        self._file_id_manager = file_id_manager
        self._session_manager = session_manager

    @staticmethod
    def normalize(document_id: str) -> str:
        """The id without what the Yjs collaboration adds to name a room."""
        return document_id.removeprefix(YJS_ROOM_PREFIX)

    def path_of(self, document_id: str) -> str | None:
        """The path of the notebook an id names, None if it names none."""
        path = room_id_path(document_id)
        if path is None:
            manager = self._file_id_manager()
            path = manager.get_path(document_id) if manager is not None else None
        return path.strip("/") if path else None

    def id_of(self, path: str) -> str | None:
        """The id of the notebook at a path, None if there is no such file."""
        manager = self._file_id_manager()
        if manager is None:
            return path_room_id(path.strip("/"))
        return manager.index(path.strip("/"))

    async def kernel_paths(self, kernel_id: str) -> set[str]:
        """The paths of the sessions on a kernel."""
        sessions = await ensure_async(self._session_manager().list_sessions())
        return {
            # The drive an older jupyter-collaboration opened its notebooks from.
            session["path"].removeprefix("RTC:").strip("/")
            for session in sessions
            if (session.get("kernel") or {}).get("id") == kernel_id
        }

    async def runs_on(self, document_id: str, kernel_id: str) -> bool:
        """Whether a session has the notebook on the kernel."""
        path = self.path_of(document_id)
        return path is not None and path in await self.kernel_paths(kernel_id)
