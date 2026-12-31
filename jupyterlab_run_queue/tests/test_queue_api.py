# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The routes of the run queue, on a real kernel.

Cells wait for files and leave marks in one: the order and the number of the
executions are read from it, not from what the server says of them.
"""

import asyncio
import functools
import hashlib
import json
import uuid

import pytest

from jupyterlab_run_queue.tests.queue_client import (
    TIMEOUT,
    Client,
    barrier,  # noqa: F401 - fixture
    denied,  # noqa: F401 - fixture
    gate,
    interruptions,  # noqa: F401 - fixture
    jp_server_config,  # noqa: F401 - fixture
    mark,
    open_client,  # noqa: F401 - fixture
    raw_fetch,  # noqa: F401 - fixture
    stack,  # noqa: F401 - fixture
    until,
)

# Fixtures are imported, and named by the tests that use them.
# ruff: noqa: F811

pytestmark = pytest.mark.timeout(TIMEOUT)


async def test_a_removed_cell_does_not_run_and_keeps_its_outputs(open_client, interruptions):
    """T01, without a page: nobody is connected to the notebook at any time."""
    client = await open_client("A", "B", "C")
    a, b, c = await client.submit(("A", gate("A")), ("B", mark("B")), ("C", mark("C")))
    await until(lambda: client.ran() == "A")

    view = await client.queue()
    assert [(r["cell_id"], r["state"]) for r in view["requests"]] == [
        ("A", "running"),
        ("B", "queued"),
        ("C", "queued"),
    ]
    assert (await client.remove(b))["state"] == "cancelled"
    # Sent again, it changes nothing.
    assert (await client.remove(b))["state"] == "cancelled"
    client.release()

    result = await client.ended(c)
    assert (result["state"], result["document_updated"]) == ("succeeded", True)
    assert client.ran() == "AC"
    await until(lambda: client.saved("C") == ("C\n", 2))
    assert await until(lambda: client.saved("A")) == ("A\n", 1)
    assert await until(lambda: client.saved("B")) == ("old\n", 17)
    assert (await client.queue())["requests"] == []
    # Read as often as wanted, by the kernel or by the document.
    by_document = ("documents", client.document_id, "results")
    for request_id in (a, b, c):
        first = await client.ended(request_id)
        assert await client.result(request_id) == first
        assert await client.call("GET", *by_document, request_id) == {
            **first,
            # One that did not run is not the last of its cell.
            "superseded": first["started"] is None,
        }
    listed = (await client.call("GET", *by_document))["results"]
    assert [r["request_id"] for r in listed] == [b, a, c] or [r["request_id"] for r in listed] == [
        a,
        b,
        c,
    ]
    assert all("outputs" not in r for r in listed)
    assert interruptions == []


@pytest.mark.parametrize("how", ["remove", "stop"])
@pytest.mark.parametrize("when", ["before", "after"])
async def test_removing_against_the_worker(open_client, interruptions, barrier, when, how):
    """T02: whichever comes first wins, and nothing is ever interrupted."""
    getattr(barrier, f"{when}_claim")()
    client = await open_client("A", "B", "C", "D")
    _, b, c = await client.submit(("A", mark("A")), ("B", mark("B")), ("C", mark("C")))
    barrier.armed = lambda: client.ran() == "A"
    await asyncio.wait_for(barrier.reached.wait(), TIMEOUT / 2)
    barrier.armed = lambda: False

    if how == "remove":
        code, answer = await client.remove(b, ok=False)
        assert (code, answer.get("reason")) == (
            (200, None) if when == "before" else (409, "not_queued")
        )
        expected = "AC" if when == "before" else "ABC"
    else:
        removed = (await client.stop())["removed"]
        assert removed == ([b, c] if when == "before" else [c])
        expected = "A" if when == "before" else "AB"
    (d,) = await client.submit(("D", mark("D")))
    barrier.passed.set()

    assert (await client.ended(d))["state"] == "succeeded"
    assert client.ran() == expected + "D"
    kept = {"A", "B", "C"} - set(expected)
    await until(lambda: client.saved("D") == ("D\n", len(expected) + 1))
    for cell_id in kept:
        assert await until(functools.partial(client.saved, cell_id)) == ("old\n", 17)
    assert interruptions == []


async def test_a_batch_sent_again_runs_once(open_client):
    client = await open_client("A", "B")
    view = await client.queue()
    batch_id = f"{view['epoch']}.{uuid.uuid4()}"

    first = await client.submit(("A", mark("A")), ("B", mark("B")), batch_id=batch_id)
    again = await client.submit(("A", mark("A")), ("B", mark("B")), batch_id=batch_id)
    await client.ended(first[1])
    late = await client.submit(("A", mark("A")), ("B", mark("B")), batch_id=batch_id)
    status, answer = await client.submit(("A", mark("X")), batch_id=batch_id, ok=False)

    assert first == again == late
    assert (status, answer["reason"]) == (409, "operation_id_reused")
    known = await client.call("GET", "kernels", client.kernel_id, "batches", batch_id)
    assert [r["request_id"] for r in known["requests"]] == first
    assert client.ran() == "AB"


@pytest.mark.parametrize(
    "changes",
    [
        {"cells": []},
        {"cells": [{"cell_id": "A", "code": "print('ok')"}, {"cell_id": "A", "code": " "}]},
        {"cells": [{"cell_id": "A", "code": "print('ok')"}, {"code": "1"}]},
        {"cells": [{"cell_id": "A", "code": "1", "tags": "raises-exception"}]},
        {"cells": [{"cell_id": "A", "code": "1"}] * 501},
        {"batch_id": "no-epoch"},
        {"generation": None},
        {"document_id": 1},
    ],
)
async def test_a_batch_that_is_not_valid_queues_nothing(open_client, changes):
    client = await open_client("A")

    status, answer = await client.submit(("A", "1"), ok=False, **changes)

    assert (status, answer["reason"]) == (400, "invalid")
    assert (await client.queue())["requests"] == []


async def test_two_notebooks_of_a_kernel_know_nothing_of_each_other(open_client, stack):
    first = await open_client("A", "B")
    second = await open_client("A", "B", path="other.ipynb", kernel_id=first.kernel_id)
    a, b = await first.submit(("A", gate("1")), ("B", mark("2")))
    (other,) = await second.submit(("A", mark("3")))
    await until(lambda: first.ran() == "1")

    # The second document has no execution handle yet, but its draft must
    # stay protected until its waiting request has ended too.
    assert stack.document_busy(first.document_id)
    assert stack.document_busy(second.document_id)
    view = await second.queue()
    assert [r["request_id"] for r in view["requests"]] == [other]
    assert view["other_execution_active"] is True
    assert (await second.remove(b, ok=False))[0] == 404
    assert (await second.result(a, ok=False))[0] == 404
    assert (await second.call("GET", "documents", second.document_id, "results", a, ok=False))[
        0
    ] == 404
    # Only its own requests are taken out.
    assert (await first.stop())["removed"] == [b]
    first.release()

    await second.ended(other)
    assert not stack.document_busy(first.document_id)
    assert not stack.document_busy(second.document_id)
    assert first.ran() == "13"
    await until(lambda: second.saved("A") == ("3\n", 2))
    assert await until(lambda: first.saved("A")) == ("1\n", 1)


async def test_a_document_is_reached_through_its_own_kernel(open_client, raw_fetch):
    first = await open_client("A")
    second = await open_client("A", path="other.ipynb")
    generation = (await second.queue())["generation"]
    stranger = Client(raw_fetch, first.root, second.kernel_id, first.document_id, first.path)
    epoch = (await second.queue())["epoch"]
    body = {
        "document_id": first.document_id,
        "generation": generation,
        "batch_id": f"{epoch}.{uuid.uuid4()}",
        "cells": [{"cell_id": "A", "code": "1"}],
    }

    assert await stranger.queue(ok=False) == (
        404,
        {"reason": "not_attached", "message": "The document does not run on such a kernel."},
    )
    batch = await stranger.call("POST", "kernels", second.kernel_id, "batches", body=body, ok=False)
    assert batch[1]["reason"] == "not_attached"
    # The older route follows the same rule.
    response = await raw_fetch(
        *("api", "kernels", second.kernel_id, "execute"),
        method="POST",
        body=json.dumps({"code": "1", "metadata": {"document_id": first.document_id}}),
        raise_error=False,
    )
    assert response.code == 404


@pytest.mark.parametrize(
    "missing", [("read", "kernels"), ("execute", "kernels"), ("read", "contents")]
)
async def test_seeing_the_queue_takes_every_right(open_client, denied, missing):
    client = await open_client("A")
    (request_id,) = await client.submit(("A", mark("A")))
    await client.ended(request_id)

    denied.add(missing)

    kernel = ("kernels", client.kernel_id)
    document = ("documents", client.document_id, "results")
    for parts in (
        (*kernel, "queue"),
        (*kernel, "batches", "x"),
        (*kernel, "operations", "x"),
        (*kernel, "results", request_id),
        document,
        (*document, request_id),
    ):
        assert (await client.call("GET", *parts, ok=False))[0] == 403, parts
    old = ("api", "kernels", client.kernel_id)
    for parts in ((*old, "execute"), (*old, "requests", request_id)):
        assert (await client.fetch(*parts, raise_error=False)).code == 403, parts


async def test_changing_the_queue_takes_the_right_to_write(open_client, denied):
    """Who lost it after queueing cells changes nothing more; what was queued runs."""
    client = await open_client("A", "B")
    _, b = await client.submit(("A", gate("A")), ("B", mark("B")))
    await until(lambda: client.ran() == "A")
    view = await client.queue()
    operation_id = f"{view['epoch']}.{uuid.uuid4()}"
    common = {"document_id": client.document_id, "generation": view["generation"]}
    cells = [{"cell_id": "A", "code": "1"}]
    kernel = ("kernels", client.kernel_id)

    denied.add(("write", "contents"))

    for parts, body in (
        ((*kernel, "batches"), {**common, "batch_id": operation_id, "cells": cells}),
        ((*kernel, "stop-after-current"), {**common, "operation_id": operation_id}),
    ):
        assert (await client.call("POST", *parts, body=body, ok=False))[0] == 403
    assert (await client.remove(b, ok=False))[0] == 403
    seen = [{**client.seen(view, "B"), "code": "1"}]
    operation = {**common, "operation_id": operation_id, "cells": seen}
    answer = {**common, "input_id": "x", "value": "1"}
    for method, parts, body in (
        ("PATCH", (*kernel, "queued"), operation),
        ("POST", (*kernel, "queued", "remove"), operation),
        ("POST", (*kernel, "requests", b, "input"), answer),
    ):
        assert (await client.call(method, *parts, body=body, ok=False))[0] == 403
    old = ("api", "kernels", client.kernel_id)
    metadata = {"document_id": client.document_id, "cell_id": "A"}
    response = await client.fetch(
        *(*old, "execute"),
        method="POST",
        body=json.dumps({"code": "1", "metadata": metadata}),
        raise_error=False,
    )
    assert response.code == 403
    response = await client.fetch(*old, "requests", b, method="DELETE", raise_error=False)
    assert response.code == 403

    # Nor does who may not read see what comes out, until the right is back.
    denied.add(("read", "contents"))
    client.release()
    await until(lambda: client.ran() == "AB")
    assert (await client.result(b, ok=False))[0] == 403
    denied.clear()
    assert (await client.ended(b))["document_updated"] is True
    assert await until(lambda: client.saved("B")) == ("B\n", 2)


async def test_a_stop_sent_again_leaves_what_was_queued_since(open_client, interruptions):
    """The answer to a stop is lost, and another page queues a cell before it is asked again."""
    client = await open_client("A", "B", "C", "D")
    a, b, c = await client.submit(("A", gate("A")), ("B", mark("B")), ("C", mark("C")))
    await until(lambda: client.ran() == "A")
    stop = f"{(await client.queue())['epoch']}.{uuid.uuid4()}"
    answer = await client.stop(stop)
    assert answer["removed"] == [b, c]
    (d,) = await client.submit(("D", mark("D")))

    assert await client.stop(stop) == answer

    client.release()
    assert (await client.ended(a))["state"] == "succeeded"
    assert (await client.ended(d))["state"] == "succeeded"
    assert client.ran() == "AD"
    assert await until(lambda: client.saved("B")) == ("old\n", 17)
    assert interruptions == []


async def test_a_restart_ends_the_requests_and_takes_new_ones(open_client, raw_fetch):
    client = await open_client("A", "B")
    old = (await client.queue())["generation"]
    a, b = await client.submit(("A", gate("A")), ("B", mark("B")))
    await until(lambda: client.ran() == "A")

    await raw_fetch("api", "kernels", client.kernel_id, "restart", method="POST", body="{}")

    status, answer = await client.submit(("B", mark("B")), generation=old, ok=False)
    assert (status, answer["reason"]) == (409, "generation_mismatch")
    assert (await client.queue())["generation"] != old
    results = await client.call("GET", "documents", client.document_id, "results")
    assert {r["request_id"]: r["state"] for r in results["results"]} == {
        a: "lost",
        b: "cancelled",
    }
    (new,) = await client.submit(("B", mark("N")))
    assert (await client.ended(new))["state"] == "succeeded"
    assert client.ran() == "AN"
    # The cell the restart stopped is not shown as running.
    await until(lambda: client.saved("B") == ("N\n", 1))
    service_cell = (await until(client.cells))[0]
    assert "jupyterlab_run_queue" not in service_cell["metadata"]


async def test_results_outlive_their_kernel(open_client, raw_fetch):
    client = await open_client("A")
    (request_id,) = await client.submit(("A", mark("A")))
    result = await client.ended(request_id)

    await raw_fetch("api", "kernels", client.kernel_id, method="DELETE")

    assert (await client.queue(ok=False))[0] == 404
    kept = await client.call("GET", "documents", client.document_id, "results", request_id)
    assert kept == {**result, "superseded": False}
    assert kept["outputs"] == [{"output_type": "stream", "name": "stdout", "text": "A\n"}]


async def test_a_document_that_does_not_open_does_not_hold_the_kernel(
    open_client, stack, monkeypatch
):
    """T13: the code runs, the result says it is not in the notebook."""
    client = await open_client("A", "B")
    resolver = stack._ExecutionStack__resolver
    get_cell = resolver.get_cell

    async def hang(cell_id, **options):
        if cell_id == "A":
            await asyncio.Event().wait()
        return await get_cell(cell_id, **options)

    monkeypatch.setattr(resolver, "get_cell", hang)
    monkeypatch.setattr(stack, "_ExecutionStack__document_timeout", 0.2)

    a, b = await client.submit(("A", mark("A")), ("B", mark("B")))

    assert (await client.ended(b))["document_updated"] is True
    result = await client.result(a)
    assert (result["state"], result["document_updated"]) == ("succeeded", False)
    assert result["outputs"][0]["text"] == "A\n"
    await until(lambda: client.saved("B") == ("B\n", 2))
    assert await until(lambda: client.saved("A")) == ("old\n", 17)


async def test_the_older_routes_share_the_queue(open_client):
    client = await open_client("A", "B")
    await client.submit(("A", gate("1")))
    response = await client.fetch(
        *("api", "kernels", client.kernel_id, "execute"),
        method="POST",
        body=json.dumps({"code": mark("2")}),
    )
    location = response.headers["Location"]
    (b,) = await client.submit(("B", mark("3")))
    client.release()

    await client.ended(b)
    assert client.ran() == "123"
    answers = [json.loads((await client.fetch(location)).body) for _ in range(2)]
    assert answers[0] == answers[1]
    assert answers[0]["status"] == "ok"


async def test_a_kernel_of_another_server_is_refused(open_client):
    client = await open_client("A")

    response = await client.fetch(
        *("api", "kernels", client.kernel_id, "execute"),
        method="POST",
        body=json.dumps({"code": "1", "server": {"url": "http://127.0.0.1:9", "token": "x"}}),
        raise_error=False,
    )

    assert response.code == 400


async def test_the_oldest_results_make_room_for_the_new_ones(open_client, stack, monkeypatch):
    client = await open_client("A")
    monkeypatch.setattr(stack.store, "max_kernel_bytes", 5000)

    requests = [(await client.submit(("A", "print('x' * 3000)")))[0] for _ in range(3)]
    await client.ended(requests[2])

    results = ("documents", client.document_id, "results")
    listed = await client.call("GET", *results)
    assert [r["request_id"] for r in listed["results"]] == [requests[2]]
    assert [(e["request_id"], e["reason"]) for e in listed["expired"]] == [
        (request_id, "kernel_limit") for request_id in requests[:2]
    ]
    status, answer = await client.call("GET", *results, requests[0], ok=False)
    assert (status, answer["reason"], answer["cause"]) == (410, "result_expired", "kernel_limit")


async def test_the_server_knows_what_ran_last_in_a_cell(open_client, stack, monkeypatch):
    client = await open_client("A", "B")
    other = await open_client("A", path="other.ipynb", kernel_id=client.kernel_id)

    def latest(*request_ids):
        return [stack.is_latest(request_id) for request_id in request_ids]

    first, b, last = await client.submit(("A", "1"), ("B", "2"), ("A", gate("a")))
    await client.ended(b)
    await until(lambda: client.ran() == "a")
    # The last one runs, and what it prints is that of the cell.
    assert latest(first, b, last) == [False, True, True]
    # What waits, and is taken out, changes nothing.
    (waits,) = await client.submit(("B", "3"))
    assert latest(waits) == [False]
    await client.remove(waits)
    client.release()
    await client.ended(last)
    assert latest(first, b, last, waits) == [False, True, True, False]

    # A cell with the same id in another notebook is another cell.
    (elsewhere,) = await other.submit(("A", "4"))
    await other.ended(elsewhere)
    assert latest(last, elsewhere) == [True, True]

    # Once the last one is forgotten, nobody knows of those before it.
    monkeypatch.setattr(stack.store, "max_kernel_bytes", 5000)
    big = [(await client.submit((cell, "print('x' * 3000)")))[0] for cell in "AB"]
    await client.ended(big[1])
    assert latest(big[1], big[0], last) == [True, False, False]


async def test_a_page_is_told_which_runs_its_document_has(open_client, jp_serverapp):
    """What does not come to a page then is on its way, and lost otherwise."""
    client = await open_client("A", "B")
    first, b = await client.submit(("A", "print('a')"), ("B", "print('b')"))
    await client.ended(b)
    results = ("documents", client.document_id, "results")

    async def told():
        listed = (await client.call("GET", *results, latest=1))["results"]
        return {r["cell_id"]: r["in_document"] for r in listed}

    assert await told() == {"A": True, "B": True}

    # The one before is not the last one written there.
    (again,) = await client.submit(("A", "print('c')"))
    await client.ended(again)
    listed = (await client.call("GET", *results))["results"]
    assert {r["request_id"]: r["in_document"] for r in listed} == {
        first: False,
        b: True,
        again: True,
    }

    # Nobody has it open, and it is not opened to look.
    service = jp_serverapp.web_app.settings["run_queue_loro_service"]
    assert await service.server.evict("notebook", client.document_id)
    assert await told() == {"A": None, "B": None}
    assert service.server.get_room("notebook", client.document_id) is None


async def test_a_page_is_told_when_the_document_could_not_be_read(open_client, stack, monkeypatch):
    """That is not the same as a notebook that nobody shares."""
    client = await open_client("A")
    (request_id,) = await client.submit(("A", "1"))
    await client.ended(request_id)
    results = ("documents", client.document_id, "results")
    assert (await client.call("GET", *results))["document_unread"] is False

    async def never(*_):
        await asyncio.Event().wait()

    resolver = stack._ExecutionStack__resolver
    monkeypatch.setattr(resolver, "last_runs", never)
    monkeypatch.setattr("jupyterlab_run_queue.execution_stack.LOOK_TIMEOUT", 0.05)
    listed = await client.call("GET", *results)
    assert listed["document_unread"] is True
    assert [r["in_document"] for r in listed["results"]] == [None]


async def test_a_result_tells_whether_its_cell_ran_again(open_client, stack, monkeypatch):
    """Before it is put in the cell: in the same answer, whatever is forgotten."""
    client = await open_client("A", "B")
    results = ("documents", client.document_id, "results")

    async def told(request_id):
        return (await client.call("GET", *results, request_id, outputs="none"))["superseded"]

    first, b = await client.submit(("A", "1"), ("B", "2"))
    await client.ended(b)
    assert [await told(first), await told(b)] == [False, False]
    # One that waits, and is taken out, changes nothing.
    running, waits = await client.submit(("B", gate("b")), ("A", "3"))
    await until(lambda: client.ran() == "b")
    assert [await told(first), await told(b)] == [False, True]
    await client.remove(waits)
    client.release()
    await client.ended(running)
    assert [await told(first), await told(b), await told(running)] == [False, True, False]

    # Nor does it help to forget the later one, and that it was forgotten.
    store = stack.store
    store._forget(store._entries[running], "kernel_limit")
    assert [await told(first), await told(b)] == [False, True]
    store._drop_expired(store._expired[running])
    assert store.expired(client.document_id) == []
    assert [await told(first), await told(b)] == [False, True]


async def test_the_results_a_page_asks_for(open_client):
    client = await open_client()
    ids = await client.submit(("A", "print('a')"), ("B", "print('b')\n1/0"), ("A", "print('c')"))
    await client.ended(ids[1])
    (again,) = await client.submit(("A", "print('d')"))
    await client.ended(again)
    results = ("documents", client.document_id, "results")

    async def listed(**query):
        return [r["request_id"] for r in (await client.call("GET", *results, **query))["results"]]

    assert await listed() == [*ids, again]
    # Of A, the one that was skipped did not run.
    assert sorted(await listed(latest=1)) == sorted([again, ids[1]])
    assert await listed(request_id=ids[2]) == [ids[2]]
    batch_id = (await client.result(ids[0]))["batch_id"]
    assert await listed(batch_id=batch_id) == ids

    for wanted, kinds in (("all", ["stream", "error"]), ("errors", ["error"]), ("none", [])):
        for answer in (
            await client.result(ids[1], outputs=wanted),
            await client.call("GET", *results, ids[1], outputs=wanted),
        ):
            assert [o["output_type"] for o in answer["outputs"]] == kinds
    status, _ = await client.call("GET", *results, ids[1], outputs="some", ok=False)
    assert status == 400


async def test_the_id_of_a_notebook_by_its_path(open_client, denied):
    client = await open_client()
    assert (await client.call("GET", "documents", path=client.path))["document_id"] == (
        client.document_id
    )
    assert (await client.call("GET", "documents", path="none.ipynb", ok=False))[0] == 404
    denied.add(("read", "contents"))
    assert (await client.call("GET", "documents", path=client.path, ok=False))[0] == 403


async def test_a_page_can_compare_what_waits_with_its_cells(open_client):
    client = await open_client("A", "B")
    a, _ = await client.submit(("A", gate("A")), ("B", mark("B")))
    await until(lambda: client.ran() == "A")

    def digest(code):
        return hashlib.sha256(code.encode()).hexdigest()

    view = await client.queue()
    listed = {r["cell_id"]: r["code_digest"] for r in view["requests"]}
    assert listed == {"A": digest(gate("A"))[:16], "B": digest(mark("B"))[:16]}
    client.release()
    assert (await client.ended(a))["code_digest"] == digest(gate("A"))


async def test_the_queue_says_when_the_server_stops_an_idle_kernel(
    open_client, jp_serverapp, monkeypatch
):
    client = await open_client("A")
    assert (await client.queue())["idle_shutdown"] is None
    manager = jp_serverapp.kernel_manager
    monkeypatch.setattr(manager, "cull_idle_timeout", 3600)
    monkeypatch.setattr(manager, "cull_busy", True)
    assert (await client.queue())["idle_shutdown"] == {
        "seconds": 3600,
        "busy": True,
        "connected": False,
    }
    # The specification of a kernel may say otherwise.
    spec = manager.get_kernel(client.kernel_id).kernel_spec
    monkeypatch.setattr(spec, "metadata", {"cull_idle_timeout": 60})
    assert (await client.queue())["idle_shutdown"]["seconds"] == 60


@pytest.mark.parametrize(
    ("code", "count", "length"),
    [
        ("pass", 0, 0),
        ("for i in range(3): print(i, flush=True); time.sleep(0.05)", 1, 6),
        ("print('a'); print('b', file=sys.stderr); display(1); display(1); print('c')", 5, 6),
        ("print('a', flush=True); clear_output(); print('bc')", 1, 3),
        # What a terminal shows, in units of UTF-16.
        ("for i in range(9, 12): print(f'\\r{i} \U0001f40d', end='', flush=True)", 1, 5),
    ],
)
async def test_a_result_tells_how_much_the_notebook_has(open_client, code, count, length):
    client = await open_client("A")
    imports = "import sys, time\nfrom IPython.display import clear_output\n"
    (a,) = await client.submit(("A", imports + code + "\nopen('ran', 'w').close()"))

    result = await client.ended(a)
    assert (result["outputs_count"], result["outputs_length"]) == (count, length)

    def saved():
        cells = client.cells()
        if cells is None:
            return False
        (cell,) = [c for c in cells if c["id"] == "A"]
        text = "".join("".join(output.get("text", "")) for output in cell["outputs"])
        return (
            cell["execution_count"] == 1
            and len(cell["outputs"]) == count
            and len(text.encode("utf-16-le")) // 2 == length
        )

    await until(saved)
