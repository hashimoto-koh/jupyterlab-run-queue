# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""A notebook is known by its path, and by a rename made in Jupyter."""

import os
import shutil

import pytest
from jupyter_server_fileid.manager import ArbitraryFileIdManager, LocalFileIdManager

from jupyterlab_run_queue.file_ids import FileIds, index_notebook


@pytest.fixture(params=[ArbitraryFileIdManager, LocalFileIdManager])
def server_ids(request, tmp_path):
    root = tmp_path / "root"
    root.mkdir()
    for name in "ab":
        (root / name).write_text(name)
    return request.param(root_dir=str(root), db_path=":memory:")


@pytest.fixture
def ids(server_ids, tmp_path):
    return FileIds(lambda: server_ids, tmp_path / "data" / "file_ids.db")


@pytest.fixture(params=["first", "last", "only"])
def rename(request, server_ids, ids, tmp_path):
    """Rename a file as Jupyter does, which both managers hear of in any order."""

    async def _(source, path):
        os.rename(tmp_path / "root" / source, tmp_path / "root" / path)
        data = {"action": "rename", "source_path": source, "path": path}

        def server():
            try:
                server_ids.get_handlers_by_action()["rename"](data)
            except Exception as error:
                # It does not expect the path to have an id.
                assert "UNIQUE" in str(error)

        if request.param == "first":
            server()
        ids.follow("", data)
        if request.param == "last":
            server()

    return _


def check(ids, **notebooks):
    """Every path has one id, which leads back to it."""
    for path, file_id in notebooks.items():
        assert ids().index(path) == file_id
        assert ids().get_path(file_id) == path
    assert len(set(notebooks.values())) == len(notebooks)


def test_the_id_stays_with_the_place(ids, server_ids, tmp_path):
    """Jupyter Server moves a file aside, and tells nobody."""
    root = tmp_path / "root"
    a = ids().index("a")
    os.rename(root / "a", root / "a.invalid")
    # Nobody has to know that there is no file for a while.
    check(ids, a=a)
    aside = ids().index("a.invalid")
    (root / "a").write_text("a")
    check(ids, a=a, **{"a.invalid": aside})
    # The next server finds the same.
    check(FileIds(lambda: server_ids, ids._database), a=a, **{"a.invalid": aside})


async def test_the_id_goes_with_a_rename(ids, rename):
    a, b = ids().index("a"), ids().index("b")
    await rename("a", "c")
    check(ids, b=b, c=a)
    assert ids().index("a") not in (a, b)


async def test_a_notebook_that_comes_to_an_empty_place_keeps_its_id(ids, rename, tmp_path):
    """The one that was there has no file any more, rather than that of another one."""
    a, b = ids().index("a"), ids().index("b")
    (tmp_path / "root" / "a").unlink()
    await rename("b", "a")
    check(ids, a=b)
    assert ids().get_path(a) is None


@pytest.mark.parametrize("folder", ["x", "x/y", "x/y/z"])
@pytest.mark.parametrize("was_there", [False, True])
async def test_the_id_goes_with_a_folder(ids, rename, tmp_path, folder, was_there):
    root = tmp_path / "root"
    (root / "x/y/z").mkdir(parents=True)
    (root / "x/y/z/a").write_text("a")
    a = index_notebook(ids(), "x/y/z/a")
    if was_there:
        # Another folder had that name, and Jupyter was not told that it went.
        (root / "new/y/z").mkdir(parents=True)
        (root / "new/y/z/a").write_text("another")
        index_notebook(ids(), "new/y/z/a")
        shutil.rmtree(root / "new")
    await rename(folder, "new")
    path = "x/y/z/a".replace(folder, "new", 1)
    assert (root / path).exists()
    assert index_notebook(ids(), path) == a
    assert ids().get_path(a) == path


