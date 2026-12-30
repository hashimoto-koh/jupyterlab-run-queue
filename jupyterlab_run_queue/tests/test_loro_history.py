# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The history of the Loro rooms is cut, and the pages that were away come back."""

import asyncio
import contextlib
import os
import stat

import nbformat
import pytest
from jupyter_core.utils import ensure_async
from loro_sync.client import RoomError, RoomRefused
from nbmodel import NotebookModel
from tornado.web import HTTPError

from jupyterlab_run_queue.documents import Documents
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
        assert "edits are in the notebook" in reason
        assert "copy" not in reason.lower()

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
    assert "Copy any unsaved edits" in page.last_close[1]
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


#: One knows a notebook by its path, the other by its inode, which goes with the file.
both_file_ids = pytest.mark.parametrize(
    "use_file_ids", ["ArbitraryFileIdManager", "LocalFileIdManager"], indirect=True
)
ASIDE = "test.ipynb.invalid"


@pytest.fixture
def print_and_save(service):
    async def _(room, text):
        cell = await service.resolver.get_cell("second", document_id=room.id)
        cell.append_output({"output_type": "stream", "name": "stdout", "text": f"{text}\n"})
        cell.release()
        await service.server.flush_room(room)

    return _


@pytest.fixture
def stop_clock(service, monkeypatch):
    """The clock of the place where the notebooks are may be a slow one."""

    def _():
        manager = service.store.contents_manager

        def still(call):
            async def _(*args, **options):
                return {**await ensure_async(call(*args, **options)), "last_modified": "now"}

            return _

        monkeypatch.setattr(manager, "get", still(manager.get))
        monkeypatch.setattr(manager, "save", still(manager.save))

    return _


def _other(text="somebody else"):
    cell = nbformat.v4.new_markdown_cell(text, id="other")
    return nbformat.writes(nbformat.v4.new_notebook(cells=[cell]))


async def _polls(service, times=5):
    await asyncio.sleep(times * service.file_poll_interval)


def _time(path):
    times = path.stat()
    return times.st_atime_ns, times.st_mtime_ns


@pytest.fixture
def undo(service, monkeypatch, jp_root_dir):
    """Undo the next save as Jupyter Server does, and put the former file back
    or not. With `fails` the save ends with an error, as when it is that early."""
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE

    def _(is_there, fails=False):
        manager = service.store.contents_manager
        save, saves = manager.save, []

        async def undone(*args):
            saves.append(args[1])
            if len(saves) > 1:
                return await ensure_async(save(*args))
            before, times = target.read_bytes(), _time(target)
            answer = await ensure_async(save(*args))
            target.rename(aside)
            if is_there:
                target.write_bytes(before)
                os.utime(target, ns=times)
            if fails:
                raise HTTPError(404)
            return answer

        monkeypatch.setattr(manager, "save", undone)
        return saves

    def never(*_):
        raise AssertionError("A file was renamed.")

    service.store.contents_manager.rename_file = never
    return _


@both_file_ids
@pytest.mark.parametrize("earlier", [False, True])
async def test_a_save_that_was_undone_is_done_again(
    open_room, print_and_save, service, monkeypatch, jp_root_dir, earlier
):
    """Jupyter Server puts the notebook of before back when it is read while it is written."""
    room = await open_room()
    await print_and_save(room, "before")
    manager = service.store.contents_manager
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE
    if earlier:
        aside.write_text(_other())
        os.utime(aside, (1, 1))
    write = nbformat.write
    loop = asyncio.get_running_loop()
    read = []

    def read_halfway(notebook, stream, **options):
        if not read:
            stream.write('{"cells": [')
            stream.flush()
            got = asyncio.run_coroutine_threadsafe(manager.get("test.ipynb", content=True), loop)
            read.append(got.result(10)["content"])
            stream.seek(0)
            stream.truncate()
        write(notebook, stream, **options)

    monkeypatch.setattr(nbformat, "write", read_halfway)
    await print_and_save(room, "kept")
    await eventually(lambda: "kept" in target.read_text())
    assert len(read) == 1
    assert "kept" not in str(read)
    assert service.store.undone_saves == 1
    assert service.store.external_merges == 0
    await print_and_save(room, "later")
    assert "later" in target.read_text()
    # Nothing else is left, and nothing more is written there.
    assert sorted(p.name for p in jp_root_dir.glob("test*")) == ["test.ipynb", ASIDE]
    assert "later" not in aside.read_text()


