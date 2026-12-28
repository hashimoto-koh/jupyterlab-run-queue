# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The routes of the run queue, on a real kernel.

Cells wait for files and leave marks in one: the order and the number of the
executions are read from it, not from what the server says of them.
"""

import asyncio
import json
import uuid

import nbformat
import pytest
from jupyter_client.kernelspec import NATIVE_KERNEL_NAME
from jupyter_server.auth.authorizer import Authorizer

from jupyterlab_run_queue.execution_stack import ExecutionStack

TIMEOUT = 40
pytestmark = pytest.mark.timeout(TIMEOUT)

V1 = ("api", "run-queue", "v1")

# What the test authorizer refuses.
_DENIED: set[tuple[str, str]] = set()


class _Authorizer(Authorizer):
    def is_authorized(self, handler, user, action, resource):
        return (action, resource) not in _DENIED


@pytest.fixture(autouse=True)
def denied():
    _DENIED.clear()
    yield _DENIED
    _DENIED.clear()


@pytest.fixture
def jp_server_config(jp_server_config):
    server = {**jp_server_config["ServerApp"], "authorizer_class": _Authorizer}
    app = {**jp_server_config["RunQueueApp"], "loro_save_delay": 0.1}
    return {**jp_server_config, "ServerApp": server, "RunQueueApp": app}


async def until(check, timeout=TIMEOUT / 2):
    """Wait until `check()` is true, and return what it answers."""
    deadline = asyncio.get_running_loop().time() + timeout
    while True:
        value = check()
        if asyncio.iscoroutine(value):
            value = await value
        if value:
            return value
        if asyncio.get_running_loop().time() > deadline:
            msg = "The condition was not met in time."
            raise AssertionError(msg)
        await asyncio.sleep(0.02)


def _notebook(*cell_ids):
    old = nbformat.v4.new_output("stream", name="stdout", text="old\n")
    return nbformat.v4.new_notebook(
        cells=[
            nbformat.v4.new_code_cell("?", id=cell_id, execution_count=17, outputs=[old])
            for cell_id in cell_ids
        ],
        metadata={"kernelspec": {"name": "python3", "display_name": "Python 3"}},
    )


class Client:
    """A client of one notebook, that keeps nothing between two requests but ids."""

    def __init__(self, fetch, root, kernel_id, document_id, path):
        self.fetch, self.root, self.path = fetch, root, path
        self.kernel_id, self.document_id = kernel_id, document_id

    async def call(self, method, *parts, body=None, params=None, ok=True, **query):
        response = await self.fetch(
            *V1,
            *parts,
            method=method,
            params={**({} if body is not None else {"document_id": self.document_id}), **query},
            body=None if body is None else json.dumps(body),
            raise_error=False,
        )
        if ok:
            assert response.code < 300, response.body
            return json.loads(response.body)
        return response.code, json.loads(response.body or b"{}")

    async def queue(self, **options):
        return await self.call("GET", "kernels", self.kernel_id, "queue", **options)

    async def submit(self, *cells, ok=True, **changes):
        """Queue `(cell_id, code)` cells; answers the ids of the requests."""
        view = await self.queue()
        body = {
            "document_id": self.document_id,
            "generation": view["generation"],
            "batch_id": f"{view['epoch']}.{uuid.uuid4()}",
            "cells": [{"cell_id": cell_id, "code": code} for cell_id, code in cells],
            **changes,
        }
        answer = await self.call("POST", "kernels", self.kernel_id, "batches", body=body, ok=ok)
        return [r["request_id"] for r in answer["requests"]] if ok else answer

    async def remove(self, request_id, ok=True):
        generation = (await self.queue())["generation"]
        return await self.call(
            "DELETE", "kernels", self.kernel_id, "queued", request_id, generation=generation, ok=ok
        )

    async def stop(self, operation_id=None):
        view = await self.queue()
        body = {
            "document_id": self.document_id,
            "generation": view["generation"],
            "operation_id": operation_id or f"{view['epoch']}.{uuid.uuid4()}",
        }
        return await self.call("POST", "kernels", self.kernel_id, "stop-after-current", body=body)

    async def result(self, request_id, **options):
        return await self.call("GET", "kernels", self.kernel_id, "results", request_id, **options)

    async def ended(self, request_id):
        async def check():
            result = await self.result(request_id)
            return result if result["ended"] else None

        return await until(check)

    def ran(self):
        """The marks the executed cells left, in order."""
        file = self.root.joinpath("ran")
        return file.read_text() if file.exists() else ""

    def release(self, name="go"):
        self.root.joinpath(name).touch()

    def saved(self, cell_id):
        """A cell as the notebook file has it: its outputs' text and its number."""
        try:
            notebook = json.loads(self.root.joinpath(self.path).read_text())
        except ValueError:
            return None  # Being written.
        cell = next(c for c in notebook["cells"] if c["id"] == cell_id)
        text = "".join("".join(o.get("text", o.get("ename", ""))) for o in cell["outputs"])
        return text, cell["execution_count"]


def mark(name, then=""):
    """Code that leaves a mark, and prints its name."""
    return f"with open('ran', 'a') as f: _ = f.write('{name}')\n{then}\nprint('{name}')"


def gate(name, file="go"):
    """Code that leaves a mark, then waits for a file."""
    return mark(
        name,
        "import os, time\n_end = time.time() + 30\n"
        f"while not os.path.exists('{file}') and time.time() < _end: time.sleep(0.01)",
    )


