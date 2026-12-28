"""Verify file identity across real Jupyter contents operations on temporary files."""

from __future__ import annotations

import asyncio
import json
import secrets
import sys
import tempfile
from pathlib import Path

import nbformat
from jupyter_server.services.contents.filemanager import FileContentsManager
from jupyter_server_fileid.extension import FileIdExtension
from jupyter_server_fileid.manager import ArbitraryFileIdManager, LocalFileIdManager
from nbformat.sign import NotebookNotary


async def inspect_manager(root, cls):
    folder = root / "notebooks"
    folder.mkdir()
    contents = FileContentsManager(
        root_dir=str(folder),
        delete_to_trash=False,
        notary=NotebookNotary(
            data_dir=str(root), db_file=":memory:", secret=secrets.token_bytes(32)
        ),
    )
    manager = cls(root_dir=str(folder), db_path=str(root / "ids.sqlite"))
    extension = FileIdExtension(file_id_manager=manager)
    extension.settings["event_logger"] = contents.event_logger
    extension.initialize_event_listeners()

    async def flush():
        for result in await contents.event_logger.gather_listeners():
            if isinstance(result, BaseException):
                raise result

    def save(path, source):
        cell = nbformat.v4.new_code_cell(id="shared", source=source)
        notebook = nbformat.v4.new_notebook(cells=[cell])
        contents.save(dict(type="notebook", content=notebook), path)

    original = "first.ipynb"
    renamed = "second.ipynb"
    copied = "copy.ipynb"
    save(original, "1")
    await flush()
    uid = manager.index(original)
    assert uid and manager.get_path(uid) == original
    save(original, "2")
    await flush()
    saved = manager.index(original)
    contents.rename(original, renamed)
    # The default path index can lag the filesystem until its listener runs.
    # LocalFileIdManager.get_path itself performs synchronization, so do not
    # call it here while testing the separate event-driven path.
    stale = manager.get_path(saved) == original if cls is ArbitraryFileIdManager else None
    await flush()
    moved = manager.index(renamed)
    assert moved and manager.get_path(moved) == renamed
    contents.copy(renamed, copied)
    await flush()
    copy_id = manager.index(copied)
    assert copy_id and copy_id != moved
    assert contents.get(copied)["content"]["cells"][0]["id"] == "shared"
    await flush()
    contents.delete(copied)
    await flush()
    save(copied, "3")
    await flush()
    recreated = manager.index(copied)
    assert recreated and recreated != copy_id

    # An independent writer atomically replaces the path, without a contents event.
    replacement = root / "replacement.ipynb"
    nbformat.write(
        nbformat.v4.new_notebook(cells=[nbformat.v4.new_code_cell(id="shared", source="4")]),
        replacement,
    )
    target = folder / renamed
    old_inode = target.stat().st_ino
    replacement.replace(target)
    assert target.stat().st_ino != old_inode
    replaced = manager.index(renamed)
    resolves = manager.get_path(moved) == renamed
    assert replaced
    before = target.stat().st_ino
    nbformat.write(
        nbformat.v4.new_notebook(cells=[nbformat.v4.new_code_cell(id="shared", source="5")]), target
    )
    assert target.stat().st_ino == before
    overwritten = manager.index(renamed)
    assert overwritten
    return dict(
        save_preserved=saved == uid,
        rename_preserved=moved == saved,
        copy_distinct=copy_id != moved,
        delete_recreate_distinct=recreated != copy_id,
        outside_replace_reused=replaced == moved,
        old_id_still_resolves=resolves,
        stale_before_rename_listener=stale,
        same_inode_write_reused=overwritten == replaced,
    )


async def run():
    results = {}
    for cls in (ArbitraryFileIdManager, LocalFileIdManager):
        with tempfile.TemporaryDirectory() as root:
            results[cls.__name__] = await inspect_manager(Path(root), cls)
    return results


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Enable assertions to run this probe")
    json.dump(asyncio.run(run()), sys.stdout, indent=2)
    sys.stdout.write("\n")