@both_file_ids
@pytest.mark.parametrize("fails", [False, True])
@pytest.mark.parametrize("is_there", [False, True])
async def test_what_comes_after_a_save_that_was_undone(
    open_room, print_and_save, service, undo, jp_serverapp, jp_root_dir, is_there, fails
):
    """Every save goes to the notebook, also when its id follows the other file."""
    room = await open_room()
    await print_and_save(room, "before")
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE
    saves = undo(is_there, fails)
    await print_and_save(room, "kept")
    await eventually(lambda: len(saves) == 2)
    await eventually(lambda: not room.canonical_dirty and "kept" in target.read_text())
    if fails:
        assert not room.canonical_dirty
    await print_and_save(room, "later")
    await _polls(service)
    assert set(saves) == {"test.ipynb"}
    assert len(saves) == 3
    assert "later" in target.read_text()
    assert "later" not in aside.read_text()
    assert service.store.external_merges == 0

    # A page that opens it finds the same notebook, and the same queue.
    documents = Documents(service._file_id_manager, lambda: jp_serverapp.session_manager)
    assert service.find_room_id("test.ipynb") == room.id
    assert documents.id_of("test.ipynb") == room.id
    assert documents.path_of(room.id) == "test.ipynb"

    # Somebody changes the notebook, not the other file.
    notebook = nbformat.read(target, 4)
    notebook.cells[0].source = "# From outside"
    nbformat.write(notebook, target)
    await eventually(lambda: "# From outside" in str(room.export_canonical()))

    # Nor is the other one read when the room is opened again.
    await service.server.flush_room(room)
    assert await service.server.evict("notebook", room.id)
    room = await service.server.open_room("notebook", room.id)
    assert "later" in str(room.export_canonical())
    await print_and_save(room, "last")
    assert "last" in target.read_text()
    assert "last" not in aside.read_text()

    # The id goes with the notebook.
    del service.contents_manager.rename_file
    await ensure_async(service.contents_manager.rename("test.ipynb", "renamed.ipynb"))
    await eventually(lambda: documents.path_of(room.id) == "renamed.ipynb")
    await print_and_save(room, "renamed")
    assert "renamed" in (jp_root_dir / "renamed.ipynb").read_text()
    assert not target.exists()


@both_file_ids
@pytest.mark.parametrize("is_same_time", [False, True])
@pytest.mark.parametrize("is_there", [False, True])
@pytest.mark.parametrize("fails", [False, True])
async def test_who_writes_the_file_before_it_is_saved_again_is_not_lost(
    open_room,
    print_and_save,
    service,
    undo,
    monkeypatch,
    jp_root_dir,
    is_there,
    is_same_time,
    fails,
):
    """Neither is what the room has: the notebook gets both."""
    room = await open_room()
    await print_and_save(room, "before")
    target = jp_root_dir / "test.ipynb"
    times = _time(target)
    notebook = nbformat.read(target, 4)
    notebook.cells.append(nbformat.v4.new_markdown_cell("somebody else", id="other"))
    take_back = service.store._take_back

    async def then(*args):
        if not await take_back(*args):
            return False
        nbformat.write(notebook, target)
        if is_same_time:
            os.utime(target, ns=times)
        return True

    monkeypatch.setattr(service.store, "_take_back", then)
    undo(is_there, fails)
    await print_and_save(room, "kept")

    def has_both():
        text = target.read_text() if target.exists() else ""
        return "kept" in text and "somebody else" in text

    await eventually(has_both)
    assert service.store.external_merges == 1
    await print_and_save(room, "later")
    assert "somebody else" in target.read_text()


@both_file_ids
async def test_who_writes_the_file_after_it_is_saved_again_is_not_lost(
    open_room, print_and_save, service, undo, jp_root_dir
):
    room = await open_room()
    await print_and_save(room, "before")
    target = jp_root_dir / "test.ipynb"
    undo(True, True)
    await print_and_save(room, "kept")
    notebook = nbformat.read(target, 4)
    notebook.cells.append(nbformat.v4.new_markdown_cell("somebody else", id="other"))
    nbformat.write(notebook, target)
    await print_and_save(room, "later")
    assert "somebody else" in target.read_text()
    assert "later" in target.read_text()


async def test_who_deletes_the_file_before_it_is_saved_again_has_the_last_word(
    open_room, print_and_save, service, undo, monkeypatch, jp_root_dir
):
    room = await open_room()
    await print_and_save(room, "before")
    target = jp_root_dir / "test.ipynb"
    take_back = service.store._take_back

    async def then(*args):
        if not await take_back(*args):
            return False
        target.unlink()
        return True

    monkeypatch.setattr(service.store, "_take_back", then)
    saves = undo(True)
    await print_and_save(room, "kept")
    await _polls(service, 8)
    assert len(saves) == 1
    assert not target.exists()


@both_file_ids
@pytest.mark.parametrize("how", ["renamed", "copied and deleted"])
async def test_a_file_that_the_user_puts_aside_later_stays_there(
    open_room, print_and_save, service, jp_root_dir, how
):
    """However late the file is looked at."""
    room = await open_room()
    service._poller.cancel()
    await print_and_save(room, "kept")
    state = service.store.states[room.id]
    state.written.at -= 60
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE
    if how == "renamed":
        target.rename(aside)
    else:
        aside.write_bytes(target.read_bytes())
        target.unlink()
    # An id that goes by the inode names no file then.
    with contextlib.suppress(ValueError):
        assert not await service.check_file(room.id)
    assert state.undone is None
    assert not target.exists()


