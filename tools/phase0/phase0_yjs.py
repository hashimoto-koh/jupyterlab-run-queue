"""Exercise the original Yjs resolver and worker without a live room server."""

from __future__ import annotations

import asyncio
import gc
import json
import tempfile
from pathlib import Path
from unittest import TestCase

import nbformat
from jupyter_server_nbmodel.execution_stack import ExecutionStack
from jupyter_server_nbmodel.log import get_logger
from jupyter_server_nbmodel.resolver import YjsDocumentResolver
from jupyter_ydoc import YNotebook
from tools.phase0.phase0_baseline import KERNEL, main, wait_for


def document():
    notebook = YNotebook()
    cells = []
    for label, value in zip("ABC", (41, 42, 43), strict=True):
        source = f"record({label!r})\n"
        if label == "A":
            source += "barrier()\n"
        cells.append(nbformat.v4.new_code_cell(id=label, source=source + str(value)))
    cells[1].execution_count = 17
    cells[1].outputs = [
        nbformat.v4.new_output("execute_result", data={"text/plain": "77"}, execution_count=17)
    ]
    notebook.source = nbformat.v4.new_notebook(cells=cells)
    return notebook


class Rooms:
    """Substitute only the room lookup, including a stale path and a stuck lookup."""

    def __init__(self):
        self.original = document()
        self.by_id = self.by_path = self.original
        self.failure = None
        self.entered = asyncio.Event()
        self.resume = asyncio.Event()

    async def get_document(self, *, room_id=None, path=None, **kwargs):
        if self.failure == "error":
            self.failure = None
            raise OSError("Simulated room lookup failure")
        if self.failure == "stall":
            self.failure = None
            self.entered.set()
            await self.resume.wait()
        if room_id:
            assert room_id == "original"
            return self.by_id
        assert path == "first.ipynb"
        return self.by_path


def verify_replica(replica):
    a, b, c = replica.source["cells"]
    assert [x["outputs"][0]["data"]["text/plain"] for x in (a, b, c)] == ["41", "77", "43"]
    assert a["source"].endswith("# edit")
    assert b["execution_count"] == 17
    assert a["execution_count"] < c["execution_count"]
    assert all("jupyter_server_nbmodel" not in x["metadata"] for x in (a, b, c))
    with tempfile.TemporaryDirectory() as root:
        path = Path(root) / "saved.ipynb"
        snapshot = nbformat.from_dict(replica.source)
        nbformat.validate(snapshot)
        nbformat.write(snapshot, path)
        assert nbformat.read(path, as_version=4) == snapshot


async def scenario(client, mode):
    rooms = Rooms()
    original = rooms.original
    replica = YNotebook()
    replica.ydoc.apply_update(original.ydoc.get_update())
    stack = ExecutionStack(client, resolver=YjsDocumentResolver(rooms))
    client.order.clear()
    client.started.clear()
    client.release.clear()

    def submit(index):
        cell = original.get_cell(index)
        return stack.put(
            KERNEL,
            cell["source"],
            dict(
                cell_id=cell["id"],
                document_id="original",
                document_path="first.ipynb",
                record_timing=True,
            ),
        )

    try:
        a = submit(0)
        await wait_for(client.started.is_set)
        b = submit(1)
        c = submit(2)
        assert original.get_cell(1)["execution_count"] == 17
        if mode == "edit":
            await stack.cancel_request(KERNEL, b)
            source = original.ycells[0]["source"]
            source += "\n# edit"
        elif mode in ("rename", "replace"):
            rooms.by_path = document()
            if mode == "replace":
                rooms.by_id = None
        elif mode == "absent":
            rooms.by_id = rooms.by_path = None
        else:
            rooms.failure = mode
        client.release.set()
        if mode == "stall":
            await wait_for(rooms.entered.is_set)
            assert client.order == ["A"]
            assert [r["request_status"] for r in stack.pending(KERNEL)] == ["running", "queued"]
            rooms.resume.set()
        await wait_for(lambda: not stack.pending(KERNEL))
        ra, rb, rc = [stack.get(KERNEL, uid) for uid in (a, b, c)]
        assert ra["status"] == "ok"
        assert original.get_cell(0)["outputs"]
        assert not replica.get_cell(0)["outputs"]
        replica.ydoc.apply_update(original.ydoc.get_update(replica.ydoc.get_state()))
        assert rc["status"] == "ok"
        assert json.loads(rc["outputs"])[0]["data"]["text/plain"] == "43"
        if mode == "error":
            assert "error" in rb and client.order == ["A", "C"]
            assert replica.get_cell(2)["outputs"]
            return "lookup_error_prevented_B_only"
        if mode == "edit":
            assert client.order == ["A", "C"] and "error" in rb
            verify_replica(replica)
            return "edited_source_and_results_replicated"
        assert rb["status"] == "ok" and client.order == ["A", "B", "C"]
        if mode == "absent":
            assert not replica.get_cell(2)["outputs"]
            return "completed_without_document"
        if mode == "replace":
            assert not replica.get_cell(2)["outputs"]
            assert rooms.by_path.get_cell(2)["outputs"]
            return "wrote_to_replacement"
        assert replica.get_cell(2)["outputs"]
        if mode == "rename":
            assert not rooms.by_path.get_cell(2)["outputs"]
            return "preferred_original_room"
        return "blocked_until_room_resumed"
    finally:
        client.release.set()
        rooms.resume.set()
        await stack.dispose()


async def failed_lookup(client):
    with TestCase().assertLogs(get_logger(), level="ERROR") as captured:
        result = await scenario(client, "error")
    assert len(captured.records) == 1
    assert isinstance(captured.records[0].exc_info[1], OSError)
    return result


async def probe(client):
    report = {}
    for mode in ("edit", "rename", "replace", "absent", "error", "stall"):
        report[mode] = (
            await failed_lookup(client) if mode == "error" else await scenario(client, mode)
        )
        # Dispose pycrdt's thread-bound undo managers before IPython collects garbage.
        await asyncio.sleep(0)
        gc.collect()
    return report


if __name__ == "__main__":
    main(probe)