def test_what_the_managers_do_not_have_is_no_problem(ids, tmp_path):
    for data in (
        {"action": "rename", "source_path": "x", "path": "y"},
        {"action": "delete", "path": "x"},
        {"action": "copy", "source_path": "a", "path": "c"},
        {"action": "save", "path": "a"},
        {"action": "get", "path": "a"},
    ):
        ids.follow("", data)


def test_a_deleted_notebook_has_no_id(ids, server_ids):
    a = ids().index("a")
    data = {"action": "delete", "path": "a"}
    server_ids.get_handlers_by_action()["delete"](data)
    ids.follow("", data)
    assert ids().get_path(a) is None
    assert ids().index("a") != a


def test_without_a_place_to_keep_them(server_ids, tmp_path):
    (tmp_path / "file").write_text("")
    ids = FileIds(lambda: server_ids, tmp_path / "file" / "file_ids.db")
    check(ids, a=ids().index("a"))


def test_a_server_without_file_ids(tmp_path):
    ids = FileIds(lambda: None, tmp_path / "file_ids.db")
    assert ids() is None
    ids.follow("", {"action": "delete", "path": "a"})
    assert not ids._database.exists()


async def test_an_unindexed_source_does_not_inherit_the_destination(ids, rename, tmp_path):
    old = ids().index("a")
    (tmp_path / "root" / "a").unlink()
    assert ids().get_id("b") is None
    await rename("b", "a")
    assert ids().get_path(old) is None
    new = ids().index("a")
    assert new != old
    check(ids, a=new)


async def test_a_folder_is_a_literal_prefix(ids, rename, tmp_path):
    root = tmp_path / "root"
    for folder in ("run[1]", "run1", "run[1]b"):
        (root / folder).mkdir()
        (root / folder / "x").write_text("x")
    paths = ["run[1]/x", "run1/x", "run[1]b/x"]
    a, b, c = [index_notebook(ids(), path) for path in paths]
    await rename("run[1]", "work")
    check(ids, **{"work/x": a, "run1/x": b, "run[1]b/x": c})


def test_previous_path_ids_are_imported_only_once(tmp_path):
    server_ids = ArbitraryFileIdManager(root_dir=str(tmp_path), db_path=":memory:")
    ids = FileIds(lambda: server_ids, tmp_path / "file_ids.db")
    old = server_ids.index("a")
    alias = server_ids.index("./a")
    assert ids().index("a") == old
    assert ids().get_path(alias) is None
    ids.follow("", {"action": "delete", "path": "a"})
    again = FileIds(lambda: server_ids, ids._database)
    assert again().get_path(old) is None
    assert again().index("a") != old


async def test_spellings_of_a_path_share_one_live_room(ids, tmp_path):
    import nbformat
    from jupyter_server.services.contents.filemanager import AsyncFileContentsManager

    from jupyterlab_run_queue.documents import Documents
    from jupyterlab_run_queue.loro_service import LoroRoomService, path_room_id

    root = tmp_path / "root"
    (root / "work").mkdir()
    nbformat.write(nbformat.v4.new_notebook(), root / "work/x.ipynb")
    manager = AsyncFileContentsManager(root_dir=str(root))
    service = LoroRoomService(manager, ids, str(tmp_path / "cache"))
    docs = Documents(ids, lambda: None)
    try:
        path = "work/x.ipynb"
        key = docs.id_of(path)
        room = await service.server.open_room("notebook", key)
        for alias in ("work//x.ipynb", "work/./x.ipynb", "./work/x.ipynb"):
            assert await manager.file_exists(alias)
            assert docs.id_of(alias) == service.find_room_id(alias) == key
            assert await service.server.open_room("notebook", service.find_room_id(alias)) is room
        assert service.path_of(path_room_id(path)) is None
        assert service.find_room_id("work/../work/x.ipynb") is None
        ids.follow("", {"action": "rename", "source_path": "./work", "path": "./y"})
        assert service.path_of(key) == "y/x.ipynb"
    finally:
        await service.stop()