async def test_the_first_save_of_a_room_that_was_opened_again_is_undone(
    open_room, print_and_save, service, undo, jp_root_dir
):
    """Its file was not read then."""
    room = await open_room()
    await print_and_save(room, "before")
    assert await service.server.evict("notebook", room.id)
    room = await service.server.open_room("notebook", room.id)
    undo(True)
    await print_and_save(room, "kept")
    await eventually(lambda: "kept" in (jp_root_dir / "test.ipynb").read_text())
    assert service.store.external_merges == 0


@pytest.fixture
def undone(open_room, print_and_save, service, undo):
    """A room whose save was undone, and nobody looked since."""

    async def _(is_there=True):
        room = await open_room()
        service._poller.cancel()
        await print_and_save(room, "before")
        undo(is_there)
        await print_and_save(room, "kept")
        assert service.store.undone_saves == 0
        return room

    return _


@pytest.fixture
def save_again(service):
    async def _(room):
        """What the check of the files does."""
        await service.check_file(room.id)
        room.canonical_dirty = True
        await service.server.flush_room(room)

    return _


def _edit(path, is_same_time):
    times = _time(path)
    notebook = nbformat.read(path, 4)
    notebook.cells.append(nbformat.v4.new_markdown_cell("somebody else", id="other"))
    nbformat.write(notebook, path)
    if is_same_time:
        os.utime(path, ns=times)


@both_file_ids
@pytest.mark.parametrize("is_same_time", [False, True])
@pytest.mark.parametrize("is_found", [False, True])
async def test_who_writes_the_file_after_the_save_was_undone_is_not_lost(
    undone, save_again, print_and_save, service, jp_root_dir, is_found, is_same_time
):
    """Before it is found or after; the time of the file may tell nothing of it."""
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE
    room = await undone()
    state = service.store.states[room.id]
    if is_found:
        await service.check_file(room.id)
        assert state.undone is not None
        assert state.last_modified is not None
    _edit(target, is_same_time)
    await save_again(room)
    moved = aside.read_text()
    for text in ("kept", "later"):
        if text == "later":
            await print_and_save(room, text)
        assert text in target.read_text()
        assert "somebody else" in target.read_text()
    assert service.store.external_merges == 1
    assert service.store.undone_saves == 1
    # Nothing more is written there.
    assert aside.read_text() == moved


@both_file_ids
@pytest.mark.parametrize("when", ["before it is found", "after it is found", "after it is saved"])
async def test_the_other_file_may_be_deleted(
    undone, save_again, print_and_save, service, jp_root_dir, when
):
    """What was saved comes back all the same."""
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE
    room = await undone()
    if when == "before it is found":
        aside.unlink()
    elif when == "after it is found":
        await service.check_file(room.id)
        aside.unlink()
    await save_again(room)
    if when == "after it is saved":
        aside.unlink()
    assert "kept" in target.read_text()
    assert "kept" in str(room.export_canonical())
    assert service.store.external_merges == 0
    await print_and_save(room, "later")
    assert "later" in target.read_text()
    assert service.find_room_id("test.ipynb") == room.id
    assert service.path_of(room.id) == "test.ipynb"
    assert not aside.exists()


@both_file_ids
@pytest.mark.parametrize("had", ["another notebook", "the same"])
async def test_a_file_aside_whose_time_does_not_change(
    open_room, print_and_save, save_again, service, undo, jp_root_dir, had
):
    """The clock of the place may be too coarse to tell that it was replaced."""
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE
    room = await open_room()
    service._poller.cancel()
    await print_and_save(room, "before")
    if had == "the same":
        await print_and_save(room, "kept")
        aside.write_bytes(target.read_bytes())
        (cell,) = [c for c in room.export_canonical()["cells"] if c["id"] == "second"]
        model = NotebookModel(room.doc)
        model.set_outputs("second", [o for o in cell["outputs"] if "kept" not in str(o)][:1])
        room.doc.commit()
        room.canonical_dirty = True
        await service.server.flush_room(room)
        assert "kept" not in target.read_text()
    else:
        aside.write_text(_other())
    os.utime(aside, (1, 1))
    undo(True)
    await print_and_save(room, "kept")
    os.utime(aside, (1, 1))
    await save_again(room)
    assert "kept" in target.read_text()
    assert "kept" in str(room.export_canonical())
    assert service.store.undone_saves == 1
    moved = aside.read_bytes()
    # As long as it stays there, it is not read at every save.
    read_file, read = service.store.read_file, []

    async def spy(path, *args):
        read.append(path)
        return await read_file(path, *args)

    service.store.read_file = spy
    await print_and_save(room, "later")
    assert not await service.check_file(room.id)
    assert ASIDE not in read
    assert "later" in target.read_text()
    assert aside.read_bytes() == moved


