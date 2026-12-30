# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The results on disk: what is kept, what is forgotten and what is said of it."""

import json
import stat
import uuid

import pytest

from jupyterlab_run_queue import result_store
from jupyterlab_run_queue.result_store import ResultStore

OUTPUT = {"output_type": "stream", "name": "stdout", "text": "é1\n"}


class Clock:
    time = 1000.0

    def __call__(self):
        return self.time


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def make_store(tmp_path, clock):
    def _(**options):
        return ResultStore(
            tmp_path / "results", **{"now": clock, "min_free_bytes": 0, "max_age": 100, **options}
        )

    return _


def keep(store, text="1", kernel="k", document="d", **extra):
    request_id = str(uuid.uuid4())
    meta = {
        "request_id": request_id,
        "document_id": document,
        "kernel_id": kernel,
        "cell_id": "A",
        "state": "succeeded",
        "document_updated": False,
        "started": store._now(),
        "ended": store._now(),
        **extra,
    }
    store.keep(meta, json.dumps([{**OUTPUT, "text": text}]))
    return request_id


async def test_results_are_there_for_the_next_server(make_store, tmp_path):
    store = make_store()
    request_id = keep(store, "é\n")
    await store.close()

    after = make_store()
    assert after.describe(request_id)["saved"] is True
    assert await after.outputs(request_id) == [{**OUTPUT, "text": "é\n"}]
    assert [r["request_id"] for r in after.of_document("d")] == [request_id]
    assert after.of_document("other") == []
    folder = tmp_path / "results"
    assert stat.S_IMODE(folder.stat().st_mode) == 0o700
    assert {stat.S_IMODE(p.stat().st_mode) for p in folder.iterdir()} == {0o600}
    await after.close()


async def test_the_latest_run_and_the_one_a_cell_shows(make_store, clock):
    """One that never got to the kernel left the outputs of the one before."""
    store = make_store()

    def latest():
        return [r["request_id"] for r in store.latest("d")]

    # Kept by an older server.
    old = keep(store)
    assert latest() == [old]
    clock.time += 1
    shown = keep(store, delivered=True)
    assert latest() == [shown]
    clock.time += 1
    lost = keep(store, state="lost", delivered=False)
    assert sorted(latest()) == sorted([shown, lost])
    clock.time += 1
    again = keep(store, state="lost", delivered=False)
    assert sorted(latest()) == sorted([shown, again])
    clock.time += 1
    last = keep(store, delivered=True)
    assert latest() == [last]
    await store.close()


async def test_what_is_forgotten_says_why(make_store, clock, tmp_path):
    forgotten = []
    store = make_store(max_kernel_bytes=2000, max_total_bytes=3000, on_forget=forgotten.append)
    old = keep(store, "x" * 1000)
    clock.time += 1
    second = keep(store, "x" * 1000)
    third = keep(store, "x" * 1000, kernel="k2", document="d2")
    fourth = keep(store, "x" * 1000, kernel="k3")
    assert forgotten == [old, second]
    await store.close()

    after = make_store()
    assert {e["request_id"]: e["reason"] for e in after.expired("d")} == {
        old: "kernel_limit",
        second: "total_limit",
    }
    clock.time += 100
    assert after.describe(third) is None
    await after.close()

    # What was forgotten is itself remembered as long as a result is kept.
    after = make_store()
    assert [(e["request_id"], e["reason"]) for e in after.expired("d")] == [(fourth, "too_old")]
    assert [e["request_id"] for e in after.expired("d2")] == [third]
    assert not list((tmp_path / "results").glob("*.json"))
    clock.time += 200
    after.clean()
    await after.close()
    assert make_store().expired("d") == []


async def test_a_disk_that_is_full_keeps_the_result_in_memory(make_store, monkeypatch):
    store = make_store(min_free_bytes=1 << 60)
    request_id = keep(store)
    await store.outputs(request_id)
    while store._tasks:
        await next(iter(store._tasks))
    known = store.describe(request_id)
    assert (known["saved"], known["save_problem"]) == (False, "low_space")
    assert (await store.outputs(request_id))[0]["text"] == "1"

    store.min_free_bytes = 0
    store.clean()
    while store._tasks:
        await next(iter(store._tasks))
    known = store.describe(request_id)
    assert (known["saved"], known["save_problem"]) == (True, None)
    await store.close()


