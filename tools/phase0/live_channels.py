"""Measure when execute_reply and idle arrive from a real kernel over TCP.

Usage: python tools/phase0/live_channels.py [KERNEL_NAME] [COUNT]

Shell and IOPub are read by separate tasks. gap = idle - reply, in ms. A negative
gap means idle arrived first. The client only starts and stops its own kernel.
"""

import asyncio
import json
import statistics
import sys
import time

from jupyter_client import AsyncKernelManager

PYTHON = {
    "large_text": "print('x'*(50*1024*1024))",
    "many_streams": "for i in range(20000): print(i, flush=True)",
    "error": "1/0",
    "display": "from IPython.display import display\nfor i in range(200): display(i)",
}
JULIA = {
    "large_text": "print(repeat('x', 50*1024*1024))",
    "many_streams": "for i in 1:20000; println(i); flush(stdout); end",
    "error": 'error("x")',
    "display": "for i in 1:200; display(i); end",
}


async def main(name, count):
    km = AsyncKernelManager(kernel_name=name)
    await km.start_kernel()
    kc = km.client()
    kc.start_channels()
    await kc.wait_for_ready(timeout=100)
    seen = {}

    async def read(get, wanted):
        while True:
            msg = await get()
            now, kind = time.perf_counter(), msg["header"]["msg_type"]
            if kind == wanted or (kind == "status" and msg["content"]["execution_state"] == "idle"):
                seen.setdefault(msg["parent_header"].get("msg_id"), {})[kind] = now

    tasks = [
        asyncio.create_task(read(kc.get_shell_msg, "execute_reply")),
        asyncio.create_task(read(kc.get_iopub_msg, None)),
    ]

    async def gaps(code, n):
        out = []
        for _ in range(n):
            mid = kc.execute(code)
            while len(seen.get(mid, {})) < 2:
                await asyncio.sleep(0.0005)
            out.append((seen[mid]["status"] - seen[mid]["execute_reply"]) * 1e3)
        return out

    def summary(v):
        return {
            "n": len(v),
            "min": round(min(v), 3),
            "median": round(statistics.median(v), 3),
            "max": round(max(v), 3),
            "idle_first": sum(x < 0 for x in v),
        }

    await gaps("1", 10)
    result = {"kernel": name}
    result["short"] = summary(await gaps("1+1", count))
    for label, code in (JULIA if "julia" in name else PYTHON).items():
        result[label] = summary(await gaps(code, 5))
    for t in tasks:
        t.cancel()
    kc.stop_channels()
    await km.shutdown_kernel(now=True)
    print(json.dumps(result))


asyncio.run(
    main(
        sys.argv[1] if len(sys.argv) > 1 else "python3",
        int(sys.argv[2]) if len(sys.argv) > 2 else 200,
    )
)
