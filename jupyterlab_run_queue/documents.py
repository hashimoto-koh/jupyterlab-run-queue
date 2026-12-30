# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""Which notebook a document id names, and which kernel runs it."""

from __future__ import annotations

import typing as t

from jupyter_core.utils import ensure_async

from jupyterlab_run_queue.file_ids import (
    FileIds,
    IndexUnavailableError,
    index_notebook,
    notebook_path,
)
from jupyterlab_run_queue.loro_service import path_room_id, room_id_path
from jupyterlab_run_queue.resolver import YJS_ROOM_PREFIX
from jupyterlab_run_queue.run_queue import QueueError


class Documents:
    """The document ids of a server: the file id of a notebook, or an id made
    from its path when there is no file id service.

    Args:
        file_id_manager: returns the file id manager of the server, or None.
        session_manager: returns the session manager of the server.
    """

    def __init__(
        self, file_id_manager: t.Callable[[], t.Any], session_manager: t.Callable[[], t.Any]
    ):
        self._file_id_manager = file_id_manager
        self._session_manager = session_manager
        # Kernel and document -> the path of its session, while it was checked.
        self._attached: dict[tuple[str, str], str] = {}

    @staticmethod
    def normalize(document_id: str) -> str:
        """The id without what the Yjs collaboration adds to name a room."""
        return document_id.removeprefix(YJS_ROOM_PREFIX)

    @staticmethod
    def is_lasting(document_id: str) -> bool:
        """Whether an id stays with its notebook.

        One made from a path does not: it is also that of the next notebook at
        the path, which would get the outputs and the results of this one.
        """
        return room_id_path(document_id) is None

    @classmethod
    def require_lasting(cls, document_id: str) -> None:
        """Refuse to queue cells whose outputs may go to another notebook."""
        if not cls.is_lasting(document_id):
            raise QueueError(
                409,
                "no_file_id",
                "The server cannot tell this notebook from another one put in its place. Run "
                "`jupyter server extension enable jupyter_server_fileid`, restart the server and "
                "reload the page.",
            )

    def path_of(self, document_id: str) -> str | None:
        """The path of the notebook an id names, None if it names none."""
        path = room_id_path(document_id)
        if path is None:
            manager = self._file_id_manager()
            if isinstance(manager, FileIds):
                return manager.require_path(document_id)
            path = manager.get_path(document_id) if manager is not None else None
        return path.strip("/") if path else None

    def id_of(self, path: str) -> str | None:
        """The id of the notebook at a path, None if there is no such file."""
        path = notebook_path(path)
        if not path:
            return None
        manager = self._file_id_manager()
        if manager is None:
            return path_room_id(path)
        return index_notebook(manager, path)

    async def _sessions(self) -> list[tuple[str, str | None]]:
        """The path and the kernel of every session."""
        return [
            (
                # The drive an older jupyter-collaboration opened its notebooks from.
                notebook_path(session["path"].removeprefix("RTC:")),
                (session.get("kernel") or {}).get("id"),
            )
            for session in await ensure_async(self._session_manager().list_sessions())
        ]

    async def has_sessions(self, kernel_id: str) -> bool:
        return any(kernel == kernel_id for _, kernel in await self._sessions())

    async def runs_on(self, document_id: str, kernel_id: str) -> bool:
        """Whether a session has the notebook on the kernel.

        A notebook renamed while no page was open keeps the session of its
        former path, until a page opens it.
        """
        path = self.path_of(document_id)
        if path is None:
            return False
        sessions = await self._sessions()
        paths = {p for p, kernel in sessions if kernel == kernel_id}
        if path in paths:
            self._attached[kernel_id, document_id] = path
            return True
        return self._attached.get((kernel_id, document_id)) in paths and not any(
            p == path for p, _ in sessions
        )

    async def moved(self, document_id: str, kernel_id: str) -> bool:
        """Whether the notebook has a session on another kernel, and none on this one.

        One without any session was closed, and moved nowhere.
        """
        try:
            path = self.path_of(document_id)
        except IndexUnavailableError:
            # A busy index does not mean an accepted request moved kernels.
            return False
        kernels = {kernel for p, kernel in await self._sessions() if p == path}
        return bool(kernels) and kernel_id not in kernels