async def test_a_write_that_fails_leaves_no_file(make_store, monkeypatch):
    store = make_store()

    def fail(*args):
        raise OSError

    before = set(store.directory.iterdir())
    monkeypatch.setattr(result_store.os, "replace", fail)
    request_id = keep(store)
    while store._tasks:
        await next(iter(store._tasks))
    assert store.describe(request_id)["save_problem"] == "write_failed"
    assert (await store.outputs(request_id))[0]["text"] == "1"
    # The open marker belongs to the server, not to this write.
    assert set(store.directory.iterdir()) == before
    await store.close()


async def test_files_that_are_not_results_are_left_alone(make_store, tmp_path):
    folder = tmp_path / "results"
    folder.mkdir()
    names = ["notes.json", f"{uuid.uuid4()}.json"]
    for name in names:
        (folder / name).write_text("mine")
    store = make_store()
    assert store.of_document("d") == []
    await store.close()
    assert [(folder / name).read_text() for name in names] == ["mine"] * 2


async def test_a_patched_result_is_written_again(make_store):
    store = make_store()
    request_id = keep(store)
    await store.patch(request_id, 0, {**OUTPUT, "text": "2"})
    await store.patch(request_id, 5, OUTPUT)
    assert (await store.outputs(request_id))[0]["text"] == "2"
    await store.close()
    assert (await make_store().outputs(request_id))[0]["text"] == "2"


async def test_without_a_document_nothing_is_written(make_store, tmp_path):
    store = make_store()
    request_id = keep(store, document=None)
    await store.close()
    assert store.describe(request_id)["saved"] is False
    assert list((tmp_path / "results").iterdir()) == []


async def test_the_same_results_are_kept_after_a_restart(make_store):
    """The limits count what the files take, before and after."""
    limits = {"max_kernel_bytes": 2000, "max_total_bytes": 3000}
    store = make_store(**limits)
    for i in range(30):
        keep(store, "x" * (i % 7), kernel=f"k{i % 2}")
    # One of them grew after it ended.
    last = list(store._entries)[-1]
    await store.patch(last, 0, {**OUTPUT, "text": "y" * 200})
    await store.close()
    kept = list(store._entries)
    used = (store._total_bytes, store._kernel_bytes)
    assert 0 < len(kept) < 30
    assert store._total_bytes == sum(store._path(r).stat().st_size for r in kept)

    after = make_store(**limits)

    assert set(after._entries) == set(kept)
    assert (after._total_bytes, after._kernel_bytes) == used
    await after.close()


async def test_the_list_of_what_was_forgotten_does_not_grow(make_store, tmp_path):
    """Also when nothing in it is old."""
    store = make_store(max_kernel_bytes=1, max_expired=2)
    forgotten = [keep(store) for _ in range(20)]
    store.clean()
    await store.close()
    lines = (tmp_path / "results" / "expired.jsonl").read_text().splitlines()
    assert [json.loads(line)["request_id"] for line in lines] == forgotten[-2:]
    assert [e["request_id"] for e in store.expired("d")] == forgotten[-2:]


async def test_a_few_results_are_found_without_reading_them_all(make_store):
    """However many there are, of this document or of others."""

    class Counted(dict):
        read = 0

        def values(self):
            for value in super().values():
                Counted.read += 1
                yield value

        def items(self):
            for item in super().items():
                Counted.read += 1
                yield item

    store = make_store(max_kernel_bytes=60_000)
    ids = [keep(store, document="d" if i % 50 == 0 else "other") for i in range(1000)]
    assert store._expired
    store._entries, store._expired = Counted(store._entries), Counted(store._expired)
    known = [r for r in ids[::50] if r in store._entries]

    found = store.of_document("d", ids[-60:] + ids[:60])
    assert [r["request_id"] for r in found] == [r for r in known if r in ids[-60:]]
    assert {e["request_id"] for e in store.expired("d", ids[:60])} == {ids[0], ids[50]}
    assert store.of_document("other", [known[0]]) == []
    assert Counted.read < 200
    Counted.read = 0
    assert [r["request_id"] for r in store.of_document("d")] == known
    assert len(store.latest("d")) <= 1
    keep(store)
    assert Counted.read < 200
    await store.close()