@both_file_ids
@pytest.mark.parametrize("is_same_time", [False, True])
async def test_a_copy_is_no_reason_to_undo_what_the_user_does(
    open_room, print_and_save, save_again, service, jp_root_dir, is_same_time
):
    """The file was seen in its place beside it: Jupyter Server moved nothing."""
    room = await open_room()
    service._poller.cancel()
    await print_and_save(room, "before")
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE
    before, times = target.read_bytes(), _time(target)
    await print_and_save(room, "kept")
    aside.write_bytes(target.read_bytes())
    assert not await service.check_file(room.id)
    target.write_bytes(before)
    if is_same_time:
        os.utime(target, ns=times)
    await save_again(room)
    assert "kept" not in target.read_text()
    assert "kept" in aside.read_text()
    assert service.store.undone_saves == 0
    # A save after that may be undone as any other.
    await print_and_save(room, "again")
    target.replace(aside)
    target.write_bytes(before)
    await save_again(room)
    assert "again" in target.read_text()


@both_file_ids
@pytest.mark.parametrize("is_there", [False, True])
async def test_who_opens_a_notebook_whose_save_was_undone_gets_the_same_room(
    undone, save_again, service, jp_serverapp, jp_root_dir, is_there
):
    """Even before anybody looked at the file."""
    room = await undone(is_there)
    documents = Documents(service._file_id_manager, lambda: jp_serverapp.session_manager)
    assert documents.id_of("test.ipynb") == room.id
    assert service.find_room_id("test.ipynb") == room.id
    await save_again(room)
    assert service.store.undone_saves == 1
    assert service.find_room_id("test.ipynb") == room.id
    assert "kept" in (jp_root_dir / "test.ipynb").read_text()


@both_file_ids
async def test_the_other_file_is_another_notebook(
    undone, save_again, print_and_save, service, jp_serverapp, jp_root_dir
):
    """With a room, a queue and results of its own."""
    room = await undone()
    await save_again(room)
    target, backup = jp_root_dir / "test.ipynb", jp_root_dir / "backup.ipynb"
    (jp_root_dir / ASIDE).rename(backup)
    backup.write_text(_other("independent"))
    documents = Documents(service._file_id_manager, lambda: jp_serverapp.session_manager)
    other_id = service.find_room_id("backup.ipynb")
    assert other_id != room.id
    assert documents.id_of("backup.ipynb") == other_id
    assert service.find_room_id("test.ipynb") == room.id
    assert documents.path_of(other_id) == "backup.ipynb"
    assert documents.path_of(room.id) == "test.ipynb"

    other = await service.server.open_room("notebook", other_id)
    assert other is not room
    assert "independent" in str(other.export_canonical())
    NotebookModel(other.doc).set_cell_source("other", "changed")
    other.doc.commit()
    other.canonical_dirty = True
    await service.server.flush_room(other)
    await print_and_save(room, "later")
    assert "changed" in backup.read_text()
    assert "later" not in backup.read_text()
    assert "later" in target.read_text()
    assert "changed" not in target.read_text()


@both_file_ids
async def test_a_notebook_that_the_user_puts_back_later_stays(
    open_room, print_and_save, service, jp_root_dir
):
    """With its time of then, and the one that was saved beside it."""
    room = await open_room()
    await print_and_save(room, "before")
    service._poller.cancel()
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE
    before, times = target.read_bytes(), _time(target)
    await print_and_save(room, "kept")
    service.store.states[room.id].written.at -= 60
    target.rename(aside)
    target.write_bytes(before)
    os.utime(target, ns=times)
    assert await service.check_file(room.id)
    room.canonical_dirty = True
    await service.server.flush_room(room)
    assert "kept" not in target.read_text()
    assert "kept" in aside.read_text()
    assert service.store.undone_saves == 0
    # What comes next goes there too.
    moved = aside.read_bytes()
    await print_and_save(room, "later")
    assert "later" in target.read_text()
    assert aside.read_bytes() == moved


@both_file_ids
@pytest.mark.parametrize("is_there", [False, True])
@pytest.mark.parametrize("asked", [False, True])
@pytest.mark.parametrize("interval", [0, 3600])
async def test_a_file_is_looked_at_soon_after_a_save(
    open_room,
    print_and_save,
    service,
    undo,
    monkeypatch,
    jp_root_dir,
    interval,
    asked,
    is_there,
):
    """However seldom it is otherwise, and also when somebody else found it."""
    room = await open_room()
    await print_and_save(room, "before")
    service._poller.cancel()
    service.file_poll_interval = interval
    monkeypatch.setattr("jupyterlab_run_queue.loro_service.SAVE_CHECK", 0.1)
    service._poller = asyncio.ensure_future(service._poll_files())
    undo(is_there)
    await print_and_save(room, "kept")
    if asked:
        assert service.find_room_id("test.ipynb") == room.id
        assert not await service.check_file(room.id)
        assert service.store.states[room.id].undone is not None
    target = jp_root_dir / "test.ipynb"
    await eventually(lambda: target.exists() and "kept" in target.read_text())


@both_file_ids
async def test_nobody_opens_the_notebook_twice_while_it_is_found(
    undone, save_again, service, monkeypatch, jp_root_dir
):
    """At any moment of it."""
    room = await undone()
    seen = set()

    def ask(call):
        async def _(*args):
            seen.add(service.find_room_id("test.ipynb"))
            answer = await call(*args)
            seen.add(service.find_room_id("test.ipynb"))
            return answer

        return _

    for name in ("last_modified", "read_file"):
        monkeypatch.setattr(service.store, name, ask(getattr(service.store, name)))
    await save_again(room)
    assert seen == {room.id}
    assert "kept" in (jp_root_dir / "test.ipynb").read_text()


