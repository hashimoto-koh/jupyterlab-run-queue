# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The queue, when anything is asked of it in any order, and again.

A story follows from its seed. `RUN_QUEUE_SEEDS=5000 pytest -k model` tells more
of them; a failure names the seed.
"""

import asyncio
import os
import random
import uuid

import pytest

from jupyterlab_run_queue.run_queue import Cell, KernelQueue, Limits, QueueError, Seen
from jupyterlab_run_queue.tests.queue_client import (
    denied,  # noqa: F401 - fixture
    jp_server_config,  # noqa: F401 - fixture
    mark,
    open_client,  # noqa: F401 - fixture
    raw_fetch,  # noqa: F401 - fixture
    until,
)

# Fixtures are imported, and named by the tests that use them.
# ruff: noqa: F811

SEEDS = int(os.environ.get("RUN_QUEUE_SEEDS", "150"))
DOCUMENTS = ("one", "two")
CELLS = ("A", "B", "C")


class Story:
    """Does things to a queue, and to a list that is as simple as can be."""

    def __init__(self, seed):
        self.random = random.Random(seed)  # noqa: S311
        self.now = 0.0
        self.limits = Limits(
            requests=self.random.choice([4, 1000]),
            code_bytes=self.random.choice([60, 10**6]),
            operations=self.random.choice([5, 10**5]),
            operation_bytes=self.random.choice([4000, 10**7]),
        )
        self.over = []
        self.queue = KernelQueue(
            "kernel",
            epoch_lifetime=100,
            limits=self.limits,
            on_end=self.over.append,
            clock=lambda: self.now,
        )
        # The requests that wait: id, document, cell, version and code.
        self.waiting = []
        self.running = None
        self.ran = []
        self.all = {}
        # What was asked for with an id: the call, and its answer if it was done.
        self.asked = []
        self.count = 0

    def snapshot(self):
        queue = self.queue
        return (
            [(r.request_id, r.version, r.cell.code, r.state) for r in queue.requests()],
            queue.revision,
            len(self.over),
        )

    def ask(self, call):
        """Do it. What is refused changes nothing."""
        before = self.snapshot()
        try:
            return call(), None
        except QueueError as error:
            assert self.snapshot() == before
            return None, error.reason

    def operation(self, document):
        self.count += 1
        return f"{self.queue.view(document)['epoch']}.{self.count:08}"

    def code(self):
        self.count += 1
        return f"code {self.count}" + "." * self.random.randrange(20)

    def seen(self, document, cell_id):
        versions = {
            r["request_id"]: r["version"]
            for r in self.queue.view(document)["requests"]
            if r["cell_id"] == cell_id and r["state"] == "queued"
        }
        if self.random.random() < 0.1:
            # Another page was there first.
            versions = {key: version + 1 for key, version in versions.items()} or {"x": 1}
        return Seen(cell_id, versions)

    def of(self, document, cell_id=None):
        return [r for r in self.waiting if r[1] == document and cell_id in (None, r[2])]

    def new_operation(self):
        """An operation with an id, and what it does to the list."""
        queue, document = self.queue, self.random.choice(DOCUMENTS)
        operation_id, generation = self.operation(document), queue.generation
        kind = self.random.choice(["submit", "submit", "submit", "stop", "edit", "remove"])
        if kind == "submit":
            cells = [
                Cell(self.code(), self.random.choice(CELLS))
                for _ in range(self.random.randint(1, 4))
            ]

            def expected(answer):
                assert [r["cell_id"] for r in answer["requests"]] == [c.cell_id for c in cells]
                for named, cell in zip(answer["requests"], cells, strict=True):
                    request = [named["request_id"], document, cell.cell_id, 1, cell.code]
                    assert request[0] not in self.all
                    self.all[request[0]] = request
                    self.waiting.append(request)

            return (
                lambda: queue.submit(document, operation_id, generation, cells),
                expected,
            )
        if kind == "stop":

            def expected(answer):
                gone = self.of(document)
                assert answer["removed"] == [r[0] for r in gone]
                self.waiting = [r for r in self.waiting if r not in gone]

            return (
                lambda: queue.stop_after_current(document, operation_id, generation),
                expected,
            )
        cells = self.random.sample(CELLS, self.random.randint(1, 2))
        seen = [self.seen(document, cell_id) for cell_id in cells]

        def as_seen():
            for item in seen:
                found = {r[0]: r[3] for r in self.of(document, item.cell_id)}
                assert found == dict(item.versions)

        if kind == "remove":

            def expected(answer):
                as_seen()
                gone = [r for cell_id in cells for r in self.of(document, cell_id)]
                assert answer["removed"] == [r[0] for r in gone]
                self.waiting = [r for r in self.waiting if r not in gone]

            return (
                lambda: queue.remove_cells(document, operation_id, generation, seen),
                expected,
            )
        edits = [(item, self.code(), None) for item in seen]

        def expected(answer):
            as_seen()
            for item, code, _ in edits:
                for request in self.of(document, item.cell_id):
                    request[3] += 1
                    request[4] = code
                    assert {"request_id": request[0], "version": request[3]} in answer["edited"]

        return lambda: queue.edit(document, operation_id, generation, edits), expected

    def step(self):
        queue = self.queue
        what = self.random.random()
        if what < 0.45:
            call, expected = self.new_operation()
            answer, reason = self.ask(call)
            if answer is not None:
                expected(answer)
            else:
                assert reason in ("queue_full", "too_many_operations", "queue_changed")
            self.asked.append([call, expected, answer, self.now])
        elif what < 0.65 and self.asked:
            # It comes again, or for the first time after what was asked later.
            asked = self.random.choice(self.asked)
            call, expected, known, since = asked
            before = self.snapshot()
            answer, reason = self.ask(call)
            if known is None:
                # It was refused then: it may be done now, for the first time.
                if answer is not None:
                    expected(answer)
                    asked[2] = answer
            else:
                # An id is good for half the time of its epoch, at least.
                late = self.now - since >= 50
                assert answer == known or (late and reason == "epoch_expired")
                assert self.snapshot()[0] == before[0]
        elif what < 0.75:
            if self.running is None and (request := queue.claim()):
                self.running = self.waiting.pop(0)
                assert request.request_id == self.running[0]
                assert request.cell.code == self.running[4]
                self.ran.append(self.running[0])
                queue.deliver(request)
        elif what < 0.9:
            if self.running:
                state = self.random.choice(["succeeded", "succeeded", "failed", "interrupted"])
                document = self.running[1]
                queue.finish(queue.running, state)
                self.running = None
                if state != "succeeded":
                    self.waiting = [r for r in self.waiting if r[1] != document]
        elif what < 0.95 and self.all:
            named = self.all[self.random.choice(list(self.all))]
            answer, reason = self.ask(lambda: queue.remove(named[1], named[0]))
            assert (answer is not None) == (named in self.waiting), reason
            if answer is not None:
                self.waiting.remove(named)
        else:
            self.now += self.random.choice([1, 20, 60])

    def check(self):
        """The queue is as the list, and counts what it has."""
        queue = self.queue
        assert [
            [r.request_id, r.document_id, r.cell.cell_id, r.version, r.cell.code]
            for r in queue.queued
        ] == self.waiting
        assert (queue.running and queue.running.request_id) == (self.running and self.running[0])
        order = [r.seq for r in queue.requests()]
        assert order == sorted(set(order))
        active = queue.requests()
        assert queue._code_bytes == sum(r.cell.size for r in active)
        assert len(active) <= self.limits.requests
        assert queue._code_bytes <= self.limits.code_bytes
        known = [o for done in queue._operations.values() for o in done.values()]
        assert queue._operation_count == len(known) <= self.limits.operations
        assert queue._operation_bytes == sum(o.size for o in known)
        # Each request ends once, and no request is left out.
        ended = [r.request_id for r in self.over]
        assert len(ended) == len(set(ended))
        assert {*ended, *(r.request_id for r in active)} == set(self.all)
        assert len(self.ran) == len(set(self.ran))


def test_the_queue_is_as_its_model_whatever_is_asked_of_it():
    first = int(os.environ.get("RUN_QUEUE_FIRST", "1"))
    for seed in range(first, first + SEEDS):
        story = Story(seed)
        try:
            for _ in range(120):
                story.step()
                story.check()
            story.queue.close("The kernel is gone.")
            assert not story.queue.requests()
            assert {r.request_id for r in story.over} == set(story.all)
            assert story.queue._code_bytes == 0
        except Exception as error:
            msg = f"The story of seed {seed} went wrong."
            raise AssertionError(msg) from error


@pytest.mark.timeout(60)
@pytest.mark.parametrize("seed", range(1, 1 + int(os.environ.get("RUN_QUEUE_API_SEEDS", "4"))))
async def test_a_kernel_runs_what_is_left_once_and_in_order(open_client, seed):
    """Two notebooks of one kernel, and a network that repeats what is sent."""
    rng = random.Random(seed)  # noqa: S311
    first = await open_client(*CELLS, path="one.ipynb")
    clients = [first, await open_client(*CELLS, path="two.ipynb", kernel_id=first.kernel_id)]
    # By request: its notebook, its cell, and its codes by version.
    known = {}
    names = iter(range(10**6))
    restarts = [rng.random() < 0.5]

    async def read(client):
        """The queue, once the kernel is there."""

        async def view():
            code, answer = await client.queue(ok=False)
            assert code == 200 or answer["reason"] == "kernel_not_ready"
            return answer if code == 200 else None

        return await until(view)

    async def twice(client, method, *parts, body):
        """Send it, and perhaps again at the same time."""
        copies = rng.choice([1, 1, 2, 3])
        answers = await asyncio.gather(
            *(
                client.call(method, "kernels", client.kernel_id, *parts, body=body, ok=False)
                for _ in range(copies)
            )
        )
        done = [answer for code, answer in answers if code < 300]
        # One of them may come after a restart, or after the queue changed.
        assert all(answer == done[0] for answer in done)
        return done[0] if done else None

    async def act(client):
        for _ in range(8):
            view = await read(client)
            what = rng.random()
            name = f"{next(names)} "
            cell_id = rng.choice(CELLS)
            if what < 0.55:
                cells = [
                    {"cell_id": rng.choice(CELLS), "code": mark(f"{next(names)} ")}
                    for _ in range(rng.randint(1, 3))
                ]
                body = {
                    "document_id": client.document_id,
                    "generation": view["generation"],
                    "batch_id": f"{view['epoch']}.{uuid.uuid4()}",
                    "cells": cells,
                }
                if answer := await twice(client, "POST", "batches", body=body):
                    for request, cell in zip(answer["requests"], cells, strict=True):
                        key = request["request_id"]
                        assert key not in known
                        known[key] = (client, cell["cell_id"], {1: cell["code"]}, request["seq"])
            elif what < 0.65:
                await twice(client, "POST", "stop-after-current", body=client.operation(view))
            elif what < 0.75:
                body = {**client.operation(view), "cells": [client.seen(view, cell_id)]}
                await twice(client, "POST", "queued", "remove", body=body)
            elif what < 0.95:
                seen = {**client.seen(view, cell_id), "code": mark(name)}
                if seen["requests"]:
                    body = {**client.operation(view), "cells": [seen]}
                    if answer := await twice(client, "PATCH", "queued", body=body):
                        for request in answer["edited"]:
                            codes = known[request["request_id"]][2]
                            codes[request["version"]] = mark(name)
            elif restarts.pop() if restarts else False:
                await client.kernel("restart")
            await asyncio.sleep(rng.random() * 0.1)

    await asyncio.gather(*(act(client) for client in clients))

    async def idle():
        return not any([(await read(client))["requests"] for client in clients])

    await until(idle, 40)

    async def results():
        """How all ended, before the restart too; None until all is on disk."""
        found = {}
        for client in clients:
            answer = await client.call("GET", "documents", client.document_id, "results")
            found.update({r["request_id"]: r for r in answer["results"]})
        return found if set(known) <= set(found) else None

    results = await until(results)
    assert set(results) == set(known)

    def name_of(key):
        codes = known[key][2]
        return codes[max(codes)].rpartition("print('")[2].split()[0]

    # What ran did so once, in the order the server took it, with the code of its
    # last edit. The one a restart stopped may have run.
    order = sorted(results, key=lambda key: results[key]["started"] or 0)
    done = {key: name_of(key) for key in order if results[key]["state"] == "succeeded"}
    ran = first.ran().split()
    for key in order:
        state = results[key]["state"]
        assert state in ("succeeded", "cancelled", "lost")
        if state == "succeeded" or (state == "lost" and ran[:1] == [name_of(key)]):
            assert ran.pop(0) == name_of(key)
    assert ran == []
    # That is the order in which they were queued, before the restart and after.
    for generation in {r["generation"] for r in results.values()}:
        of_it = [k for k in done if results[k]["generation"] == generation]
        assert of_it == sorted(of_it, key=lambda key: known[key][3])
    # Each cell shows its last run, in the file too.
    for client in clients:
        for cell_id in CELLS:
            runs = [
                key
                for key in order
                if known[key][:2] == (client, cell_id) and results[key]["delivered"]
            ]
            if runs and runs[-1] in done:
                shown = (f"{done[runs[-1]]} \n", results[runs[-1]]["execution_count"])
                await until(lambda c=client, i=cell_id, s=shown: c.saved(i) == s)