@pytest.mark.parametrize("is_loaded", [False, True])
async def test_the_age_of_a_result_is_not_told_by_when_it_ended(make_store, clock, is_loaded):
    """That may be ahead of the clock, once it was set back."""
    store = make_store()
    old = keep(store, ended=clock.time + 3600, started=clock.time + 3599)
    new = keep(store, ended=clock.time + 3602, started=clock.time + 3601)
    if is_loaded:
        await store.close()
        store = make_store()
    clock.time += 99
    assert store.describe(old) and store.describe(new)
    assert "kept" not in store.describe(new)
    clock.time += 2
    assert store.describe(old) is None
    assert store.describe(new) is None
    await store.close()


async def test_a_result_gets_old_although_the_clock_is_set_back(make_store, clock, monkeypatch):
    store = make_store()
    request_id = keep(store)
    clock.time -= 5000
    later = keep(store)
    now = result_store.time.monotonic()
    monkeypatch.setattr(result_store.time, "monotonic", lambda: now + 99)
    assert store.describe(request_id) and store.describe(later)
    monkeypatch.setattr(result_store.time, "monotonic", lambda: now + 101)
    assert store.describe(request_id) is None
    await store.close()
    monkeypatch.undo()

    # Nor does one that was kept in what is now the future stay for longer.
    clock.time += 5000
    store = make_store()
    request_id = keep(store)
    await store.close()
    clock.time -= 5000
    store = make_store()
    assert store.describe(request_id)
    clock.time += 101
    assert store.describe(request_id) is None
    await store.close()


def result(request_id, started):
    return {"document_id": "d", "cell_id": "A", "request_id": request_id, "started": started}


@pytest.mark.parametrize("how", ["ended", "is forgotten", "did not end", "says no time"])
async def test_the_last_run_of_a_cell_is_known_as_long_as_an_older_result(make_store, clock, how):
    """However many results are forgotten after it, also for the next server."""
    options = {"max_kernel_bytes": 700, "max_expired": 1}
    store = make_store(**options)
    old = keep(store, kernel="k1")
    clock.time += 1
    last = str(uuid.uuid4())
    if how == "did not end":
        # Nor is it known how it did: the server stopped.
        store.ran("d", "A", last, clock.time)
    else:
        started = None if how == "says no time" else clock.time
        last = keep(store, kernel="k2", started=started)
    if how != "ended":
        for _ in range(5):
            keep(store, kernel="k2", cell_id="B")
            clock.time += 1
        assert store.describe(last) is None
        assert last not in {e["request_id"] for e in store.expired("d")}
    first = result(old, 1000)
    assert store.ran_again(first)
    store.clean()
    assert store.ran_again(first)
    await store.close()

    after = make_store(**options)
    assert after.describe(old) is not None
    assert after.ran_again(first)
    # Nothing of it is needed without the older one.
    after._forget(after._entries[old], "kernel_limit")
    assert ("d", "A") not in after._last_run
    await after.close()


async def test_what_is_remembered_of_the_last_runs_does_not_grow(make_store, tmp_path, clock):
    store = make_store(max_expired=1)
    keep(store)
    for count in range(50):
        store.ran("d", "A", str(uuid.uuid4()), clock.time + count)
        store.ran("d", "without a result", str(uuid.uuid4()), clock.time)
    assert len(store._last_run) == len(store._kept_of) == 1
    store.clean()
    await store.close()
    lines = (tmp_path / "results" / "expired.jsonl").read_text().splitlines()
    assert len(lines) == 1


async def test_a_run_that_the_kernel_did_not_get_is_not_the_last(make_store, clock):
    store = make_store(max_expired=0)
    old = keep(store)
    clock.time += 1
    for extra in ({"delivered": False}, {"state": "cancelled"}, {"state": "skipped"}):
        store._forget(store._entries[keep(store, **extra)], "kernel_limit")
    assert not store.ran_again(result(old, 1000))
    await store.close()


async def test_an_old_result_is_not_told_although_an_older_one_is_kept(make_store, clock):
    """The clock was set back between the two."""
    store = make_store(max_age=60)
    clock.time = 5000
    first = keep(store)
    clock.time = 1000
    second, third = keep(store, cell_id="B"), keep(store, cell_id="C")
    clock.time = 1061
    # Whatever is asked for first.
    assert store.describe(second) is None
    assert await store.outputs(third) is None
    assert [r["request_id"] for r in store.of_document("d")] == [first]
    assert [r["request_id"] for r in store.latest("d")] == [first]
    assert {e["request_id"] for e in store.expired("d")} == {second, third}
    await store.close()