@both_file_ids
@pytest.mark.parametrize("opened", [False, True])
async def test_another_notebook_that_is_renamed_to_an_empty_place_keeps_its_room(
    undone, save_again, service, write_notebook, jp_root_dir, opened
):
    """The room of the one that was there has no file, and writes none."""
    room = await undone(False)
    # A copy has the same cells.
    source = nbformat.reads((jp_root_dir / ASIDE).read_text(), 4)
    source.cells[0].source = "independent"
    write_notebook(source, "other.ipynb")
    if opened:
        other = await service.server.open_room("notebook", service.find_room_id("other.ipynb"))
    await service.check_file(room.id)
    assert service.store.states[room.id].undone is not None
    del service.contents_manager.rename_file
    await ensure_async(service.contents_manager.rename("other.ipynb", "test.ipynb"))
    await eventually(lambda: service.path_of(room.id) is None)
    if not opened:
        other = await service.server.open_room("notebook", service.find_room_id("test.ipynb"))
    assert service.path_of(other.id) == "test.ipynb"
    assert other.id != room.id
    assert service.find_room_id("test.ipynb") == other.id
    service.server.writer(room).model.set_cell_source("first", "next")
    room.doc.commit()
    with contextlib.suppress(ValueError):
        await save_again(room)
    target = jp_root_dir / "test.ipynb"
    assert "next" not in target.read_text()
    service.server.writer(other).model.set_cell_source("first", "changed")
    other.doc.commit()
    other.canonical_dirty = True
    await service.server.flush_room(other)
    assert "changed" in target.read_text()
    assert not (jp_root_dir / "other.ipynb").exists()


async def test_a_notebook_that_is_renamed_so_in_jupyter_stays_so(
    open_room, print_and_save, service, jp_root_dir
):
    room = await open_room()
    await print_and_save(room, "kept")
    await ensure_async(service.contents_manager.rename("test.ipynb", ASIDE))
    await eventually(lambda: service.path_of(room.id) == ASIDE)
    await _polls(service)
    assert not (jp_root_dir / "test.ipynb").exists()
    assert service.store.undone_saves == 0


@both_file_ids
@pytest.mark.parametrize("is_still", [False, True])
@pytest.mark.parametrize("what", ["edited", "replaced", "deleted", "deleted, one aside before"])
async def test_what_somebody_did_to_a_file_that_was_saved_stays(
    open_room, print_and_save, stop_clock, service, jp_root_dir, what, is_still
):
    """Whether the time of the file tells of it or not."""
    room = await open_room()
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE
    if "aside" in what:
        aside.write_text(_other("of another time"))
    if is_still:
        stop_clock()
    save = service.store.contents_manager.save

    async def then(*args):
        answer = await ensure_async(save(*args))
        if what == "edited":
            target.write_text(_other())
        elif what == "replaced":
            target.rename(jp_root_dir / "renamed.ipynb")
            target.write_text(_other())
        else:
            target.unlink()
        return answer

    service.store.contents_manager.save = then
    try:
        await print_and_save(room, "kept")
    finally:
        service.store.contents_manager.save = save
    # At once: what the room merges from the file later is another matter.
    if "deleted" in what:
        assert not target.exists()
        await _polls(service)
        assert not target.exists()
    else:
        assert target.read_text() == _other()
    if what == "replaced":
        assert "kept" in (jp_root_dir / "renamed.ipynb").read_text()
    assert service.store.undone_saves == 0
    assert aside.exists() == ("aside" in what)


@pytest.mark.parametrize("is_saved", [False, True])
async def test_a_file_that_is_deleted_does_not_come_back_for_one_aside(
    open_room, print_and_save, service, jp_root_dir, is_saved
):
    """Even one with the same content and the same time."""
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE
    room = await open_room()
    if is_saved:
        await print_and_save(room, "kept")
    before = target.stat()
    aside.write_bytes(target.read_bytes())
    os.utime(aside, ns=(before.st_atime_ns, before.st_mtime_ns))
    if is_saved:
        # It is there before the last save.
        await print_and_save(room, "later")
    target.unlink()
    await _polls(service)
    assert not target.exists()
    assert aside.exists()
    assert service.store.undone_saves == 0


async def test_a_place_that_changes_what_is_saved(
    open_room, print_and_save, stop_clock, service, monkeypatch, jp_root_dir
):
    """It is saved once, and is not a problem, although the time tells nothing."""
    room = await open_room()
    stop_clock()
    manager = service.store.contents_manager
    save, saves = manager.save, []

    async def changed(model, path):
        saves.append(path)
        content = {**model["content"], "metadata": {**model["content"]["metadata"], "by": "it"}}
        return await ensure_async(save({**model, "content": content}, path))

    monkeypatch.setattr(manager, "save", changed)
    for count in (1, 2):
        await print_and_save(room, f"turn {count}")
        assert not room.canonical_dirty
        assert len(saves) == count
    assert "turn 2" in (jp_root_dir / "test.ipynb").read_text()
    assert service.store.undone_saves == 0


