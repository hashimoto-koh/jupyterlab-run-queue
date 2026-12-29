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


async def test_a_write_that_fails_leaves_no_file(make_store, monkeypatch, tmp_path):
    store = make_store()

    def fail(*args):
        raise OSError

    monkeypatch.setattr(result_store.os, "replace", fail)
    request_id = keep(store)
    while store._tasks:
        await next(iter(store._tasks))
    assert store.describe(request_id)["save_problem"] == "write_failed"
    assert (await store.outputs(request_id))[0]["text"] == "1"
    assert list((tmp_path / "results").iterdir()) == []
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
