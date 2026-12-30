# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""A client of the run queue routes, and what the tests that use it share."""

import asyncio
import json
import uuid

import nbformat
import pytest
from jupyter_client.kernelspec import NATIVE_KERNEL_NAME
from jupyter_server.auth.authorizer import Authorizer

from jupyterlab_run_queue.execution_stack import ExecutionStack

TIMEOUT = 40
V1 = ("api", "run-queue", "v1")

# What the test authorizer refuses.
DENIED: set[tuple[str, str]] = set()


class _Authorizer(Authorizer):
    def is_authorized(self, handler, user, action, resource):
        return (action, resource) not in DENIED


@pytest.fixture(autouse=True)
def denied():
    DENIED.clear()
    yield DENIED
    DENIED.clear()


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

    async def edit(self, *cells, ok=True, **changes):
        """Change `(cell_id, code)` cells that wait, as the queue is now."""
        view = await self.queue()
        items = [{**self.seen(view, cell_id), "code": code} for cell_id, code in cells]
        return await self.call(
            "PATCH",
            *("kernels", self.kernel_id, "queued"),
            body={**self.operation(view), "cells": items, **changes},
            ok=ok,
        )

    async def remove_cells(self, *cell_ids, ok=True, **changes):
        view = await self.queue()
        items = [self.seen(view, cell_id) for cell_id in cell_ids]
        return await self.call(
            "POST",
            *("kernels", self.kernel_id, "queued", "remove"),
            body={**self.operation(view), "cells": items, **changes},
            ok=ok,
        )

    def operation(self, view):
        return {
            "document_id": self.document_id,
            "generation": view["generation"],
            "operation_id": f"{view['epoch']}.{uuid.uuid4()}",
        }

    @staticmethod
    def seen(view, cell_id):
        """A cell as a list of the queue shows it."""
        requests = [
            {"request_id": r["request_id"], "version": r["version"]}
            for r in view["requests"]
            if r["cell_id"] == cell_id and r["state"] == "queued"
        ]
        return {"cell_id": cell_id, "requests": requests}

    async def answer(self, request_id, input_id, value, ok=True):
        body = {
            "document_id": self.document_id,
            "generation": (await self.queue())["generation"],
            "input_id": input_id,
            "value": value,
        }
        parts = ("kernels", self.kernel_id, "requests", request_id, "input")
        return await self.call("POST", *parts, body=body, ok=ok)

    async def kernel(self, action):
        """A standard action of Jupyter Server: interrupt, restart."""
        parts = ("api", "kernels", self.kernel_id, action)
        await self.fetch(*parts, method="POST", body="{}")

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
        """The result, once it is over and on disk."""

        async def check():
            result = await self.result(request_id)
            return result if result["ended"] and result["saved"] else None

        return await until(check)

    def ran(self):
        """The marks the executed cells left, in order."""
        file = self.root.joinpath("ran")
        return file.read_text() if file.exists() else ""

    def release(self, name="go"):
        self.root.joinpath(name).touch()

    def cells(self):
        """The cells in the notebook file; None while it is written.

        Jupyter writes it in place, and needs the event loop to finish: wait
        with `until`.
        """
        try:
            return json.loads(self.root.joinpath(self.path).read_text())["cells"]
        except ValueError:
            return None

    def saved(self, cell_id):
        """A cell as the notebook file has it: its outputs' text and its number."""
        cells = self.cells()
        if cells is None:
            return None
        cell = next(c for c in cells if c["id"] == cell_id)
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
        settings = jp_serverapp.web_app.settings
        service = settings["run_queue_loro_service"]
        document_id = (
            service.find_room_id(path) if service else settings["file_id_manager"].index(path)
        )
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