async def test_a_file_whose_time_does_not_change_is_saved_once(open_room, service, monkeypatch):
    """The clock of the place where the notebooks are may be a slow one."""
    room = await open_room()
    manager = service.store.contents_manager
    get, save = manager.get, manager.save
    saves = []

    async def slow_clock(call, *args, **options):
        return {**await ensure_async(call(*args, **options)), "last_modified": "now"}

    async def counted(*args):
        saves.append(True)
        return await slow_clock(save, *args)

    monkeypatch.setattr(manager, "get", lambda *a, **o: slow_clock(get, *a, **o))
    monkeypatch.setattr(manager, "save", counted)
    for count in (1, 2, 3):
        cell = await service.resolver.get_cell("second", document_id=room.id)
        cell.set_execution_count(count)
        cell.release()
        await service.server.flush_room(room)
        assert not room.canonical_dirty
        assert len(saves) == count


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


@both_file_ids
@pytest.mark.parametrize("restored", ["missing", "unchanged", "edited"])
async def test_an_aside_replaced_at_the_same_size_and_time(
    open_room, service, jp_root_dir, restored
):
    target, aside = jp_root_dir / "test.ipynb", jp_root_dir / ASIDE
    room = await open_room()
    service._poller.cancel()
    writer = service.server.writer(room)

    async def save(text):
        with writer.transaction():
            writer.model.set_outputs(
                "second", [{"output_type": "stream", "name": "stdout", "text": text}]
            )
        room.canonical_dirty = True
        await service.server.flush_room(room)

    await save("four")
    before, times = target.read_bytes(), _time(target)
    aside.write_bytes(before)
    os.utime(aside, (1, 1))
    await save("ours")
    assert target.stat().st_size == aside.stat().st_size
    target.replace(aside)
    os.utime(aside, (1, 1))
    if restored != "missing":
        target.write_bytes(before)
        os.utime(target, ns=times)
        if restored == "edited":
            _edit(target, False)
    await service.check_file(room.id)
    assert service.store.undone_saves == 1
    room.canonical_dirty = True
    await service.server.flush_room(room)
    assert "ours" in target.read_text()
    assert "ours" in str(room.export_canonical())
    if restored == "edited":
        assert "somebody else" in target.read_text()


@both_file_ids
@pytest.mark.parametrize("failure", ["locked", "read only"])
async def test_a_rename_with_an_unwritable_index_stops_the_old_room(
    open_room, service, jp_root_dir, write_notebook, failure
):
    import sqlite3

    room = await open_room()
    service._poller.cancel()
    manager = service.contents_manager
    ids = service._file_id_manager()
    target = jp_root_dir / "test.ipynb"
    source = nbformat.read(target, 4)
    source.cells[1].source = "independent"
    write_notebook(source, "other.ipynb")
    other = service.find_room_id("other.ipynb")
    target.unlink()
    lock = sqlite3.connect(ids._database)
    try:
        if failure == "locked":
            lock.execute("BEGIN IMMEDIATE")
        else:
            ids._own.con.execute("PRAGMA query_only = ON")
        await ensure_async(manager.rename("other.ipynb", "test.ipynb"))
        assert service.path_of(room.id) is None
        assert service.find_room_id("test.ipynb") is None
        writer = service.server.writer(room)
        with writer.transaction():
            writer.model.set_cell_source("first", "from old room")
        room.canonical_dirty = True
        with contextlib.suppress(ValueError):
            await service.server.flush_room(room)
        assert nbformat.read(target, 4).cells[1].source == "independent"
    finally:
        lock.close()
        ids._own.con.execute("PRAGMA query_only = OFF")
    assert service.path_of(room.id) is None
    assert service.find_room_id("test.ipynb") == other


def _last_edit(room):
    from loro import ID

    peer = room.doc.peer_id
    return ID(peer, room.doc.oplog_vv.get_last(peer))


@pytest.mark.parametrize("failure", ["before", "after", "full", "stamp"])
async def test_notebook_saves_without_the_room_cache(
    open_room, service, jp_root_dir, monkeypatch, failure
):
    import errno

    store = service.store
    write = store._write
    target = jp_root_dir / "test.ipynb"

    def blocked(path, data):
        if failure == "full":
            raise OSError(errno.ENOSPC, "disk full")
        if failure != "stamp" or path.suffix == ".json":
            raise PermissionError
        write(path, data)

    if failure == "before":
        monkeypatch.setattr(store, "_write", blocked)
    room = await open_room()
    if failure != "before":
        await service.server.flush_room(room)
        monkeypatch.setattr(store, "_write", blocked)
    writer = service.server.writer(room)
    with writer.transaction():
        writer.model.set_cell_source("second", "edited")
    cell = await service.resolver.get_cell("second", document_id=room.id)
    cell.append_output({"output_type": "stream", "name": "stdout", "text": "kept\n"})
    cell.release()
    await eventually(lambda: room.id in store.pending_snapshots and not room.canonical_dirty)
    assert nbformat.read(target, 4).cells[2].source == "edited"
    assert nbformat.read(target, 4).cells[2].outputs[0].text == "kept\n"
    with writer.transaction():
        writer.model.set_cell_source("second", "manual")
    await service.save_room(target.name, room.id, [_last_edit(room)])
    assert nbformat.read(target, 4).cells[2].source == "manual"
    assert room.id in store.pending_snapshots
    monkeypatch.setattr(store, "_write", write)
    await eventually(lambda: not room.dirty and room.id not in store.pending_snapshots, timeout=10)
    await service.server.flush_room(room)
    assert store._file(room.id, ".loro").is_file()
    assert (await store._read_stamp(room.id))["last_modified"] == await store.last_modified(
        target.name
    )


