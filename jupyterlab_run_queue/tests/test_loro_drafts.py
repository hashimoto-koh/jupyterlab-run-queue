# Copyright (c) 2026 JupyterLab Run Queue contributors.
# Distributed under the terms of the Modified BSD License.

"""A recoverable shared draft is independent of its notebook file."""

import asyncio
import os
from types import SimpleNamespace

import nbformat
import pytest
import pytest_asyncio
from jupyter_server.services.contents.filemanager import FileContentsManager

from jupyterlab_run_queue.loro_service import LoroRoomService
from jupyterlab_run_queue.tests.test_loro import eventually
from loro import ID

pytestmark = pytest.mark.asyncio


@pytest.fixture
def target(tmp_path):
    path = tmp_path / "test.ipynb"
    notebook = nbformat.v4.new_notebook(cells=[nbformat.v4.new_code_cell("original", id="cell")])
    nbformat.write(notebook, path)
    return path


@pytest_asyncio.fixture
async def start(target):
    services = []

    async def open_service(mode="manual", delay=3600):
        service = LoroRoomService(
            FileContentsManager(root_dir=str(target.parent)),
            lambda: None,
            str(target.parent / "snapshots"),
            save_delay=delay,
            save_mode=mode,
            file_poll_interval=0,
        )
        services.append(service)
        room_id = service.room_id_for(target.name)[0]
        room = await service.server.open_room("notebook", room_id)
        return service, room, service.server.writer(room)

    yield open_service
    for service in services:
        await service.stop()


def edit(writer, text):
    with writer.transaction():
        writer.model.set_cell_source("cell", text)


def version(room):
    peer = room.doc.peer_id
    return [ID(peer, room.doc.oplog_vv.get_last(peer))]


def disk(target):
    return target.stat().st_mtime_ns, target.read_bytes()


async def test_draft_survives_disconnect_execution_eviction_and_shutdown(start, target):
    original = disk(target)
    service, room, writer = await start(delay=0.03)
    server = service.server

    async def nothing(*args):
        pass

    client = SimpleNamespace(
        current_user=object(), authorizer=SimpleNamespace(is_authorized=lambda *args: True)
    )
    connection = await server.connect("notebook", room.id, None, nothing, nothing, context=client)
    edit(writer, "edited")
    await eventually(lambda: not room.dirty and service.store.states[room.id].unpublished)
    assert disk(target) == original
    cell = await service.resolver.get_cell("cell", document_id=room.id)
    await server.disconnect(connection)
    for n in range(3):
        cell.append_output({"name": "stdout", "output_type": "stream", "text": str(n)})
        await server.flush_room(room)
        assert disk(target) == original
    cell.release()
    await eventually(lambda: not room.always_on)
    assert await server.evict("notebook", room.id)
    assert disk(target) == original
    room = await server.open_room("notebook", room.id)
    assert room.export_canonical()["cells"][0]["source"] == "edited"
    edit(server.writer(room), "later")
    await service.stop()
    assert disk(target) == original
    service, room, writer = await start()
    assert service.store.states[room.id].unpublished
    assert room.export_canonical()["cells"][0]["source"] == "later"
    assert len(room.export_canonical()["cells"][0]["outputs"]) == 3
    edit(writer, "manual save")
    await service.save_room(target.name, room.id, version(room))
    assert nbformat.read(target, 4).cells[0].source == "manual save"
    assert not service.store.states[room.id].unpublished
    await service.stop()
    service, room, _ = await start()
    assert not service.store.states[room.id].unpublished


async def test_conflicting_draft_survives_restart_and_discard_is_versioned(start, target):
    service, room, writer = await start()
    edit(writer, "draft")
    await service.stop()
    notebook = nbformat.read(target, 4)
    notebook.cells[0].source = "external"
    nbformat.write(notebook, target)
    original = disk(target)
    service, room, writer = await start()
    assert room.export_canonical()["cells"][0]["source"] == "draft"
    assert service.store.states[room.id].conflict
    edit(writer, "another edit")
    before = version(room)
    with pytest.raises(ValueError, match="changed"):
        await service.save_room(target.name, room.id, before)
    edit(writer, "another page")
    with pytest.raises(ValueError, match="changed"):
        await service.discard_draft(target.name, room.id, before)
    await service.discard_draft(target.name, room.id, version(room))
    assert not service.store.states[room.id].unpublished
    assert disk(target) == original
    await service.stop()
    _, room, _ = await start()
    assert room.export_canonical()["cells"][0]["source"] == "external"