@pytest.mark.parametrize("failure", ["locked", "read only"])
def test_pending_folder_renames_block_both_paths_until_they_commit(ids, failure):
    import sqlite3

    manager = ids()
    old, moved, safe = (manager.index(name) for name in ("a/x", "b/x", "c/x"))
    lock = sqlite3.connect(ids._database)
    try:
        if failure == "locked":
            lock.execute("BEGIN IMMEDIATE")
        else:
            ids._own.con.execute("PRAGMA query_only = ON")
        for source, target in (("b", "a"), ("a", "next")):
            change = {"action": "rename", "source_path": source, "path": target}
            assert ids.follow("", change) is change
        assert manager.get_path(old) is None
        assert manager.get_path(moved) is None
        for path in ("a/x", "b/x", "next/x"):
            assert manager.index(path) is None
            assert manager.get_id(path) is None
        assert manager.get_path(safe) == "c/x"
        assert manager.index("c/x") == safe
    finally:
        lock.close()
        ids._own.con.execute("PRAGMA query_only = OFF")
    assert manager.get_path(moved) == "next/x"
    assert manager.get_path(old) is None
    assert manager.index("next/x") == moved
    assert manager.index("a/x") not in (old, moved)


def test_an_import_that_was_locked_is_retried_on_disk(tmp_path):
    import sqlite3

    database = tmp_path / "server.db"
    server = ArbitraryFileIdManager(root_dir=str(tmp_path), db_path=str(database))
    previous = server.index("a")
    ids = FileIds(lambda: server, tmp_path / "rooms.db")
    wait = server.con.execute("PRAGMA busy_timeout").fetchone()
    lock = sqlite3.connect(database)
    try:
        lock.execute("BEGIN EXCLUSIVE")
        assert ids().index("a") is None
        assert ids().get_path(previous) is None
        assert server.con.execute("PRAGMA busy_timeout").fetchone() == wait
    finally:
        lock.close()
    assert ids().index("a") == previous
    assert FileIds(lambda: server, ids._database)().get_path(previous) == "a"


@pytest.mark.parametrize("failure", ["corrupt", "unwritable", "cannot open"])
async def test_unusable_file_ids_allow_a_fresh_room_and_execution(server_ids, tmp_path, failure):
    import nbformat
    from jupyter_server.services.contents.filemanager import AsyncFileContentsManager

    from jupyterlab_run_queue.documents import Documents
    from jupyterlab_run_queue.loro_service import LoroRoomService

    class Sessions:
        def list_sessions(self):
            return [{"path": "x.ipynb", "kernel": {"id": "k"}}]

    root = tmp_path / "root"
    nbformat.write(nbformat.v4.new_notebook(), root / "x.ipynb")
    ids = FileIds(lambda: server_ids, tmp_path / "index" / "file_ids.db")
    if failure == "corrupt":
        ids._database.parent.mkdir()
        ids._database.write_bytes(b"not a database")
    elif failure == "cannot open":
        ids._database.mkdir(parents=True)
    else:
        # Even root cannot create a database below a regular file.
        ids._database.parent.write_bytes(b"blocked")
    manager = AsyncFileContentsManager(root_dir=str(root))
    service = LoroRoomService(manager, ids, str(tmp_path / "s"))
    docs = Documents(ids, Sessions)
    try:
        key, file_id = service.room_id_for("x.ipynb")
        assert key == file_id == docs.id_of("x.ipynb")
        assert await service.server.open_room("notebook", key)
        assert await docs.runs_on(key, "k")
        assert ids._own.con.execute("PRAGMA database_list").fetchone()[2] == ""
    finally:
        await service.stop()
    if failure == "corrupt":
        assert ids._database.read_bytes() == b"not a database"
        ids._database.unlink()
    elif failure == "cannot open":
        ids._database.rmdir()
    else:
        ids._database.parent.unlink()
    after = FileIds(ids._manager, ids._database)
    assert after().index("x.ipynb") != key
    assert after().get_path(key) is None
    assert ids._database.exists()