async def test_save_waits_for_the_edit_and_reports_a_failed_notebook_write(
    open_room, service, jp_root_dir, monkeypatch
):
    from loro import ID

    room = await open_room()
    writer = service.server.writer(room)
    with writer.transaction():
        writer.model.set_cell_source("second", "before")
    peer = room.doc.peer_id
    want = ID(peer, room.doc.oplog_vv.get_last(peer) + 1)
    task = asyncio.create_task(service.save_room("test.ipynb", room.id, [want]))
    await asyncio.sleep(0)
    assert not task.done()
    with writer.transaction():
        writer.model.set_cell_source("second", "received")
    await task
    target = jp_root_dir / "test.ipynb"
    assert nbformat.read(target, 4).cells[2].source == "received"

    def fail(*args, **kwargs):
        raise PermissionError

    with writer.transaction():
        writer.model.set_cell_source("second", "later")
    with monkeypatch.context() as patch:
        patch.setattr(service.contents_manager, "save", fail)
        with pytest.raises(PermissionError):
            await service.save_room(target.name, room.id, [_last_edit(room)])
        assert room.canonical_dirty
    await service.save_room(target.name, room.id, [_last_edit(room)])
    assert nbformat.read(target, 4).cells[2].source == "later"


async def test_cold_room_retries_a_busy_index(service, write_notebook, monkeypatch):
    import sqlite3

    from jupyterlab_run_queue.file_ids import IndexUnavailableError

    write_notebook(_notebook())
    key = service.find_room_id("test.ipynb")
    ids = service._file_id_manager()
    resolve = ids.require_path
    busy = asyncio.Event()

    def lookup(room_id):
        try:
            return resolve(room_id)
        except IndexUnavailableError:
            busy.set()
            raise

    monkeypatch.setattr(ids, "require_path", lookup)
    lock = sqlite3.connect(ids._database)
    try:
        lock.execute("BEGIN EXCLUSIVE")
        opening = asyncio.create_task(service.server.open_room("notebook", key))
        await asyncio.wait_for(busy.wait(), 3)
        assert not opening.done()
    finally:
        lock.close()
    room = await opening
    assert room.id == key
    assert _cells(room.doc)[2]["source"] == "b = 2"


async def test_shutdown_keeps_edits_and_outputs_when_snapshots_are_unwritable(
    open_room, service, jp_root_dir, monkeypatch
):
    def fail(*args):
        raise PermissionError

    monkeypatch.setattr(service.store, "_write", fail)
    room = await open_room()
    writer = service.server.writer(room)
    with writer.transaction():
        writer.model.set_cell_source("second", "shutdown")
    cell = await service.resolver.get_cell("second", document_id=room.id)
    cell.append_output({"output_type": "stream", "name": "stdout", "text": "saved\n"})
    cell.release()
    await service.stop()
    saved = nbformat.read(jp_root_dir / "test.ipynb", 4).cells[2]
    assert saved.source == "shutdown"
    assert saved.outputs[0].text == "saved\n"


async def _join(server, room, version):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from loro_sync.protocol import SYNC_REQUEST

    handler = SimpleNamespace(
        current_user="user", authorizer=SimpleNamespace(is_authorized=lambda *_: True)
    )
    send, close = AsyncMock(), AsyncMock()
    connection = await server.connect("notebook", room.id, None, send, close, context=handler)
    server.receive(connection, bytes([SYNC_REQUEST]) + version)
    return connection, send, close