async def test_no_implicit_retry_of_failed_explicit_save(start, target, monkeypatch):
    original = disk(target)
    service, room, writer = await start()
    edit(writer, "changed")

    def fail(*args):
        raise PermissionError

    with monkeypatch.context() as patch:
        patch.setattr(service.contents_manager, "save", fail)
        with pytest.raises(PermissionError):
            await service.save_room(target.name, room.id, version(room))
    await service.server.flush_room(room)
    assert disk(target) == original
    assert service.store.states[room.id].unpublished
    await service.save_room(target.name, room.id, version(room))
    assert nbformat.read(target, 4).cells[0].source == "changed"


async def test_draft_failure_retries_without_writing_file(start, target, monkeypatch):
    original = disk(target)
    service, room, writer = await start(delay=0.05)
    edit(writer, "changed")

    def fail(*args):
        raise PermissionError

    with monkeypatch.context() as patch:
        patch.setattr(service.store, "_write", fail)
        with pytest.raises(PermissionError):
            await service.server.flush_room(room)
        assert room.dirty
    await eventually(lambda: not room.dirty and not room.canonical_dirty)
    assert disk(target) == original
    assert service.store._file(room.id, ".draft").stat().st_mode & 0o777 == 0o600
    await service.stop()
    _, room, _ = await start("auto")
    assert room.export_canonical()["cells"][0]["source"] == "original"


async def test_external_change_with_same_time_and_missing_file_block_save(start, target):
    service, room, writer = await start()
    edit(writer, "draft")
    await service.server.flush_room(room)
    before = target.stat().st_mtime_ns
    notebook = nbformat.read(target, 4)
    notebook.cells[0].source = "changed outside"
    nbformat.write(notebook, target)
    os.utime(target, ns=(before, before))
    original = disk(target)
    with pytest.raises(ValueError, match="changed"):
        await service.save_room(target.name, room.id, version(room))
    assert disk(target) == original
    assert room.export_canonical()["cells"][0]["source"] == "draft"
    target.unlink()
    with pytest.raises(ValueError):
        await service.save_room(target.name, room.id, version(room))
    assert not target.exists()


async def test_clean_room_follows_file_and_busy_room_cannot_be_discarded(start, target):
    service, room, writer = await start()
    await service.server.flush_room(room)
    notebook = nbformat.read(target, 4)
    notebook.cells[0].source = "checkpoint"
    nbformat.write(notebook, target)
    assert await service.check_file(room.id)
    assert room.export_canonical()["cells"][0]["source"] == "checkpoint"
    edit(writer, "draft")
    service.document_busy = lambda key: key == room.id
    with pytest.raises(ValueError, match="in use"):
        await service.discard_draft(target.name, room.id, version(room))
    service.document_busy = lambda key: False
    await service.server.pin("notebook", room.id)
    try:
        with pytest.raises(ValueError, match="in use"):
            await service.discard_draft(target.name, room.id, version(room))
    finally:
        service.server.unpin(room)
    assert room.export_canonical()["cells"][0]["source"] == "draft"


async def test_edits_arriving_during_save_remain_in_draft(start, target, monkeypatch):
    service, room, writer = await start()
    edit(writer, "first")
    saving, finish = asyncio.Event(), asyncio.Event()
    save = service.contents_manager.save

    async def delayed(model, path):
        saving.set()
        await finish.wait()
        return save(model, path)

    monkeypatch.setattr(service.contents_manager, "save", delayed)
    task = asyncio.create_task(service.save_room(target.name, room.id, version(room)))
    await asyncio.wait_for(saving.wait(), timeout=3)
    edit(writer, "second")
    finish.set()
    await task
    assert nbformat.read(target, 4).cells[0].source == "first"
    assert service.store.states[room.id].unpublished
    await service.stop()
    _, room, _ = await start()
    assert room.export_canonical()["cells"][0]["source"] == "second"
