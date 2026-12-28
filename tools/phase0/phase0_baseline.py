"""Characterize the unmodified nbmodel worker using a disposable in-process ipykernel.

Run from the repository root with python -m tools.phase0.phase0_baseline.
This does not exercise HTTP, WebSockets, collaboration or a separate kernel process.
"""

from __future__ import annotations

import asyncio
import atexit
import json
import logging
import os
import queue
import resource
import statistics
import sys
import tempfile
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from unittest.mock import Mock

from ipykernel.inprocess.manager import InProcessKernelManager
from jupyter_server.services.kernels.kernelmanager import emit_kernel_action_event
from jupyter_server_nbmodel.actions import ExecuteReplyTimeoutError, _execute_interactive
from jupyter_server_nbmodel.execution_stack import ExecutionStack
from jupyter_server_nbmodel.handlers import ExecuteHandler, RequestHandler
from tornado.web import HTTPError

KERNEL = "baseline"
TIMEOUT = 20


class LocalClient:
    """Adapt blocking in-process channels to the async worker without live sockets."""

    allow_stdin = False

    def __init__(self):
        self.jobs = queue.Queue()
        self.started = threading.Event()
        self.release = threading.Event()
        self.order = []
        self.interrupts = 0
        self.arrivals = {}
        self.idle_gaps = []
        self.after_output = None

    def observe(self, channel):
        original = channel.call_handlers

        def receive(message):
            kind = message["header"]["msg_type"]
            if kind == "execute_reply" or (
                kind == "status" and message["content"].get("execution_state") == "idle"
            ):
                self.arrivals[message["parent_header"].get("msg_id"), kind] = time.perf_counter()
            original(message)

        channel.call_handlers = receive

    def barrier(self):
        self.started.set()
        if not self.release.wait(TIMEOUT):
            raise TimeoutError("Release signal missing")

    def get_kernel(self, kernel_id):
        if kernel_id != KERNEL:
            raise KeyError(kernel_id)
        return self

    def client(self):
        return self

    def interrupt_kernel(self, kernel_id):
        self.interrupts += 1
        raise AssertionError("Unexpected kernel interrupt")

    async def wait_for_ready(self):
        pass

    def stop_channels(self):
        pass  # The main thread owns the blocking client.

    async def execute_interactive(self, code, output_hook, stdin_hook):
        result = Future()
        self.jobs.put((code, result))
        await wait_for(result.done)
        reply, messages = result.result()
        for msg in messages:
            output_hook(msg)
            if self.after_output is not None:
                self.after_output(msg)
        return reply

    def dispatch(self, client):
        """Keep IPython on the main thread. Only sanitized counters leave the probe."""
        while True:
            job = self.jobs.get(timeout=TIMEOUT)
            if job is None:
                return
            code, result = job
            try:
                mid = client.execute(code, allow_stdin=False)
                reply = client.get_shell_msg(timeout=TIMEOUT)
                if reply["parent_header"]["msg_id"] != mid:
                    raise AssertionError("Unrelated shell reply")
                messages = []
                while True:
                    msg = client.get_iopub_msg(timeout=TIMEOUT)
                    if msg["parent_header"].get("msg_id") != mid:
                        continue
                    messages.append(msg)
                    if msg["content"].get("execution_state") == "idle":
                        break
                self.idle_gaps.append(
                    (self.arrivals.pop((mid, "status")) - self.arrivals.pop((mid, "execute_reply")))
                    * 1000
                )
                result.set_result((reply, messages))
            except Exception as exc:
                result.set_exception(exc)


async def wait_for(predicate):
    deadline = time.monotonic() + TIMEOUT
    while not predicate():
        if time.monotonic() >= deadline:
            raise TimeoutError("Probe condition not met")
        await asyncio.sleep(0.001)


