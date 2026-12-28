"""Check which lifecycle signals precede the upstream worker's next dispatch."""

from __future__ import annotations

import asyncio
import json
import sys
from unittest.mock import MagicMock, Mock

from jupyter_client.ioloop.restarter import AsyncIOLoopKernelRestarter
from jupyter_server.services.kernels.kernelmanager import MappingKernelManager, ServerKernelManager
from jupyter_server.services.sessions.sessionmanager import SessionManager
from jupyter_server_nbmodel.execution_stack import ExecutionStack
from tools.phase0.phase0_baseline import KERNEL, TIMEOUT, wait_for


class ControlledManager(ServerKernelManager):
    """Keep the Server and jupyter_client restart paths, replace process operations."""

    def __init__(self):
        super().__init__(kernel_id=KERNEL)
        self._launch_args = {}
        self.events = []
        self.stopping = asyncio.Event()
        self.resume = asyncio.Event()
        self.channel = Channel(self.events)

    def client(self):
        return self.channel

    async def is_alive(self):
        return False  # Trigger an automatic restart when the restarter polls.

    async def _async_shutdown_kernel(self, now=False, restart=False):
        assert restart
        self.events.append("shutdown")
        self.stopping.set()
        await self.resume.wait()

    async def _async_start_kernel(self, **kwargs):
        self.events.append("start")

    def emit(self, schema_id, data):
        assert schema_id.endswith("/kernel_actions/v1")
        assert data["kernel_id"] == KERNEL and data["status"] == "success"
        self.events.append(data["action"])


class Channel:
    """Record sends only. A delayed reply can arrive while the manager restarts."""

    allow_stdin = False

    def __init__(self, events):
        self.events = events
        self.started = asyncio.Event()
        self.reply = asyncio.Event()
        self.sent = asyncio.Event()

    async def wait_for_ready(self):
        pass

    def stop_channels(self):
        pass

    async def execute_interactive(self, code, output_hook, stdin_hook):
        self.events.append(code)
        if code == "A":
            self.started.set()
            await self.reply.wait()
        else:
            self.sent.set()
        return {"content": {"execution_count": 1, "status": "ok"}}


async def trace(automatic, during):
    manager = ControlledManager()
    restarter = AsyncIOLoopKernelRestarter(kernel_manager=manager, random_ports_until_alive=False)
    restarter.add_callback(lambda: manager.events.append("callback"), "restart")
    stack = ExecutionStack(Mock(get_kernel=Mock(return_value=manager)), resolver=None)
    channel = manager.channel
    restart = None
    try:
        a = stack.put(KERNEL, "A", {"cell_id": "A"})
        await channel.started.wait()
        b = stack.put(KERNEL, "B", {"cell_id": "B"})
        restart = asyncio.create_task(restarter.poll() if automatic else manager.restart_kernel())
        await manager.stopping.wait()
        if during:
            channel.reply.set()
            await channel.sent.wait()
        manager.resume.set()
        await restart
        channel.reply.set()
        await wait_for(lambda: not stack.pending(KERNEL))
        assert all(stack.get(KERNEL, uid)["status"] == "ok" for uid in (a, b))
        expected = ["A"] + (["callback"] if automatic else []) + ["shutdown"]
        expected += ["B", "start", "restart"] if during else ["start", "restart", "B"]
        assert manager.events == expected
        return manager.events
    finally:
        channel.reply.set()
        manager.resume.set()
        if restart is not None:
            await asyncio.gather(restart, return_exceptions=True)
        await stack.dispose()


async def switch_session():
    """Change one document's session while another still uses the original kernel."""
    kernels = {KERNEL: ControlledManager(), "other": ControlledManager()}
    kernels["other"].kernel_id = "other"
    manager = MagicMock(spec=MappingKernelManager)
    manager.__contains__.side_effect = kernels.__contains__
    manager.kernel_model.side_effect = lambda key: {"id": key}
    manager.get_kernel.side_effect = kernels.__getitem__
    sessions = SessionManager(kernel_manager=manager, database_filepath=":memory:")
    stack = ExecutionStack(manager, resolver=None)
    channel = kernels[KERNEL].channel
    try:
        for doc in ("first", "second"):
            await sessions.save_session(
                doc, path=doc + ".ipynb", name=doc, type="notebook", kernel_id=KERNEL
            )

        def submit(label, doc):
            return stack.put(
                KERNEL, label, dict(cell_id=label, document_id=doc, document_path=doc + ".ipynb")
            )

        a = submit("A", "first")
        await channel.started.wait()
        b = submit("B", "first")
        c = submit("C", "second")
        await sessions.update_session("first", kernel_id="other")
        assert (await sessions.get_session(session_id="first"))["kernel"]["id"] == "other"
        assert (await sessions.get_session(session_id="second"))["kernel"]["id"] == KERNEL
        channel.reply.set()
        await wait_for(lambda: not stack.pending(KERNEL))
        assert all(stack.get(KERNEL, uid)["status"] == "ok" for uid in (a, b, c))
        assert kernels[KERNEL].events == ["A", "B", "C"] and not kernels["other"].events
        return {key: kernel.events for key, kernel in kernels.items()}
    finally:
        channel.reply.set()
        await stack.dispose()
        sessions.close()


async def run():
    async with asyncio.timeout(TIMEOUT):
        results = {
            kind + "_" + when: await trace(kind == "auto", when == "during")
            for kind in ("manual", "auto")
            for when in ("during", "after")
        }
        results["session_change"] = await switch_session()
        return results


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Enable assertions to run this probe")
    json.dump(asyncio.run(run()), sys.stdout, indent=2)
    sys.stdout.write("\n")
