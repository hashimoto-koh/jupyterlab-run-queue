# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The history of the Loro rooms is cut, and the pages that were away come back."""

import asyncio
import contextlib
import os
import stat

import pytest
from jupyter_core.utils import ensure_async
from loro_sync.client import RoomError, RoomRefused
from nbmodel import NotebookModel
from tornado.web import HTTPError

from jupyterlab_run_queue.tests.test_loro import (
    _ids,
    _notebook,
    connect,  # noqa: F401 - fixture
    eventually,
    jp_server_config,  # noqa: F401 - fixture
    open_session,  # noqa: F401 - fixture
    service,  # noqa: F401 - fixture
    use_file_ids,  # noqa: F401 - fixture
    write_notebook,  # noqa: F401 - fixture
)

# Fixtures are imported, and named by the tests that use them.
# ruff: noqa: F811

LIMIT = 200_000


def _image(turn, size=60_000):
    data = {"image/png": f"{turn}-" + os.urandom(size // 2).hex()}
    return {"output_type": "display_data", "metadata": {}, "data": data}


@pytest.fixture
def history(service):
    service.server.history.limit = LIMIT
    service.server.history.lag = 0.5
    return service.server.history


@pytest.fixture
def run(service):
    """Makes the server write the image of a cell again and again, as executions do."""

    async def _(room, turns=10):
        cell = await service.resolver.get_cell("first", document_id=room.id)
        try:
            for turn in range(turns):
                cell.clear_outputs()
                cell.append_output(_image(turn))
                await service.server.flush_room(room)
        finally:
            cell.release()

    return _


@pytest.fixture
def open_room(write_notebook, open_session, service):
    async def _():
        write_notebook(_notebook())
        room_id = (await open_session())["roomId"]
        return await service.server.open_room("notebook", room_id)

    return _


def _cells(doc):
    return NotebookModel(doc).as_dict()["cells"]


async def test_a_long_history_is_cut(open_room, run, history, service, tmp_path):
    room = await open_room()
    before = len(room.snapshot())
    await run(room)
    assert history.cuts >= 1
    # The notebook, one image and little more; not the ten images.
    assert before < len(room.snapshot()) < LIMIT + 100_000
    assert room.doc.is_shallow()
    assert _ids(NotebookModel(room.doc)) == ["title", "first", "second"]
    assert _cells(room.doc)[1]["outputs"][0]["data"]["image/png"].startswith("9-")

    # It is what a server that starts again reads.
    cells = _cells(room.doc)
    room_id = room.id
    assert await service.server.evict("notebook", room_id)
    again = await service.server.open_room("notebook", room_id)
    assert again is not room
    assert _cells(again.doc) == cells


async def test_a_notebook_that_is_long_itself_is_left_alone(open_room, history, service):
    room = await open_room()
    cell = await service.resolver.get_cell("first", document_id=room.id)
    for turn in range(6):
        cell.append_output(_image(turn))
    cell.release()
    await service.server.flush_room(room)
    assert len(room.snapshot()) > LIMIT
    assert history.cuts == 0
    assert not room.doc.is_shallow()


async def test_a_long_notebook_is_not_tried_again_and_again(
    open_room, history, connect, service, monkeypatch
):
    room = await open_room()
    async with connect(room.id):
        cell = await service.resolver.get_cell("first", document_id=room.id)
        for turn in range(6):
            cell.append_output(_image(turn))
        cell.release()
        await service.server.flush_room(room)
        await eventually(lambda: room.id in history._not_under)
        tries = []
        monkeypatch.setattr(history, "_later", lambda room: tries.append(room.id))
        await service.server.flush_room(room, canonical=False)
        assert (history.cuts, tries) == (0, [])


async def test_connected_pages_go_on(open_room, run, history, connect, service):
    """Both ways, and what a cell writes while the document is replaced."""
    room = await open_room()
    async with connect(room.id) as first, connect(room.id) as second:
        await run(room)
        assert history.cuts == 0
        await eventually(lambda: history.cuts == 1)

        NotebookModel(first.doc).set_cell_source("second", "b = 3")
        await first.flush()
        cell = await service.resolver.get_cell("first", document_id=room.id)
        cell.append_output({"output_type": "stream", "name": "stdout", "text": "end\n"})
        cell.release()

        await eventually(lambda: _cells(first.doc) == _cells(second.doc) == _cells(room.doc))
        assert _cells(second.doc)[2]["source"] == "b = 3"
        assert _cells(second.doc)[1]["outputs"][-1]["text"] == "end\n"


async def test_a_cell_that_writes_does_not_notice(open_room, history, service):
    room = await open_room()
    cell = await service.resolver.get_cell("first", document_id=room.id)
    cell.clear_outputs()
    cell.append_output({"output_type": "stream", "name": "stdout", "text": ""})
    for turn in range(10):
        cell.append_output(_image(turn))
        cell.replace_output(1, _image(turn))
        await service.server.flush_room(room)
        if history.cuts:
            break
    assert history.cuts == 1
    count = cell.output_count()
    cell.append_output({"output_type": "stream", "name": "stdout", "text": "after\n"})
    cell.release()
    assert len(_cells(room.doc)[1]["outputs"]) == count + 1


async def _away(connect, room, edit=None):
    """The document of a page that left, with what it changed since."""
    async with connect(room.id) as page:
        document = page.doc
    if edit is not None:
        NotebookModel(document).set_cell_source("second", edit)
        document.commit()
    return document


@pytest.mark.parametrize("cuts", [1, 3])
async def test_a_page_that_was_away_catches_up(open_room, run, history, connect, cuts):
    room = await open_room()
    document = await _away(connect, room)
    for _ in range(cuts):
        before = history.cuts
        await run(room, turns=20)
        assert history.cuts > before

    async with connect(room.id, doc=document) as page:
        await eventually(lambda: _cells(page.doc) == _cells(room.doc))
        # And it is one of the pages again.
        NotebookModel(page.doc).set_cell_source("second", "b = 4")
        await page.flush()
        await eventually(lambda: _cells(room.doc)[2]["source"] == "b = 4")


async def test_what_a_page_changed_while_away_is_not_lost(open_room, run, history, connect):
    room = await open_room()
    document = await _away(connect, room, edit="b = 'offline'")
    await run(room)
    NotebookModel(room.doc).set_cell_source("title", "# Theirs")
    room.doc.commit()

    async with connect(room.id) as other:
        page = connect(room.id, doc=document)
        try:
            await page.connect()
            await eventually(lambda: page.last_close is not None)
        except RoomRefused:
            pass
        finally:
            await page.close()
        code, reason = page.last_close
        assert (code, "reload" in reason) == (4003, True)

        # In the room, for the pages that have only its short history too.
        await eventually(lambda: _cells(room.doc)[2]["source"] == "b = 'offline'")
        await eventually(lambda: _cells(other.doc) == _cells(room.doc))
        assert _cells(room.doc)[0]["source"] == "# Theirs"
        assert _cells(room.doc)[1]["outputs"][0]["data"]["image/png"].startswith("9-")


async def test_a_page_that_was_away_for_too_long_is_told(open_room, run, history, connect):
    room = await open_room()
    document = await _away(connect, room, edit="b = 'offline'")
    await run(room)
    history.files.forget(history._name(room.id))
    before = _cells(room.doc)

    page = connect(room.id, doc=document)
    try:
        await page.connect()
        await eventually(lambda: page.last_close is not None)
    except RoomRefused:
        pass
    finally:
        await page.close()
    assert page.last_close[0] == 4003
    assert "too long" in page.last_close[1]
    assert _cells(room.doc) == before


async def test_the_files_of_the_history_are_limited(history, tmp_path):
    files = history.files
    files.max_bytes = 25
    for _ in range(4):
        files.add("room", b"x" * 10)
    assert len(files._files("room")) == 2
    assert {stat.S_IMODE(p.stat().st_mode) for p in files._files("room")} == {0o600}
    files.max_age = 0
    files.clean("room")
    assert files._files("room") == []


async def test_a_save_that_fails_is_tried_again(open_room, service, monkeypatch):
    """Though nobody changes the notebook meanwhile."""
    room = await open_room()
    failures = []
    save = service.store.save_canonical

    async def fail_once(*args):
        if not failures:
            failures.append(True)
            raise OSError
        await save(*args)

    monkeypatch.setattr(service.store, "save_canonical", fail_once)
    cell = await service.resolver.get_cell("second", document_id=room.id)
    cell.append_output({"output_type": "stream", "name": "stdout", "text": "kept\n"})
    cell.release()

    await eventually(lambda: bool(failures))
    await eventually(lambda: not room.canonical_dirty and not room.dirty, timeout=10)


async def test_a_file_that_was_moved_aside_comes_back(open_room, service, monkeypatch, jp_root_dir):
    """Jupyter Server moves a notebook aside when it is read while it is written."""
    room = await open_room()
    manager = service.store.contents_manager
    save = manager.save
    target = jp_root_dir / "test.ipynb"
    moved = []

    async def lost(model, path):
        answer = await ensure_async(save(model, path))
        if not moved:
            moved.append(target.rename(target.with_suffix(".invalid")))
            raise HTTPError(404)
        return answer

    monkeypatch.setattr(manager, "save", lost)
    cell = await service.resolver.get_cell("second", document_id=room.id)
    cell.append_output({"output_type": "stream", "name": "stdout", "text": "kept\n"})
    cell.release()

    await eventually(lambda: bool(moved))
    await eventually(lambda: target.exists() and "kept" in target.read_text(), timeout=10)
    assert service.store.path_of(room.id) == "test.ipynb"


async def test_the_file_is_not_read_while_it_is_written(open_room, service, monkeypatch):
    room = await open_room()
    manager = service.store.contents_manager
    get, save = manager.get, manager.save
    busy, together = [], []

    async def reads(*args, **options):
        if options.get("content") and busy:
            together.append(args)
        return await ensure_async(get(*args, **options))

    async def writes(*args):
        busy.append(True)
        # Time for the check of the file to come round.
        await asyncio.sleep(3 * service.file_poll_interval)
        answer = await ensure_async(save(*args))
        await asyncio.sleep(3 * service.file_poll_interval)
        busy.clear()
        return answer

    monkeypatch.setattr(manager, "get", reads)
    monkeypatch.setattr(manager, "save", writes)
    cell = await service.resolver.get_cell("second", document_id=room.id)
    cell.append_output({"output_type": "stream", "name": "stdout", "text": "1\n"})
    cell.release()
    await service.server.flush_room(room)

    assert not together
    assert service.store.external_merges == 0


async def test_a_cell_left_running_by_a_server_that_stopped(open_room, service):
    room = await open_room()
    model = NotebookModel(room.doc)
    for cell_id in ("first", "second"):
        model.set_execution_state(cell_id, "running")
        model.set_cell_metadata(cell_id, "jupyterlab_run_queue", {"requestId": cell_id})
    room.doc.commit()
    room_id = room.id
    assert await service.server.evict("notebook", room_id)
    service.is_active = lambda *asked: asked == ("second", room_id)

    again = NotebookModel((await service.server.open_room("notebook", room_id)).doc)

    assert again.get_execution_state("first") == "idle"
    assert "jupyterlab_run_queue" not in again.get_cell_metadata("first")
    assert again.get_execution_state("second") == "running"
    assert again.get_cell_metadata("second")["jupyterlab_run_queue"] == {"requestId": "second"}


async def test_a_failure_does_not_log_the_token(
    open_room, history, connect, jp_serverapp, monkeypatch, caplog
):
    room = await open_room()

    def fail(*args):
        raise RuntimeError

    monkeypatch.setattr(history, "receive", fail)
    page = connect(room.id)
    with pytest.raises(RoomError):
        await page.connect()
    await page.close()

    assert "A room connection failed." in caplog.text
    assert jp_serverapp.identity_provider.token not in caplog.text


@pytest.mark.parametrize("how", ["renamed", "polled"])
async def test_the_file_the_room_wrote_is_not_a_change(open_room, service, monkeypatch, how):
    """Written, and then the save failed (the file was renamed), or was looked at meanwhile.

    Taken for someone's change, it would undo what the room got since.
    """
    room = await open_room()
    manager = service.store.contents_manager
    save = manager.save
    seen, polls = [], []

    async def interrupted(model, path):
        answer = await ensure_async(save(model, path))
        if seen:
            return answer
        cell = await service.resolver.get_cell("first", document_id=room.id)
        cell.append_output({"output_type": "stream", "name": "stdout", "text": "new\n"})
        cell.release()
        seen.append(True)
        if how == "renamed":
            raise OSError
        polls.append(asyncio.ensure_future(service.store.external_change(room.id)))
        await asyncio.sleep(0.1)
        return answer

    cell = await service.resolver.get_cell("first", document_id=room.id)
    cell.clear_outputs()
    cell.release()
    monkeypatch.setattr(manager, "save", interrupted)
    # The automatic save may be the one that is interrupted.
    with contextlib.suppress(OSError):
        await service.server.flush_room(room)
    await eventually(lambda: bool(seen))
    await service.server.flush_room(room)

    assert [await poll for poll in polls] == ([] if how == "renamed" else [None])
    assert [output["text"] for output in _cells(room.doc)[1]["outputs"]] == ["new\n"]