async def missing_channel():
    """Model jupyter_client waiting for idle before reading a buffered reply."""
    report = {}
    for missing in ("reply", "idle"):
        reached = asyncio.Event()
        release = asyncio.Event()

        async def execute(
            code, output_hook, stdin_hook, missing=missing, reached=reached, release=release
        ):
            if missing == "reply":
                output_hook(
                    {"header": {"msg_type": "status"}, "content": {"execution_state": "idle"}}
                )
            reached.set()
            await release.wait()
            return {"content": {"status": "ok"}}

        runner = Mock(execute_interactive=execute)
        task = asyncio.create_task(_execute_interactive(runner, "1", lambda msg: None, None, 0.2))
        await asyncio.wait_for(reached.wait(), TIMEOUT)
        start = time.perf_counter()
        if missing == "reply":
            try:
                await asyncio.wait_for(task, TIMEOUT)
            except ExecuteReplyTimeoutError:
                report["lost_reply_timeout_ms"] = round((time.perf_counter() - start) * 1000, 2)
            else:
                raise AssertionError("Missing reply did not time out")
        else:
            done, _ = await asyncio.wait({task}, timeout=0.4)
            assert not done
            report["missing_idle_still_pending_ms"] = round((time.perf_counter() - start) * 1000, 2)
            release.set()
            assert (await task)["content"]["status"] == "ok"
    return report


async def action_events():
    """Observe the Server decorator with a controlled stand-in for each action."""
    report = {}
    for action in ("restart", "interrupt", "shutdown"):
        entered, release = asyncio.Event(), asyncio.Event()
        manager = Mock(kernel_name="python3", kernel_id=KERNEL)

        async def run(_manager, entered=entered, release=release):
            entered.set()
            await release.wait()

        run.__name__ = action + "_kernel"
        task = asyncio.create_task(emit_kernel_action_event()(run)(manager))
        await asyncio.wait_for(entered.wait(), TIMEOUT)
        release.set()
        manager.emit.assert_not_called()
        await task
        manager.emit.assert_called_once()
        data = manager.emit.call_args.kwargs["data"]
        assert data["action"] == action and data["status"] == "success"
        report[action] = "after_return"
    return report


