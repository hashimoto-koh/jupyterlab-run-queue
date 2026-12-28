"""T16 characterization with in-memory ZeroMQ channels and a disposable kernel."""

from __future__ import annotations

import asyncio
import json
import time
from unittest.mock import Mock

import zmq.asyncio
from jupyter_client import AsyncKernelClient
from jupyter_client.session import Session
from jupyter_server_nbmodel.execution_stack import ExecutionStack
from tools.phase0.phase0_baseline import KERNEL, TIMEOUT, main, wait_for

DEADLINE = 0.2


class MemoryClient(AsyncKernelClient):
    """Use the normal execute and receive methods with two inproc endpoints."""

    def connect_shell(self, identity=None):
        socket = self.context.socket(zmq.DEALER)
        socket.setsockopt(zmq.IDENTITY, identity)
        socket.connect("inproc://shell")
        return socket

    def connect_iopub(self, identity=None):
        socket = self.context.socket(zmq.SUB)
        socket.setsockopt(zmq.SUBSCRIBE, b"")
        socket.connect("inproc://iopub")
        return socket

    async def wait_for_ready(self):
        self.iopub_channel.start()
        while await self.publisher.recv() != b"\x01":
            pass  # Discard the old client's unsubscribe on reconnect.

    def stop_channels(self):
        for channel in (self._iopub_channel, self._shell_channel):
            if channel is not None:
                channel.stop()


async def scenario(kernel, mode, context, shell, pub):
    session = Session()
    clients = []

    def connect():
        client = MemoryClient(context=context, session=Session(key=session.key), allow_stdin=False)
        client.publisher = pub
        clients.append(client)
        return client

    async def execute():
        route, frames = session.feed_identities(await shell.recv_multipart())
        request = session.deserialize(frames)
        assert request["msg_type"] == "execute_request"
        # Forward real kernel messages under the client request's parent ID.
        messages = []
        reply = await kernel.execute_interactive(request["content"]["code"], messages.append, None)
        idle = messages.pop()
        assert idle["content"]["execution_state"] == "idle"
        for msg in messages:
            session.send(pub, msg["msg_type"], msg["content"], parent=request)

        def send_reply():
            session.send(shell, "execute_reply", reply["content"], parent=request, ident=route)

        def send_idle():
            session.send(pub, "status", idle["content"], parent=request)

        return send_reply, send_idle, request

    manager = Mock(get_kernel=Mock(return_value=Mock(client=connect)))
    stack = ExecutionStack(manager, None, execute_reply_timeout=DEADLINE)
    kernel.order.clear()
    error = mode.startswith("error")
    lost = mode.endswith("lost")
    try:
        a = stack.put(KERNEL, "record('A')\n" + ("1/0" if error else "41"), {"cell_id": "A"})
        b = stack.put(KERNEL, "record('B')\n43", {"cell_id": "B"})
        send_reply, send_idle, _ = await execute()
        if error:
            # Confirm an IOPub error reached request A before dropping its reply.
            await wait_for(
                lambda: any(
                    x["output_type"] == "error"
                    for x in json.loads(stack.pending(KERNEL)[0]["outputs"])
                )
            )
        started = time.monotonic()
        if mode.endswith("_delayed"):
            if mode != "both_delayed":
                send_reply()
                assert await clients[0].shell_channel.socket.poll(1000)
            # An unrelated idle must never release this request.
            session.send(
                pub, "status", {"execution_state": "idle"}, parent=session.msg("execute_request")
            )
            assert not await shell.poll(int(2 * DEADLINE * 1000))
            assert [r["request_status"] for r in stack.pending(KERNEL)] == ["running", "queued"]
            assert kernel.order == ["A"]
            if mode == "both_delayed":
                send_reply()
            send_idle()
        elif lost:
            send_idle()
        else:
            send_reply()
            send_idle()
        if not error or lost:
            await shell.poll()
            elapsed = time.monotonic() - started
            if lost:
                assert elapsed >= DEADLINE and len(clients) == 2
            else:
                assert len(clients) == 1
            reply_b, idle_b, request_b = await execute()
            # An idle from A is late relative to the next request.
            send_idle()
            reply_b()
            # Receipt of the next B stream proves the earlier idle was processed.
            session.send(pub, "stream", {"name": "stdout", "text": "marker"}, parent=request_b)
            await wait_for(
                lambda: any(
                    out["output_type"] == "stream"
                    for row in stack.pending(KERNEL)
                    for out in json.loads(row["outputs"])
                )
            )
            assert [r["request_id"] for r in stack.pending(KERNEL)] == [b]
            idle_b()
        else:
            elapsed = None
        await wait_for(lambda: not stack.pending(KERNEL))
        ra, rb = stack.get(KERNEL, a), stack.get(KERNEL, b)
        if lost:
            assert "execute_reply" in ra["error"]
        else:
            assert ra["status"] == ("error" if error else "ok")
        if error and not lost:
            assert "error" in rb and kernel.order == ["A"]
        else:
            assert rb["status"] == "ok" and kernel.order == ["A", "B"]
            assert json.loads(rb["outputs"])[0]["data"]["text/plain"] == "43"
        return dict(
            clients=len(clients),
            executed=kernel.order.copy(),
            next_send_ms=None if elapsed is None else round(elapsed * 1000, 2),
        )
    finally:
        await stack.dispose()


async def probe(kernel):
    report = {}
    for mode in (
        "ok",
        "error",
        "reply_lost",
        "error_reply_lost",
        "idle_delayed",
        "error_idle_delayed",
        "both_delayed",
    ):
        async with asyncio.timeout(TIMEOUT / 2):
            with (
                zmq.asyncio.Context() as context,
                context.socket(zmq.ROUTER) as shell,
                context.socket(zmq.XPUB) as pub,
            ):
                shell.bind("inproc://shell")
                pub.setsockopt(zmq.XPUB_VERBOSE, 1)
                pub.bind("inproc://iopub")
                report[mode] = await scenario(kernel, mode, context, shell, pub)
    return report


if __name__ == "__main__":
    main(probe)