@pytest.mark.parametrize("first", [True, False])
async def test_a_busy_index_is_retryable_and_preserves_ids(ids, first):
    import sqlite3
    import time

    from jupyterlab_run_queue.documents import Documents
    from jupyterlab_run_queue.file_ids import IndexUnavailableError

    class Sessions:
        def list_sessions(self):
            return [{"path": "a", "kernel": {"id": "k"}}]

    key = ids().index("a")
    if first:
        ids = FileIds(ids._manager, ids._database)
    docs = Documents(ids, Sessions)
    lock = sqlite3.connect(ids._database)
    try:
        lock.execute("BEGIN EXCLUSIVE")
        start = time.monotonic()
        with pytest.raises(IndexUnavailableError) as caught:
            docs.id_of("a")
        assert caught.value.status == 503
        with pytest.raises(IndexUnavailableError):
            await docs.runs_on(key, "k")
        assert time.monotonic() - start < 2
    finally:
        lock.close()
    assert docs.id_of("a") == key
    assert await docs.runs_on(key, "k")


def test_existing_read_only_index_is_left_intact(ids, monkeypatch):
    import sqlite3

    old = ids().index("a")
    connect = sqlite3.connect

    def read_only(database, **options):
        if database == str(ids._database):
            return connect(ids._database.as_uri() + "?mode=ro", uri=True, **options)
        return connect(database, **options)

    monkeypatch.setattr(sqlite3, "connect", read_only)
    after = FileIds(ids._manager, ids._database)
    key = after().index("a")
    assert key and key != old
    assert after().get_path(old) is None
    assert after().index("b")
    assert ids().get_path(old) == "a"


def test_a_damaged_leaf_page_uses_temporary_ids(ids):
    import sqlite3

    ids().index("initial")
    con = ids._own.con
    with con:
        con.executemany(
            "INSERT INTO Files(id, path) VALUES (?, ?)",
            [(str(i), "/file-" + str(i)) for i in range(1500)],
        )
    page = con.execute(
        "SELECT pageno FROM dbstat WHERE name = 'Files' AND pagetype = 'leaf' LIMIT 1"
    ).fetchone()[0]
    size = con.execute("PRAGMA page_size").fetchone()[0]
    con.close()
    with ids._database.open("r+b") as file:
        file.seek((page - 1) * size)
        file.write(bytes(size))
    before = ids._database.read_bytes()
    check = sqlite3.connect(ids._database)
    try:
        check.execute("SELECT id, path FROM Files LIMIT 0")
    finally:
        check.close()
    fresh = FileIds(ids._manager, ids._database)
    key = fresh().index("new")
    assert key and fresh().get_path(key) == "new"
    assert fresh._own.con.execute("PRAGMA database_list").fetchone()[2] == ""
    assert ids._database.read_bytes() == before


def test_mismatched_index_uses_temporary_ids(ids):
    import sqlite3

    ids().index("unique-name")
    ids._own.con.close()
    # Change only one copy of the path, leaving each B-tree well formed.
    original = ids._database.read_bytes()
    assert original.count(b"unique-name") == 2
    damaged = original.replace(b"unique-name", b"unique-namE", 1)
    ids._database.write_bytes(damaged)
    check = sqlite3.connect(ids._database)
    try:
        assert check.execute("PRAGMA quick_check").fetchone() == ("ok",)
        assert check.execute("PRAGMA integrity_check").fetchone() != ("ok",)
    finally:
        check.close()
    fresh = FileIds(ids._manager, ids._database)
    assert fresh().index("new")
    assert fresh._own.con.execute("PRAGMA database_list").fetchone()[2] == ""
    assert ids._database.read_bytes() == damaged