@pytest.mark.parametrize("stale", [False, True])
async def test_reconnect_after_snapshot_failure(
    open_room, service, jp_root_dir, monkeypatch, stale
):
    from loro_sync.protocol import UPDATE

    from jupyterlab_run_queue.loro_service import LoroRoomService
    from loro import ExportMode, LoroDoc

    def fail(*args):
        raise PermissionError

    server = service.server
    if not stale:
        monkeypatch.setattr(service.store, "_write", fail)
    room = await open_room()
    await server.flush_room(room)
    monkeypatch.setattr(service.store, "_write", fail)
    page = LoroDoc()
    page.import_(room.snapshot())
    connection, _, _ = await _join(server, room, page.oplog_vv.encode())
    assert connection.synced
    model = NotebookModel(page)
    model.set_cell_source("second", "b = 2 + 41")
    model.insert_cell(1, "extra", cell_id="extra")
    page.commit()
    update = bytes([UPDATE]) + page.export(ExportMode.Updates(room.doc.oplog_vv))
    server.receive(connection, update)
    await server.flush_room(room)
    cell = await service.resolver.get_cell("second", document_id=room.id)
    cell.append_output({"output_type": "stream", "name": "stdout", "text": "once\n"})
    cell.release()
    await server.flush_room(room)
    page.import_(room.snapshot())
    version = page.oplog_vv.encode()
    await server.disconnect(connection)

    def check(cells):
        assert [cell["id"] for cell in cells] == ["title", "extra", "first", "second"]
        assert cells[-1]["source"] == "b = 2 + 41"
        assert [output["text"] for output in cells[-1]["outputs"]] == ["once\n"]

    check(nbformat.read(jp_root_dir / "test.ipynb", 4).cells)
    assert not await server.evict("notebook", room.id)
    assert await server.open_room("notebook", room.id) is room
    connection, _, _ = await _join(server, room, version)
    assert connection.synced
    await server.disconnect(connection)
    await service.stop()
    assert room.closed
    restarted = LoroRoomService(
        service.contents_manager, service._file_id_manager, str(service.store.snapshot_dir)
    )
    server = restarted.server
    try:
        # The boundary must survive another eviction, even after storage recovers.
        for _ in range(2):
            rebuilt = await server.open_room("notebook", room.id)
            connection, _, close = await _join(server, rebuilt, version)
            assert connection.closed
            server.receive(connection, update)
            await connection._finish()
            assert close.await_args.args[0] == 4003
            assert "unsaved edits" in close.await_args.args[1]
            check(_cells(rebuilt.doc))
            assert await server.evict("notebook", room.id)
            check(nbformat.read(jp_root_dir / "test.ipynb", 4).cells)
    finally:
        await restarted.stop()


async def test_reopen_remembers_own_save_and_accepts_offline_edits(open_room, service):
    from loro import LoroDoc

    room = await open_room()
    server = service.server
    writer = server.writer(room)
    with writer.transaction():
        writer.model.set_cell_source("second", "saved")
    await server.flush_room(room)
    saved = service.store.states[room.id].saved_at
    assert saved
    page = LoroDoc()
    page.import_(room.snapshot())
    NotebookModel(page).set_cell_source("second", "offline")
    page.commit()
    assert await server.evict("notebook", room.id)
    reopened = await server.open_room("notebook", room.id)
    assert service.store.states[room.id].saved_at == saved
    connection, _, _ = await _join(server, reopened, page.oplog_vv.encode())
    assert connection.synced
    await server.disconnect(connection)


async def test_external_change_and_unknown_offline_edits_require_a_copy(
    open_room, service, write_notebook
):
    from loro import LoroDoc

    server = service.server
    room = await open_room()
    await server.flush_room(room)
    page = LoroDoc()
    page.import_(room.snapshot())
    before = page.oplog_vv.encode()
    NotebookModel(page).set_cell_source("second", "offline")
    page.commit()
    assert await server.evict("notebook", room.id)

    changed = _notebook()
    changed.cells[0].source = "# Changed outside the room"
    path = write_notebook(changed)
    modified = path.stat().st_mtime + 2
    os.utime(path, (modified, modified))
    reopened = await server.open_room("notebook", room.id)
    # A page that is only behind can still catch up.
    behind, _, _ = await _join(server, reopened, before)
    assert behind.synced
    try:
        connection, _, close = await _join(server, reopened, page.oplog_vv.encode())
        assert connection.closed
        await connection._finish()
        assert close.await_args.args[0] == 4003
        assert "Copy any unsaved edits" in close.await_args.args[1]
        assert _cells(page)[2]["source"] == "offline"
        assert _cells(reopened.doc)[0]["source"] == changed.cells[0].source
        assert _cells(reopened.doc)[2]["source"] == changed.cells[2].source
    finally:
        await server.disconnect(behind)


async def test_repeated_save_failures_warn_once_until_recovery(open_room, service, monkeypatch):
    from loro_sync.protocol import encode_error

    def fail(*args, **kwargs):
        raise PermissionError

    server = service.server
    room = await open_room()
    await server.flush_room(room)
    # Let the initial idle save finish before counting the failed writes.
    await asyncio.gather(*server._tasks)
    connection, send, _ = await _join(server, room, b"")
    warning = encode_error("notebook_save_failed")
    for count in (1, 2):
        writer = server.writer(room)
        with writer.transaction():
            writer.model.set_cell_source("second", str(count))
        with monkeypatch.context() as patch:
            patch.setattr(service.contents_manager, "save", fail)
            for attempt in range(3):
                with pytest.raises(PermissionError):
                    await server.flush_room(room)
                await asyncio.sleep(0)
                assert sum(c.args == (warning,) for c in send.await_args_list) == (
                    count if attempt else count - 1
                )
        await server.flush_room(room)
        assert connection.synced
    await server.disconnect(connection)