async def test_a_list_does_not_have_the_old_ones_either(make_store, clock):
    store = make_store(max_age=60)
    clock.time = 5000
    first = keep(store)
    clock.time = 1000
    second = keep(store)
    clock.time = 1061
    assert [e["request_id"] for e in store.expired("d")] == [second]
    assert [r["request_id"] for r in store.of_document("d")] == [first]
    await store.close()


async def test_a_crash_with_an_unwritten_run_does_not_allow_an_old_result(
    make_store, tmp_path, clock
):
    """Stop the writer before the last run reaches it, and restart from that image."""
    import shutil
    import threading

    store = make_store()
    old = keep(store)
    await store.close()
    store = make_store()
    first = store.describe(old)
    assert not store.ran_again(first)
    ready, release = threading.Event(), threading.Event()

    def hold():
        ready.set()
        assert release.wait(10)

    blocked = store._thread.submit(hold)
    try:
        assert ready.wait(5)
        clock.time += 1
        store.ran("d", "A", str(uuid.uuid4()), clock.time)
        assert store.ran_again(first)
        image = shutil.copytree(store.directory, tmp_path / "image")
    finally:
        release.set()
        await store.close()
    blocked.result()

    def reopen():
        return ResultStore(image, now=clock, min_free_bytes=0)

    after = reopen()
    assert after.ran_again(after.describe(old))
    assert await after.outputs(old)
    clock.time += 1
    new = keep(after)
    assert not after.ran_again(after.describe(new))
    await after.close()
    again = reopen()
    assert again.ran_again(again.describe(old))
    assert not again.ran_again(again.describe(new))
    await again.close()


async def test_a_failed_run_record_cannot_certify_a_clean_stop(make_store, clock):
    store = make_store()
    old = keep(store)
    await store.close()
    store = make_store()
    # Opening a directory for append fails even when the test runs as root.
    log = store.directory / "expired.jsonl"
    log.mkdir()
    clock.time += 1
    store.ran("d", "A", str(uuid.uuid4()), clock.time)
    await store.close()
    log.rmdir()
    after = make_store()
    assert after.ran_again(after.describe(old))
    await after.close()


@pytest.mark.parametrize("other_first", [True, False])
async def test_a_clean_stop_does_not_cover_another_writers_crash(
    make_store, tmp_path, clock, other_first
):
    import shutil

    first = make_store()
    old = keep(first)
    await first.close()
    if other_first:
        other = make_store()
    writer = make_store()
    if not other_first:
        other = make_store()
    assert len(list(writer.directory.glob("runs.open-*"))) == 2
    await other.close()
    assert writer._session_path.exists()
    # The writer started another run but nothing about it reached the disk.
    image = shutil.copytree(writer.directory, tmp_path / "interrupted")
    await writer.close()
    after = ResultStore(image, now=clock, min_free_bytes=0)
    assert after.ran_again(after.describe(old))
    assert await after.outputs(old)
    clock.time += 1
    new = keep(after)
    await after.close()
    assert not list(image.glob("runs.open-*"))
    again = ResultStore(image, now=clock, min_free_bytes=0)
    assert again.ran_again(again.describe(old))
    assert not again.ran_again(again.describe(new))
    await again.close()


@pytest.mark.parametrize("clean", [False, True])
async def test_a_damaged_history_only_affects_results_already_loaded(make_store, clock, clean):
    store = make_store()
    old = keep(store)
    await store.close()
    if not clean:
        (store.directory / "runs.closed").unlink()
    log = store.directory / "expired.jsonl"
    log.write_text('{"request_id":')
    store = make_store()
    assert store.ran_again(store.describe(old))
    assert log.read_text() == ""
    clock.time += 1
    new = keep(store, cell_id="B")
    await store.close()
    for _ in range(2):
        again = make_store()
        assert again.ran_again(again.describe(old))
        assert not again.ran_again(again.describe(new))
        await again.close()