@pytest.fixture
def raw_fetch(jp_fetch, http_server_client, jp_auth_header, jp_base_url):
    """`jp_fetch`, but a DELETE and a GET take parameters and a POST needs no body."""

    async def _(*parts, params=None, **options):
        return await jp_fetch(*parts, params=params or {}, **options)

    return _


@pytest.fixture
def open_client(raw_fetch, jp_root_dir, jp_serverapp):
    """Writes a notebook and opens a session on it, on a new kernel or a given one."""

    async def _(*cell_ids, path="test.ipynb", kernel_id=None):
        jp_root_dir.joinpath(path).write_text(nbformat.writes(_notebook(*cell_ids), version=4))
        kernel = {"id": kernel_id} if kernel_id else {"name": NATIVE_KERNEL_NAME}
        body = {"path": path, "name": path, "type": "notebook", "kernel": kernel}
        response = await raw_fetch("api", "sessions", method="POST", body=json.dumps(body))
        kernel_id = json.loads(response.body)["kernel"]["id"]
        document_id = jp_serverapp.web_app.settings["file_id_manager"].index(path)
        return Client(raw_fetch, jp_root_dir, kernel_id, document_id, path)

    return _


@pytest.fixture
def stack(jp_serverapp):
    apps = jp_serverapp.extension_manager.extension_apps["jupyterlab_run_queue"]
    return next(iter(apps))._execution_stack


@pytest.fixture
def interruptions(jp_serverapp, stack, monkeypatch):
    """What ends more than a request: interrupts, restarts, workers, dropped clients."""
    calls = []

    def count(owner, name):
        original = getattr(owner, name)

        def wrapper(*args, **kwargs):
            calls.append(name)
            return original(*args, **kwargs)

        monkeypatch.setattr(owner, name, wrapper)

    for name in ("interrupt_kernel", "restart_kernel", "shutdown_kernel"):
        count(jp_serverapp.kernel_manager, name)
    for name in ("_close", "_drop_client"):
        count(stack, name)
    return calls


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
    assert client.saved("A") == ("A\n", 1)
    assert client.saved("B") == ("old\n", 17)
    assert (await client.queue())["requests"] == []
    # Read as often as wanted, by the kernel or by the document.
    by_document = ("documents", client.document_id, "results")
    for request_id in (a, b, c):
        first = await client.result(request_id)
        assert await client.result(request_id) == first
        assert await client.call("GET", *by_document, request_id) == first
    listed = (await client.call("GET", *by_document))["results"]
    assert [r["request_id"] for r in listed] == [b, a, c] or [r["request_id"] for r in listed] == [
        a,
        b,
        c,
    ]
    assert all("outputs" not in r for r in listed)
    assert interruptions == []


@pytest.fixture
def barrier(monkeypatch, stack):
    """Stops the worker just before, or just after, it claims a request."""

    class Barrier:
        reached, passed = asyncio.Event(), asyncio.Event()

        async def wait(self):
            self.reached.set()
            await self.passed.wait()

        def before_claim(self):
            get_client = ExecutionStack._get_client

            async def wrapper(stack, kernel_id):
                client = await get_client(stack, kernel_id)
                if self.armed():
                    await self.wait()
                return client

            monkeypatch.setattr(ExecutionStack, "_get_client", wrapper)

        def after_claim(self):
            resolver = stack._ExecutionStack__resolver
            get_cell = resolver.get_cell

            async def wrapper(cell_id, **options):
                if self.armed():
                    await self.wait()
                return await get_cell(cell_id, **options)

            monkeypatch.setattr(resolver, "get_cell", wrapper)

        armed = staticmethod(lambda: False)

    return Barrier()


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
    assert all(client.saved(cell_id) == ("old\n", 17) for cell_id in kept)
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


async def test_two_notebooks_of_a_kernel_know_nothing_of_each_other(open_client):
    first = await open_client("A", "B")
    second = await open_client("A", "B", path="other.ipynb", kernel_id=first.kernel_id)
    a, b = await first.submit(("A", gate("1")), ("B", mark("2")))
    (other,) = await second.submit(("A", mark("3")))
    await until(lambda: first.ran() == "1")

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
    assert first.ran() == "13"
    await until(lambda: second.saved("A") == ("3\n", 2))
    assert first.saved("A") == ("1\n", 1)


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

    client.release()
    assert (await client.ended(b))["document_updated"] is True
    assert client.ran() == "AB"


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
    service_cell = json.loads(client.root.joinpath(client.path).read_text())["cells"][0]
    assert "jupyterlab_run_queue" not in service_cell["metadata"]


async def test_results_outlive_their_kernel(open_client, raw_fetch):
    client = await open_client("A")
    (request_id,) = await client.submit(("A", mark("A")))
    result = await client.ended(request_id)

    await raw_fetch("api", "kernels", client.kernel_id, method="DELETE")

    assert (await client.queue(ok=False))[0] == 404
    kept = await client.call("GET", "documents", client.document_id, "results", request_id)
    assert kept == result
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
    assert client.saved("A") == ("old\n", 17)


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
    monkeypatch.setattr(stack, "_ExecutionStack__max_result_bytes", 250)

    requests = [(await client.submit(("A", "print('x' * 100)")))[0] for _ in range(3)]
    await client.ended(requests[2])

    listed = (await client.call("GET", "documents", client.document_id, "results"))["results"]
    assert [r["request_id"] for r in listed] == [requests[2]]