async def probe(client):
    stack = ExecutionStack(client, resolver=None)

    def put(label, code, cell=None, doc="one"):
        return stack.put(
            KERNEL,
            f"record({label!r})\n{code}",
            {"cell_id": cell or label, "document_id": doc},
        )

    async def terminal(uid):
        async with asyncio.timeout(TIMEOUT):
            while (result := stack.get(KERNEL, uid))["pending"]:
                await asyncio.sleep(0.001)
        return result

    async def block(label, code):
        client.started.clear()
        client.release.clear()
        uid = put(label, "barrier()\n" + code)
        await wait_for(client.started.is_set)
        return uid

    # Invoke the handlers with a test double, without an HTTP transport.
    handler = Mock(current_user=object(), _stack=stack, _execution_stack=stack)

    def listing():
        ExecuteHandler.get(handler, KERNEL)
        return handler.finish.call_args.args[0]

    report = {}
    try:
        report["action_events"] = await action_events()
        report["simulated"] = await missing_channel()
        a = await block("A", "41")
        b = put("B", "42")
        c = put("C", "43")
        pending = json.loads(listing())["requests"]
        assert [r["request_id"] for r in pending] == [a, b, c]
        states = [r["request_status"] for r in pending]
        assert states == ["running", "queued", "queued"]
        await RequestHandler.delete(handler, KERNEL, b)
        handler.set_status.assert_called_once_with(204)
        assert [r["request_id"] for r in stack.pending(KERNEL)] == [a, c]
        client.release.set()
        await wait_for(lambda: not stack.pending(KERNEL))
        results = []
        for uid, status in ((a, 200), (b, 500), (c, 200)):
            RequestHandler.get(handler, KERNEL, uid)
            handler.set_status.assert_called_with(status)
            results.append(json.loads(handler.finish.call_args.args[0]))
        ra, rb, rc = results
        assert [ra["status"], rc["status"]] == ["ok", "ok"]
        assert [json.loads(r["outputs"])[0]["data"]["text/plain"] for r in (ra, rc)] == ["41", "43"]
        assert "error" in rb and client.order == ["A", "C"]
        assert not stack.pending(KERNEL) and not client.interrupts
        try:
            RequestHandler.get(handler, KERNEL, c)
        except HTTPError as exc:
            assert exc.status_code == 404
            report["second_read"] = 404
        else:
            raise AssertionError("Expected the original result to be consumed")
        report["cancel"] = dict(
            states=states, executed=client.order.copy(), interrupts=client.interrupts
        )

        # Force the two admission orders described in upstream issue #102.
        fast = put("fast", "1/0")
        assert (await terminal(fast))["status"] == "error"
        assert (await terminal(put("after_fast", "1")))["status"] == "ok"
        slow = await block("slow", "1/0")
        after = put("after_slow", "1")
        other = put("other_doc", "1", doc="two")
        client.release.set()
        assert (await terminal(slow))["status"] == "error"
        for uid in (after, other):
            assert "previous queued request failed" in (await terminal(uid))["error"]
        assert client.order[2:] == ["fast", "after_fast", "slow"]
        report["issue_102"] = dict(after_error="ran", before_error="dropped", other_doc="dropped")

        # The worker deduplicates the remaining queue when taking the next item.
        head = await block("head", "1")
        next_id = put("next", "1")
        older = put("older", "1", "repeated")
        newer = put("newer", "2", "repeated", "two")
        client.release.set()
        for uid in (head, next_id, newer):
            assert (await terminal(uid))["status"] == "ok"
        assert "Superseded" in (await terminal(older))["error"]
        assert client.order[-3:] == ["head", "next", "newer"]
        report["same_cell_id_other_doc"] = "earlier_request_dropped"

        display = put(
            "display",
            "from IPython.display import display, clear_output\n"
            "h = display(1, display_id=True)\nh.update(2)",
        )
        data = json.loads((await terminal(display))["outputs"])
        assert len(data) == 1 and data[0]["data"]["text/plain"] == "1"
        clear = put("clear", "display(3)\nclear_output(wait=True)")
        assert json.loads((await terminal(clear))["outputs"]) == []
        report["display"] = dict(update="ignored", clear_wait="immediate")

        before = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        started = time.perf_counter()
        ids = [put(f"short_{n}", "1") for n in range(50)]
        admitted = time.perf_counter()
        snapshot = listing()
        assert len(json.loads(snapshot)["requests"]) == 50
        report["queued_50_bytes"] = len(snapshot.encode())
        for uid in ids:
            assert (await terminal(uid))["status"] == "ok"
        assert client.order[-50:] == [f"short_{n}" for n in range(50)]
        report["short_50_ms"] = dict(
            admit=round(1000 * (admitted - started), 2),
            finish=round(1000 * (time.perf_counter() - started), 2),
        )
        gaps = client.idle_gaps[-50:]
        report["short_50_idle_minus_reply_ms"] = dict(
            idle_first=sum(x < 0 for x in gaps),
            minimum=round(min(gaps), 3),
            median=round(statistics.median(gaps), 3),
            maximum=round(max(gaps), 3),
        )
        large = await terminal(put("large", "display({'text/plain': 'x'*1048576}, raw=True)"))
        assert large["status"] == "ok"
        report["peak_rss_delta_native"] = (
            resource.getrusage(resource.RUSAGE_SELF).ru_maxrss - before
        )
        report["one_mib_result_bytes"] = len(json.dumps(large).encode())
        assert not stack.pending(KERNEL) and not client.interrupts
        return report
    finally:
        client.release.set()
        await stack.dispose()


def main(scenario=probe):
    if not __debug__:
        raise RuntimeError("This probe requires assertions")
    logging.disable(logging.WARNING)
    profile = tempfile.TemporaryDirectory()
    atexit.register(profile.cleanup)
    os.environ["IPYTHONDIR"] = profile.name
    adapter = LocalClient()
    manager = InProcessKernelManager()
    manager.start_kernel()
    client = manager.client()
    client.start_channels()
    adapter.observe(client.shell_channel)
    adapter.observe(client.iopub_channel)
    manager.kernel.shell.user_ns.update(record=adapter.order.append, barrier=adapter.barrier)
    try:
        with ThreadPoolExecutor(max_workers=1) as runner:
            run = runner.submit(asyncio.run, scenario(adapter))
            run.add_done_callback(lambda _: adapter.jobs.put(None))
            adapter.dispatch(client)
            report = run.result(timeout=TIMEOUT)
    finally:
        client.stop_channels()
        manager.shutdown_kernel()
    json.dump(report, sys.stdout, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