@pytest.mark.parametrize("outer", [True, False])
async def test_shutdown_reaches_the_rooms_when_result_writes_time_out(
    make_store, monkeypatch, caplog, outer
):
    import threading
    from unittest.mock import AsyncMock, MagicMock

    from jupyterlab_run_queue import extension
    from jupyterlab_run_queue.execution_stack import ExecutionStack

    store = make_store()
    app = MagicMock()
    app._execution_stack = ExecutionStack(None, None, store=store)
    app.loro_service.stop = AsyncMock()
    if outer:
        monkeypatch.setattr(extension, "STOP_TIMEOUT", 0.05)
    else:
        monkeypatch.setattr(result_store, "_DRAIN_TIMEOUT", 0.05)
    release, ready = threading.Event(), threading.Event()

    def hold():
        ready.set()
        assert release.wait(10)

    blocked = store._thread.submit(hold)
    logger = result_store.get_logger()
    monkeypatch.setattr(logger, "propagate", False)
    logger.addHandler(caplog.handler)
    try:
        assert ready.wait(5)
        keep(store)
        await extension.RunQueueApp.stop_extension(app)
        app.loro_service.stop.assert_awaited_once()
        app.serverapp.event_logger.remove_modifier.assert_called_once()
        assert "Timed out" in caplog.text
        assert not (store.directory / "runs.closed").exists()
        assert store._session_path.exists()
    finally:
        logger.removeHandler(caplog.handler)
        release.set()
        blocked.result(timeout=3)


async def test_a_successful_rewrite_recovers_a_failed_append(make_store, clock):
    store = make_store()
    old = keep(store)
    log = store.directory / "expired.jsonl"
    log.mkdir()
    clock.time += 1
    store.ran("d", "A", str(uuid.uuid4()), clock.time)
    await store._run(lambda: None)
    assert store._history_failed
    log.rmdir()
    new = keep(store, cell_id="B")
    await store.close()
    assert (store.directory / "runs.closed").exists()
    after = make_store()
    assert after.ran_again(after.describe(old))
    assert not after.ran_again(after.describe(new))
    await after.close()


async def test_restarting_one_writer_before_the_other_stops(make_store, clock):
    initial = make_store()
    keep(initial, cell_id="seed")
    await initial.close()
    other = make_store()
    writer = make_store()
    clock.time += 1
    old = keep(writer)
    await writer._run(lambda: None)
    # The next run did not reach disk. Simulate losing the writer and its lock.
    writer._release_session(clean=False)
    writer._thread.shutdown()
    restarted = make_store()
    assert restarted.ran_again(restarted.describe(old))
    clock.time += 1
    new = keep(restarted, cell_id="new")
    await restarted.close()
    await other.close()
    assert json.loads((other.directory / "runs.closed").read_text())["uncertain_through"] == 1001
    after = make_store()
    assert after.ran_again(after.describe(old))
    assert not after.ran_again(after.describe(new))
    await after.close()


async def test_a_racing_clean_stop_cannot_clear_another_cutoff(make_store, clock):
    writer = make_store()
    old = keep(writer)
    await writer.close()
    (writer.directory / "runs.closed").unlink()
    restarted = make_store()
    clock.time += 1
    new = keep(restarted, cell_id="new")
    await restarted.close()
    # The other writer read the directory before the cutoff was published.
    (writer.directory / "runs.closed").write_text('{"uncertain_through": null}')
    after = make_store()
    assert after.ran_again(after.describe(old))
    assert not after.ran_again(after.describe(new))
    await after.close()


@pytest.mark.parametrize("supported", [True, False])
async def test_result_markers_on_a_filesystem_requiring_write_access(
    make_store, monkeypatch, clock, supported
):
    import errno

    fcntl = pytest.importorskip("fcntl")
    flock = fcntl.flock

    def lock(file, operation):
        if not supported or not file.writable():
            raise OSError(errno.ENOLCK, "lock unavailable")
        flock(file, operation)

    monkeypatch.setattr(fcntl, "flock", lock)
    store = make_store()
    old = keep(store)
    await store.close()
    store = make_store()
    assert await store.outputs(old)
    assert not store.ran_again(store.describe(old))
    if supported:
        # Abandon the marker. The next open must retire it using a writable fd.
        store._release_session(clean=False)
        store._thread.shutdown()
    else:
        await store.close()
    after = make_store()
    assert after.ran_again(after.describe(old)) == supported
    clock.time += 1
    new = keep(after, cell_id="new")
    await after.close()
    for _ in range(3):
        again = make_store()
        assert await again.outputs(new)
        assert not again.ran_again(again.describe(new))
        await again.close()
