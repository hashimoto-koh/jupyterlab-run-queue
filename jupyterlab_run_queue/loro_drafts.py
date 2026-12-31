# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""Loro recovery drafts. Only publish() may write the notebook file."""

from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any

from loro_sync._loro import loro_call
from nbmodel import NotebookModel

from jupyterlab_run_queue.loro_store import (
    ContentsRoomStore,
    FileState,
    _comparable,
    normalize_notebook,
    same_content,
)
from loro import LoroDoc


def revision(data: dict) -> str:
    """Compare file content even on filesystems with coarse timestamps."""
    value = {**data, "cells": [_comparable(cell) for cell in data["cells"]]}
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


class DraftRoomStore(ContentsRoomStore):
    """Keep the base revision and its snapshot in one atomic, private file.

    A separate directory keeps drafts out of the automatic store even if the
    administrator switches policies between two server starts.
    """

    async def load_canonical(self, kind: str, room_id: str) -> dict:
        data = await super().load_canonical(kind, room_id)
        self.states[room_id].baseline = revision(data)
        return data

    async def load_snapshot(self, kind: str, room_id: str) -> bytes | None:
        path = self.path_of(room_id, loading=True)
        try:
            raw = await asyncio.to_thread(self._file(room_id, ".draft").read_bytes)
        except FileNotFoundError:
            return None
        # Do not silently replace a damaged or inaccessible recovery file.
        header, snapshot = raw.split(b"\n", 1)
        info = json.loads(header)
        if info["room"] != room_id or not snapshot:
            raise ValueError("Invalid notebook draft")
        doc = LoroDoc()
        loro_call(doc.import_, snapshot)
        draft = normalize_notebook(NotebookModel(doc).as_dict())
        read = await self.read_file(path, [cell["id"] for cell in draft["cells"]])
        if not read:
            raise FileNotFoundError
        data, modified = read
        current = revision(data)
        changed = not same_content(draft, data)
        if changed and revision(draft) == info["base"]:
            # A clean room and a newer file. Rebuild from disk with a fresh
            # file-base marker instead of replaying an obsolete snapshot.
            return None
        state = self.states[room_id] = FileState(path, modified, data)
        state.unpublished = changed
        state.baseline = info["base"] if changed else current
        state.conflict = state.baseline != current
        if info.get("saved") == modified and not state.conflict:
            state.saved_at = modified
        return snapshot

    async def save_snapshot(self, kind: str, room_id: str, snapshot: bytes) -> None:
        state = self.states[room_id]
        info = {"room": room_id, "base": state.baseline, "saved": state.saved_at}
        data = json.dumps(info).encode() + b"\n" + snapshot
        try:
            await asyncio.to_thread(self._write, self._file(room_id, ".draft"), data)
        except OSError:
            # Propagate the failure so loro-sync keeps the room dirty and retries.
            state.failed_saves += 1
            raise
        state.failed_saves = 0
        state.warned.clear()

    async def save_canonical(self, kind: str, room_id: str, data: dict[str, Any]) -> None:
        # The automatic flush has already saved the draft. Let loro-sync clear
        # canonical_dirty so a deliberately unpublished room can be evicted.
        state = self.states[room_id]
        state.unpublished = state.conflict or not same_content(data, state.base or {})

    async def _try_stamp(self, room_id: str, state: FileState) -> None:
        # The draft header replaces the two-file cache stamp.
        return

    async def read_current(self, room_id: str, state: FileState) -> tuple[dict, str | None]:
        path = self.path_of(room_id)
        known = [cell["id"] for cell in (state.base or {}).get("cells", [])]
        read = await self.read_file(path, known)
        if not read or self.path_of(room_id) != path:
            raise ValueError("Notebook moved or disappeared")
        return read

    async def _external_change(self, room_id: str, state: FileState) -> None:
        # Called under the file lock by _save on each write attempt. Never
        # merge an external edit into a draft or recreate a deleted file.
        data, modified = await self.read_current(room_id, state)
        state.conflict = revision(data) != state.baseline
        if state.conflict:
            raise ValueError("The file changed outside this draft")
        state.path = self.path_of(room_id)
        state.last_modified = modified

    async def publish(self, room_id: str, path: str, data: dict) -> None:
        state = self.states[room_id]
        async with state.lock:
            if self.path_of(room_id) != path:
                raise ValueError("The notebook moved")
            try:
                await self._save(room_id, state, data)
                if state.undone is not None or state.base is not data:
                    raise ValueError("File save not confirmed")
            finally:
                # A delayed rollback is an external change, never a reason
                # to write the file again in the background.
                state.writing = state.written = state.undone = None
            state.baseline = revision(data)
            state.unpublished = False
