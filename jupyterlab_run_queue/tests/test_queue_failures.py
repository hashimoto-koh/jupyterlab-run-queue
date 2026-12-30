# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The run queue when something goes wrong, on a real kernel."""

import asyncio
import functools
import json
import os
import signal
import uuid
from contextlib import contextmanager

import pytest

from jupyterlab_run_queue import execution_stack
from jupyterlab_run_queue.event_logger import event_logger
from jupyterlab_run_queue.loro_service import LoroCellHandle, path_room_id
from jupyterlab_run_queue.tests.queue_client import (
    TIMEOUT,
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


async def states(client, *request_ids):
    return [(await client.ended(request_id))["state"] for request_id in request_ids]


# -- errors and interrupts (T04)


@pytest.mark.parametrize("tagged", [False, True])
@pytest.mark.parametrize("how", ["error", "interrupt"])
async def test_what_follows_a_failure(open_client, tagged, how):
    """An error stops the cells behind it, unless its cell is tagged; an interrupt always does."""
    client = await open_client("A", "B")
    other = await open_client("A", path="other.ipynb", kernel_id=client.kernel_id)
    code = gate("A") + ("\n1/0" if how == "error" else "")
    tags = ["raises-exception"] if tagged else []
    cells = [
        {"cell_id": "A", "code": code, "tags": tags},
        {"cell_id": "B", "code": mark("B")},
    ]
    a, b = await client.submit(cells=cells)
    (elsewhere,) = await other.submit(("A", mark("O")))
    await until(lambda: client.ran() == "A")

    if how == "error":
        client.release()
    else:
        await client.kernel("interrupt")

    goes_on = tagged and how == "error"
    assert await states(other, elsewhere) == ["succeeded"]
    assert await states(client, a, b) == [
        "failed" if how == "error" else "interrupted",
        "succeeded" if goes_on else "skipped",
    ]
    assert client.ran() == ("ABO" if goes_on else "AO")
    if not goes_on:
        assert await until(lambda: client.saved("B")) == ("old\n", 17)


async def test_an_interrupt_is_not_held_against_the_next_cell(open_client):
    client = await open_client("A", "B")
    caught = mark("A") + "\nimport time\ntry: time.sleep(30)\nexcept KeyboardInterrupt: pass"
    a, b = await client.submit(("A", caught), ("B", "1/0"))
    await until(lambda: client.ran() == "A")

    await client.kernel("interrupt")

    assert await states(client, a, b) == ["succeeded", "failed"]


# -- edits (T05, T17)


async def test_an_edit_reaches_every_waiting_request_of_a_cell(open_client):
    client = await open_client("A", "B")
    a, first = await client.submit(("A", gate("A")), ("B", mark("1")))
    (second,) = await client.submit(("B", mark("1")))
    await until(lambda: client.ran() == "A")

    answer = await client.edit(("B", mark("2")))

    assert answer["edited"] == [
        {"request_id": first, "version": 2},
        {"request_id": second, "version": 2},
    ]
    parts = ("kernels", client.kernel_id, "operations", answer["operation_id"])
    assert await client.call("GET", *parts) == answer
    client.release()
    assert await states(client, a, first, second) == ["succeeded"] * 3
    assert client.ran() == "A22"
    results = [await client.result(r) for r in (a, first, second)]
    assert results[1]["code_digest"] == results[2]["code_digest"] != results[0]["code_digest"]


@pytest.mark.parametrize("operation", ["edit", "remove"])
async def test_an_operation_on_a_queue_that_changed_changes_nothing(open_client, operation):
    """The other page removed a request, or edited it, since this one read the queue."""
    client = await open_client("A", "B", "C")
    _, b, c = await client.submit(("A", gate("A")), ("B", mark("B")), ("C", mark("C")))
    await until(lambda: client.ran() == "A")
    view = await client.queue()
    seen = [{**client.seen(view, cell_id), "code": mark("X")} for cell_id in ("C", "B")]
    await client.edit(("B", mark("2")))

    for cells in (seen, [seen[0], {**seen[1], "requests": [*seen[0]["requests"]]}]):
        call = client.edit if operation == "edit" else client.remove_cells
        status, answer = await call(cells=cells, ok=False)
        assert (status, answer["reason"]) == (409, "queue_changed")

    assert [r["version"] for r in (await client.queue())["requests"]] == [1, 2, 1]
    client.release()
    assert await states(client, b, c) == ["succeeded"] * 2
    assert client.ran() == "A2C"


async def test_removed_cells_do_not_run(open_client, interruptions):
    client = await open_client("A", "B", "C")
    a, b, c = await client.submit(("A", gate("A")), ("B", mark("B")), ("C", mark("C")))
    (again,) = await client.submit(("B", mark("B")))
    await until(lambda: client.ran() == "A")

    answer = await client.remove_cells("B")

    assert answer["removed"] == [b, again]
    client.release()
    assert await states(client, a, b, again, c) == [
        *("succeeded", "cancelled", "cancelled", "succeeded")
    ]
    assert client.ran() == "AC"
    assert interruptions == []


@pytest.mark.parametrize("when", ["before", "after"])
async def test_an_edit_against_the_worker(open_client, barrier, when):
    """The code runs as it was when the request was claimed."""
    getattr(barrier, f"{when}_claim")()
    client = await open_client("A", "B")
    _, b = await client.submit(("A", mark("A")), ("B", mark("1")))
    barrier.armed = lambda: client.ran() == "A"
    await asyncio.wait_for(barrier.reached.wait(), TIMEOUT / 2)
    barrier.armed = lambda: False
    cell = {"cell_id": "B", "requests": [{"request_id": b, "version": 1}], "code": mark("2")}

    answer = await client.edit(cells=[cell], ok=False)
    barrier.passed.set()

    await client.ended(b)
    if when == "before":
        assert answer[0] == 200
        assert client.ran() == "A2"
    else:
        assert (answer[0], answer[1]["reason"]) == (409, "queue_changed")
        assert client.ran() == "A1"


# -- inputs (T08, T17)


async def test_an_input_is_answered_once(open_client, caplog):
    client = await open_client("A", "B")
    code = "a = input('Name? ')\nb = input('Again? ')\n" + mark("A", "print(a + b)")
    a, b = await client.submit(("A", code), ("B", mark("B")))

    async def waiting(*known):
        result = await client.result(a)
        return result if result["input_id"] not in (None, *known) else None

    first = await until(waiting)
    assert (first["state"], first["input"]["prompt"]) == ("waiting_input", "Name? ")
    view = await client.queue()
    assert [(r["state"], r["input_id"]) for r in view["requests"]] == [
        ("waiting_input", first["input_id"]),
        ("queued", None),
    ]
    # Two pages answer; and one answers another request.
    answers = await asyncio.gather(
        *(client.answer(a, first["input_id"], value, ok=False) for value in ("secret-1", "x"))
    )
    assert sorted(status for status, _ in answers) == [200, 409]
    second = await until(lambda: waiting(first["input_id"]))
    assert second["input"]["prompt"] == "Again? "
    assert (await client.answer(a, first["input_id"], "late", ok=False))[0] == 409
    assert (await client.answer(b, second["input_id"], "other", ok=False))[0] == 409
    await client.answer(a, second["input_id"], "")

    assert await states(client, a, b) == ["succeeded"] * 2
    assert client.ran() == "AB"
    assert "secret-1" not in caplog.text


async def test_an_input_of_the_first_cell_is_not_lost(open_client, stack, monkeypatch):
    """The kernel drops what it asks a client whose channel is not connected."""
    client = await open_client("A")

    async def relay(reader, writer):
        async def copy(source, target):
            while data := await source.read(65536):
                target.write(data)
                await target.drain()
            target.close()

        # The network is slow for this channel only.
        await asyncio.sleep(0.5)
        there = await asyncio.open_connection("127.0.0.1", port)
        await asyncio.gather(copy(reader, there[1]), copy(there[0], writer))

    server = await asyncio.start_server(relay, "127.0.0.1", 0)
    get_client = stack._get_local_client

    def get_slow_client(kernel_id):
        nonlocal port
        kernel_client = get_client(kernel_id)
        port = kernel_client.stdin_port
        kernel_client.stdin_port = server.sockets[0].getsockname()[1]
        return kernel_client

    port = 0
    monkeypatch.setattr(stack, "_get_local_client", get_slow_client)
    [a] = await client.submit(("A", "print(input('?'))"))

    async def waiting():
        return (await client.result(a))["input_id"]

    await client.answer(a, await until(waiting), "x")
    assert (await client.ended(a))["state"] == "succeeded"
    server.close()


async def test_the_answer_shows_in_the_outputs_and_a_password_does_not(open_client):
    client = await open_client()
    code = "a = input('Name? ')\nimport getpass\nb = getpass.getpass('Key? ')\nprint(len(b))"
    (a,) = await client.submit(("A", code))

    async def waiting(*known):
        result = await client.result(a)
        return result if result["input_id"] not in (None, *known) else None

    first = await until(waiting)
    await client.answer(a, first["input_id"], "Ada")
    second = await until(lambda: waiting(first["input_id"]))
    assert second["input"]["password"] is True
    await client.answer(a, second["input_id"], "secret-2")

    assert await states(client, a) == ["succeeded"]
    outputs = (await client.result(a))["outputs"]
    assert "".join(o["text"] for o in outputs if o["name"] == "stdin") == (
        "Name?  Ada\nKey?  ········\n"
    )
    assert "secret-2" not in json.dumps(outputs)


async def waiting(client, request_id, *known):
    """The input a request waits for, once it is another than the known ones."""

    async def asked():
        result = await client.result(request_id)
        return result if result["input_id"] not in (None, *known) else None

    return (await until(asked))["input_id"]


@pytest.mark.parametrize("where", ["check", "send"])
async def test_an_input_that_was_not_sent_can_be_answered_again(
    open_client, stack, monkeypatch, caplog, where
):
    client = await open_client("A")
    (a,) = await client.submit(("A", "print(input('?'))"))
    input_id = await waiting(client, a)
    kernel_client = stack._ExecutionStack__kernel_clients[client.kernel_id]

    def fail(*args):
        raise ConnectionError(*args)

    with monkeypatch.context() as patch:
        if where == "check":
            patch.setattr(kernel_client.stdin_channel, "msg_ready", fail)
        else:
            patch.setattr(kernel_client, "input", fail)
        status, _ = await client.answer(a, input_id, "secret-3", ok=False)

    assert status == 500
    result = await client.result(a)
    assert (result["state"], result["input_id"]) == ("waiting_input", input_id)
    assert result["outputs"] == []
    await client.answer(a, input_id, "again")
    assert await states(client, a) == ["succeeded"]
    assert (await client.result(a))["outputs"][-1]["text"] == "again\n"
    assert "secret-3" not in caplog.text


async def test_an_answer_does_not_reach_the_next_input(open_client, stack, monkeypatch):
    """The cell is interrupted, and asks for something else, while the answer is on its way."""
    client = await open_client("A")
    code = "try: input('1?')\nexcept KeyboardInterrupt: pass\nprint(input('2?'))"
    (a,) = await client.submit(("A", code))
    first = await waiting(client, a)
    channel = stack._ExecutionStack__kernel_clients[client.kernel_id].stdin_channel
    msg_ready, reached, passed = channel.msg_ready, asyncio.Event(), asyncio.Event()

    async def held():
        ready = await msg_ready()
        reached.set()
        await passed.wait()
        return ready

    monkeypatch.setattr(channel, "msg_ready", held)
    late = asyncio.ensure_future(client.answer(a, first, "for the first", ok=False))
    await reached.wait()
    await client.kernel("interrupt")
    second = await waiting(client, a, first)
    passed.set()

    status, answer = await late
    assert (status, answer.get("reason")) == (409, "no_pending_input")
    assert (await client.result(a))["input_id"] == second
    await client.answer(a, second, "for the second")
    assert await states(client, a) == ["succeeded"]
    texts = "".join(o["text"] for o in (await client.result(a))["outputs"])
    assert "for the second" in texts
    assert "for the first" not in texts


# -- requests that are not sent (T02, T08)


@pytest.mark.parametrize("when", ["before", "during"])
async def test_a_cell_that_was_not_sent_keeps_its_outputs(open_client, stack, monkeypatch, when):
    """Whether the kernel got it is only in doubt when the sending itself fails."""
    client = await open_client("A", "B")
    other = await open_client("A", path="other.ipynb", kernel_id=client.kernel_id)
    sent = []
    get_client = execution_stack.ExecutionStack._get_client

    async def wrapper(stack, kernel_id):
        kernel_client = await get_client(stack, kernel_id)
        if when == "during" and not sent:
            execute = kernel_client.execute

            def fail(*args, **options):
                sent.append(when)
                kernel_client.execute = execute
                raise ConnectionError

            kernel_client.execute = fail
        return kernel_client

    async def moved(document_id, kernel_id):
        if when == "before" and not sent:
            sent.append(when)
            raise ConnectionError
        return False

    monkeypatch.setattr(execution_stack.ExecutionStack, "_get_client", wrapper)
    monkeypatch.setattr(stack, "_ExecutionStack__moved", moved)
    a, b = await client.submit(("A", mark("A")), ("B", mark("B")))
    (elsewhere,) = await other.submit(("A", mark("O")))

    assert await states(other, elsewhere) == ["succeeded"]
    assert await states(client, a, b) == (
        ["cancelled", "succeeded"] if when == "before" else ["lost", "skipped"]
    )
    assert client.ran() == ("BO" if when == "before" else "O")
    assert await until(lambda: client.saved("A")) == ("old\n", 17)
    assert (await client.result(a))["delivered"] is False


async def test_a_listener_that_fails_does_not_lose_the_cell(open_client, monkeypatch):
    client = await open_client("A", "B")

    def fail(**event):
        raise RuntimeError

    monkeypatch.setattr(event_logger, "emit", fail)
    a, b = await client.submit(("A", mark("A")), ("B", mark("B")))

    assert await states(client, a, b) == ["succeeded"] * 2
    assert client.ran() == "AB"
    await until(lambda: client.saved("A") == ("A\n", 1))


@pytest.mark.parametrize("fails", ["enter", "exit"])
async def test_a_cell_that_cannot_be_reset_still_runs(open_client, monkeypatch, fails):
    client = await open_client("A", "B")
    failed = []

    @contextmanager
    def transaction(self):
        failed.append(self)
        if fails == "exit":
            yield
        raise RuntimeError

    monkeypatch.setattr(LoroCellHandle, "transaction", transaction)
    a, b = await client.submit(("A", mark("A")), ("B", mark("B")))

    assert await states(client, a, b) == ["succeeded"] * 2
    assert failed
    assert client.ran() == "AB"
    results = ("documents", client.document_id, "results")
    for request_id, name in ((a, "A"), (b, "B")):
        result = await client.call("GET", *results, request_id, outputs="all")
        assert [output["text"] for output in result["outputs"]] == [f"{name}\n"]
        assert result["outputs_incomplete"] is False


# -- kernels that go (T08)


async def test_a_kernel_that_dies_is_started_again_without_its_requests(open_client):
    client = await open_client("A", "B")
    killed = mark("A", "import os, signal\nos.kill(os.getpid(), signal.SIGKILL)")
    a, b = await client.submit(("A", killed), ("B", mark("B")))
    documents = ("documents", client.document_id, "results")

    async def ended():
        results = (await client.call("GET", *documents))["results"]
        return {r["request_id"]: r["state"] for r in results} if len(results) == 2 else None

    assert await until(ended) == {a: "lost", b: "cancelled"}

    async def ready():
        return (await client.queue(ok=False))[0] == 200

    await until(ready)
    (new,) = await client.submit(("B", mark("N")))
    assert await states(client, new) == ["succeeded"]
    assert client.ran() == "AN"


async def test_a_kernel_nothing_starts_again_ends_its_requests(
    open_client, jp_serverapp, monkeypatch
):
    client = await open_client("A", "B")
    monkeypatch.setattr(execution_stack, "DEAD_KERNEL_TIMEOUT", 1)
    a, b = await client.submit(("A", gate("A")), ("B", mark("B")))
    await until(lambda: client.ran() == "A")
    manager = jp_serverapp.kernel_manager.get_kernel(client.kernel_id)
    manager.stop_restarter()

    os.kill(manager.provisioner.pid, signal.SIGKILL)

    documents = ("documents", client.document_id, "results")

    async def ended():
        results = (await client.call("GET", *documents))["results"]
        return {r["request_id"]: r["state"] for r in results} if len(results) == 2 else None

    assert await until(ended) == {a: "lost", b: "cancelled"}


async def test_an_idle_kernel_that_restarts_leaves_no_client(open_client, stack):
    client = await open_client("A")
    await client.ended((await client.submit(("A", mark("A"))))[0])
    clients = stack._ExecutionStack__kernel_clients
    assert client.kernel_id in clients

    await client.kernel("restart")

    await until(lambda: client.kernel_id not in clients)
    (new,) = await client.submit(("A", mark("N")))
    assert await states(client, new) == ["succeeded"]


async def test_a_notebook_connected_to_another_kernel_leaves_the_queue(
    open_client, jp_serverapp, monkeypatch
):
    """The kernel goes on for the others: only the requests of the notebook go."""
    client = await open_client("A", "B")
    other = await open_client("A", path="other.ipynb", kernel_id=client.kernel_id)
    a, b = await client.submit(("A", gate("A")), ("B", mark("B")))
    (elsewhere,) = await other.submit(("A", mark("O")))
    (late,) = await client.submit(("A", mark("L")))
    await until(lambda: client.ran() == "A")
    sessions = await jp_serverapp.session_manager.list_sessions()
    for session in sessions:
        if session["path"] == client.path:
            session["kernel"] = {"id": str(uuid.uuid4())}

    async def list_sessions():
        return sessions

    monkeypatch.setattr(jp_serverapp.session_manager, "list_sessions", list_sessions)
    client.release()

    assert await states(other, elsewhere) == ["succeeded"]
    assert other.ran() == "AO"
    results = (await client.call("GET", "documents", client.document_id, "results"))["results"]
    assert {r["request_id"]: r["state"] for r in results} == {
        a: "succeeded",
        b: "cancelled",
        late: "cancelled",
    }


# -- documents (T13)


async def test_a_renamed_notebook_gets_its_outputs(open_client, raw_fetch):
    """Renamed while a cell runs, with another notebook put in its place."""
    client = await open_client("A", "B", "C")
    a, b, c = await client.submit(("A", gate("A")), ("B", mark("B")), ("C", mark("C")))
    await until(lambda: client.ran() == "A")

    def whole():
        """The file, which may just be written."""
        text = client.root.joinpath(client.path).read_text()
        try:
            return json.loads(text) and text
        except ValueError:
            return None

    was = await until(whole)
    before = [await until(functools.partial(client.saved, cell_id)) for cell_id in "ABC"]

    await raw_fetch(
        *("api", "contents", client.path),
        method="PATCH",
        body=json.dumps({"path": "renamed.ipynb"}),
    )
    client.root.joinpath(client.path).write_text(was)
    client.path = "renamed.ipynb"
    client.release()

    assert await states(client, a, b, c) == ["succeeded"] * 3
    await until(lambda: client.saved("C") == ("C\n", 3))
    assert await until(lambda: client.saved("A")) == ("A\n", 1)
    client.path = "test.ipynb"
    for cell_id, cell in zip("ABC", before, strict=True):
        assert await until(functools.partial(client.saved, cell_id)) == cell
    replaced = await client.fetch(*("api", "loro", "session", client.path), method="PUT", body="{}")
    stranger = json.loads(replaced.body)["roomId"]
    assert stranger != client.document_id
    listed = await client.call("GET", "documents", stranger, "results")
    assert listed["results"] == []
    parts = ("documents", stranger, "results", a)
    assert (await client.call("GET", *parts, ok=False))[0] == 404


async def test_without_file_ids_no_notebook_gets_the_results_of_another(
    open_client, jp_serverapp, stack
):
    """An id made from the path is also that of the notebook that takes its place."""
    client = await open_client("A")
    was = client.document_id
    await client.ended((await client.submit(("A", mark("A"))))[0])
    client.document_id = path_room_id(client.path)
    # Kept by a server that named its notebooks so.
    old = str(uuid.uuid4())
    described = stack.store.of_document(was)[0]
    meta = {**described, "request_id": old, "document_id": client.document_id}
    stack.store.keep(meta, "[]")
    jp_serverapp.web_app.settings.pop("file_id_manager")

    status, answer = await client.submit(("A", mark("B")), ok=False)
    assert (status, answer["reason"]) == (409, "no_file_id")
    assert "jupyter server extension enable jupyter_server_fileid" in answer["message"]
    for metadata in ({"document_id": client.document_id}, {"document_path": client.path}):
        refused = await client.fetch(
            *("api", "kernels", client.kernel_id, "execute"),
            method="POST",
            body=json.dumps({"code": mark("C"), "metadata": {"cell_id": "A", **metadata}}),
            raise_error=False,
        )
        assert refused.code == 409
    assert (await client.queue())["requests"] == []
    documents = ("documents", client.document_id, "results")
    for query in ({}, {"latest": "1"}, {"request_id": old}):
        listed = await client.call("GET", *documents, **query)
        assert (listed["results"], listed["expired"]) == ([], [])
    assert (await client.call("GET", *documents, old, ok=False))[0] == 404
    assert client.ran() == "A"


async def test_a_copy_made_meanwhile_is_a_notebook_of_its_own(open_client, raw_fetch):
    """A copy has the same cell ids, and its own queue and results."""
    client = await open_client("A", "B")
    a, b = await client.submit(("A", gate("A")), ("B", mark("B")))
    await until(lambda: client.ran() == "A")
    # The copy says that A runs, too, until it is opened.
    await until(lambda: a in client.root.joinpath(client.path).read_text())

    copied = await raw_fetch(
        *("api", "contents"), method="POST", body=json.dumps({"copy_from": client.path})
    )
    copy = json.loads(copied.body)["path"]
    room = await client.fetch(*("api", "loro", "session", copy), method="PUT", body="{}")
    stranger = json.loads(room.body)["roomId"]
    await until(lambda: a not in client.root.joinpath(copy).read_text())
    assert a in client.root.joinpath(client.path).read_text()
    before = client.root.joinpath(copy).read_text()
    client.release()

    assert await states(client, a, b) == ["succeeded"] * 2
    await until(lambda: client.saved("B") == ("B\n", 2))
    assert stranger != client.document_id
    assert (await client.call("GET", "documents", stranger, "results"))["results"] == []
    assert client.root.joinpath(copy).read_text() == before


async def test_a_cell_deleted_while_it_runs(open_client, jp_serverapp):
    client = await open_client("A", "B")
    a, b = await client.submit(("A", gate("A")), ("B", mark("B")))
    await until(lambda: client.ran() == "A")
    server = jp_serverapp.web_app.settings["run_queue_loro_service"].server
    writer = server.writer(server.get_room("notebook", client.document_id))
    with writer.transaction():
        writer.model.delete_cell("A")

    client.release()

    assert await states(client, a, b) == ["succeeded"] * 2
    result = await client.result(a)
    assert result["document_updated"] is False
    assert result["outputs"][0]["text"] == "A\n"
    assert (await client.result(b))["document_updated"] is True


async def test_a_document_that_cannot_be_written_does_not_stop_the_code(
    open_client, stack, monkeypatch
):
    client = await open_client("A", "B")
    resolver = stack._ExecutionStack__resolver
    get_cell = resolver.get_cell

    async def broken(cell_id, **options):
        cell = await get_cell(cell_id, **options)
        if cell_id == "A":

            def fail(output):
                raise RuntimeError

            cell.append_output = fail
        return cell

    monkeypatch.setattr(resolver, "get_cell", broken)

    a, b = await client.submit(("A", mark("A")), ("B", mark("B")))

    assert await states(client, a, b) == ["succeeded"] * 2
    assert (await client.result(a))["document_updated"] is False
    assert (await client.result(a))["outputs"][0]["text"] == "A\n"


# -- replies and ends that are lost (T16)


@pytest.fixture
def lose(monkeypatch):
    """Loses the messages of the kernel that `lose.which(channel, message)` says."""

    class Lose:
        which = staticmethod(lambda channel, message: False)

        @staticmethod
        def first(matches):
            """Loses the first message that matches."""
            lost = []

            def which(channel, message):
                if lost or not matches(channel, message):
                    return False
                lost.append(True)
                return True

            Lose.which = which

    def losing(receive, channel):
        async def get():
            while True:
                message = await receive()
                if not Lose.which(channel, message):
                    return message

        return get

    get_client = execution_stack.ExecutionStack._get_client
    wrapped = set()

    async def wrapper(stack, kernel_id):
        client = await get_client(stack, kernel_id)
        if id(client) not in wrapped:
            wrapped.add(id(client))
            for channel in ("shell", "iopub"):
                name = f"get_{channel}_msg"
                setattr(client, name, losing(getattr(client, name), channel))
        return client

    monkeypatch.setattr(execution_stack.ExecutionStack, "_get_client", wrapper)
    return Lose


@pytest.fixture
def quick(stack, monkeypatch):
    monkeypatch.setattr(stack, "_ExecutionStack__execute_reply_timeout", 0.5)


@pytest.mark.parametrize(
    "code,tags,state,after",
    [
        ("", [], "lost", "succeeded"),
        ("1/0", [], "failed", "skipped"),
        ("1/0", ["raises-exception"], "failed", "succeeded"),
    ],
)
async def test_a_lost_reply(open_client, lose, quick, code, tags, state, after):
    """T16-A: the cell is over; an error is seen in its outputs, success is not."""
    client = await open_client("A", "B")
    first = mark("A") + "\n" + code
    lose.first(
        lambda channel, message: (
            channel == "shell" and message["header"]["msg_type"] == "execute_reply"
        )
    )

    a, b = await client.submit(
        cells=[
            {"cell_id": "A", "code": first, "tags": tags},
            {"cell_id": "B", "code": mark("B")},
        ]
    )

    assert await states(client, a, b) == [state, after]
    result = await client.result(a)
    assert "reply" in result["detail"]
    assert result["execution_count"] == 1
    assert result["outputs"][0]["text"] == "A\n"
    assert client.ran() == ("AB" if after == "succeeded" else "A")
    await until(lambda: (client.saved("A") or [None, None])[1] == 1)


@pytest.mark.parametrize("tagged", [False, True])
async def test_a_lost_reply_after_an_interrupt(open_client, lose, quick, tagged):
    """T16-A: the interrupt is known, if not what the cell made of it."""
    client = await open_client("A", "B")
    other = await open_client("A", path="other.ipynb", kernel_id=client.kernel_id)
    lose.first(
        lambda channel, message: (
            channel == "shell" and message["header"]["msg_type"] == "execute_reply"
        )
    )
    caught = mark("A") + "\nimport time\ntry: time.sleep(30)\nexcept KeyboardInterrupt: pass"
    tags = ["raises-exception"] if tagged else []
    a, b = await client.submit(
        cells=[
            {"cell_id": "A", "code": caught, "tags": tags},
            {"cell_id": "B", "code": mark("B")},
        ]
    )
    (elsewhere,) = await other.submit(("A", mark("O")))
    await until(lambda: client.ran() == "A")

    await client.kernel("interrupt")

    assert await states(client, a, b) == ["lost", "skipped"]
    assert await states(other, elsewhere) == ["succeeded"]
    assert client.ran() == "AO"


@pytest.mark.parametrize(
    "code,state,after", [("", "succeeded", "succeeded"), ("1/0", "failed", "skipped")]
)
async def test_a_lost_end_of_the_outputs(open_client, lose, quick, code, state, after):
    """T16-C: the reply says how it went; some outputs may be missing."""
    client = await open_client("A", "B")
    lose.first(
        lambda channel, message: (
            channel == "iopub"
            and message["content"].get("execution_state") == "idle"
            and message["parent_header"].get("msg_type") == "execute_request"
        )
    )

    a, b = await client.submit(("A", mark("A") + "\n" + code), ("B", mark("B")))

    assert await states(client, a, b) == [state, after]
    results = [await client.result(r) for r in (a, b)]
    assert [r["outputs_incomplete"] for r in results] == [True, False]
    assert client.ran() == ("AB" if after == "succeeded" else "A")


async def test_a_silent_cell_has_no_limit(open_client, quick):
    client = await open_client("A")
    (a,) = await client.submit(("A", "import time; time.sleep(2)"))

    assert await states(client, a) == ["succeeded"]
    assert (await client.result(a))["outputs_incomplete"] is False


async def test_a_broken_connection(open_client, lose):
    """T16-B: what the cell did is not known. Its notebook stops, the others go on."""
    client = await open_client("A", "B")
    other = await open_client("A", path="other.ipynb", kernel_id=client.kernel_id)
    broken = []

    def which(channel, message):
        if channel == "iopub" and message["content"].get("text") == "tick\n" and not broken:
            broken.append(True)
            raise ConnectionError
        return False

    lose.which = which
    a, b = await client.submit(("A", "print('tick', flush=True)\n" + gate("A")), ("B", mark("B")))
    (elsewhere,) = await other.submit(("A", mark("O")))

    assert await states(client, a, b) == ["lost", "skipped"]
    # Nothing is taken for done while the kernel still runs the first cell.
    await until(lambda: client.ran() == "A")
    assert (await other.result(elsewhere))["ended"] is None
    client.release()

    assert await states(other, elsewhere) == ["succeeded"]
    assert client.ran() == "AO"


async def test_a_worker_that_fails_leaves_nothing_waiting(open_client, stack, monkeypatch):
    client = await open_client("A", "B")

    def fail(*args):
        raise RuntimeError

    monkeypatch.setattr(execution_stack, "ExecutionDisplays", fail)
    a, b = await client.submit(("A", mark("A")), ("B", mark("B")))
    assert await states(client, a, b) == ["cancelled"] * 2
    monkeypatch.undo()

    (new,) = await client.submit(("A", mark("N")))
    assert await states(client, new) == ["succeeded"]
    assert client.ran() == "N"


# -- displays (T07)


async def test_a_display_is_updated_where_it_is_shown(open_client):
    client = await open_client("A", "B", "C")
    other = await open_client("A", path="other.ipynb", kernel_id=client.kernel_id)
    show = "from IPython.display import display, update_display, HTML\n"
    text = "display({'text/plain': '%s'}, raw=True, display_id='d');"
    a, a_other, b = (
        (await client.submit(("A", show + "print('x')\n" + text % "one")))[0],
        (await other.submit(("A", text % "elsewhere")))[0],
        (await client.submit(("B", text % "two")))[0],
    )
    update = "update_display({'text/plain': '%s'}, raw=True, display_id='d');"
    (c,) = await client.submit(("C", update % "three"))
    await client.ended(c)

    def shown(cell_id, notebook):
        cells = notebook.cells() or [{"id": cell_id, "outputs": []}]
        outputs = next(cell for cell in cells if cell["id"] == cell_id)["outputs"]
        return ["".join(o["data"]["text/plain"]) for o in outputs if "data" in o]

    await until(lambda: shown("A", client) == shown("B", client) == ["three"])
    # Another notebook of the kernel has its own.
    assert await until(lambda: shown("A", other)) == ["elsewhere"]

    async def kept():
        results = [await client.ended(request_id) for request_id in (a, b)]
        return [r["outputs"][-1]["data"]["text/plain"] for r in results] == ["three"] * 2

    await until(kept)

    # Run again without it, the cell is not updated any more.
    (again,) = await client.submit(("A", "print('y')"))
    (last,) = await client.submit(("C", update % "four"))
    await client.ended(last)
    await until(lambda: shown("B", client) == ["four"])
    assert shown("A", client) == []
    assert (await client.result(again))["outputs"][0]["text"] == "y\n"
    assert (await other.result(a_other))["outputs"][0]["data"]["text/plain"] == "elsewhere"


async def test_outputs_are_cleared_when_the_next_one_comes(open_client):
    client = await open_client("A", "B", "C")
    clear = "from IPython.display import clear_output\nprint('1')\nclear_output(wait=%s)\n"

    a, b, c = await client.submit(
        ("A", clear % True), ("B", clear % True + "print('2')"), ("C", clear % False)
    )

    results = [await client.ended(r) for r in (a, b, c)]
    texts = ["".join(o["text"] for o in r["outputs"]) for r in results]
    assert texts == ["1\n", "2\n", ""]
    # A page that hid what the user cleared has to know that this was the code.
    assert [r["clears"] for r in results] == [0, 1, 1]
    await until(lambda: client.saved("C") == ("", 3))
    for cell_id, text in (("A", "1\n"), ("B", "2\n")):
        assert (await until(functools.partial(client.saved, cell_id)))[0] == text

    code = "from IPython.display import clear_output\nclear_output()\nprint('3')\nclear_output()"
    (last,) = await client.submit(("A", code))
    result = await client.ended(last)
    assert result["clears"] == 2


# -- limits (T03, T14)


async def test_a_full_queue_refuses_the_whole_batch(open_client, stack, monkeypatch):
    client = await open_client("A")
    await client.submit(("A", gate("A")), ("A", mark("1")))
    queue = stack.queue(client.kernel_id)
    monkeypatch.setattr(queue, "limits", type(queue.limits)(requests=3))

    status, answer = await client.submit(("A", mark("2")), ("A", mark("3")), ok=False)

    assert (status, answer["reason"]) == (429, "queue_full")
    assert answer["retry_after"] > 0
    old = await client.fetch(
        *("api", "kernels", client.kernel_id, "execute"),
        method="POST",
        body=json.dumps({"code": mark("4")}),
        raise_error=False,
    )
    assert old.code == 202
    refused = await client.fetch(
        *("api", "kernels", client.kernel_id, "execute"),
        method="POST",
        body=json.dumps({"code": mark("5")}),
        raise_error=False,
    )
    assert refused.code == 429
    assert int(refused.headers["Retry-After"]) > 0
    client.release()
    await until(lambda: client.ran() == "A14")


async def test_requests_can_be_taken_out_when_operations_are_refused(
    open_client, stack, monkeypatch
):
    client = await open_client("A")
    await client.submit(("A", gate("A")), ("A", mark("1")))
    await until(lambda: client.ran() == "A")
    queue = stack.queue(client.kernel_id)
    monkeypatch.setattr(queue, "limits", type(queue.limits)(operations=2, reserved=0.5))

    status, answer = await client.submit(("A", mark("2")), ok=False)
    assert (status, answer["reason"]) == (429, "too_many_operations")
    assert 0 < answer["retry_after"] <= 600

    assert len((await client.stop())["removed"]) == 1
    client.release()


# -- what is written down (T15)


async def test_code_and_outputs_are_not_logged(open_client, caplog):
    client = await open_client("A", "B")
    events = []

    async def listener(logger, schema_id, data):
        events.append(data)

    schema = "https://events.jupyter.org/jupyterlab_run_queue/cell_execution/v1"
    event_logger.add_listener(schema_id=schema, listener=listener)
    with caplog.at_level("DEBUG"):
        a, b = await client.submit(
            ("A", "print('secret-output')  # secret-code"),
            ("B", "raise ValueError('secret-error')"),
        )
        assert await states(client, a, b) == ["succeeded", "failed"]
        location = ("api", "kernels", client.kernel_id, "requests", b)
        await client.fetch(*location, raise_error=False)
        await until(lambda: len(events) == 4)
    event_logger.remove_listener(schema_id=schema, listener=listener)

    ours = [r.getMessage() for r in caplog.records if "jupyterlab_run_queue" in r.name]
    assert ours
    assert not [message for message in ours if "secret" in message]
    assert "secret" not in json.dumps(events)
    assert [e.get("kernel_error") for e in events if e["event_type"] == "execution_end"] == [
        "",
        "ValueError",
    ]
