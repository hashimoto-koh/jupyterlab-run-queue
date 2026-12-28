"""What can be observed of a kernel's generation, and where a late request goes.

Usage: python tools/phase0/live_generation.py

Uses Jupyter Server's kernel manager in this process with real ipykernels. No
server, no HTTP. Attributes are sampled every millisecond during a restart.
"""

import asyncio
import json
import os
import signal
import tempfile
import time
from pathlib import Path

from jupyter_server.services.kernels.kernelmanager import AsyncMappingKernelManager

PID = "import os; open(%r, 'a').write(f'{os.getpid()} %s\\n')"


def token(km):
    process = getattr(km.provisioner, "process", None)
    return getattr(process, "pid", None)


async def client_of(km):
    kc = km.client()
    kc.start_channels()
    await kc.wait_for_ready(timeout=30)
    return kc


async def main():
    out = {}
    log = Path(tempfile.mkdtemp()) / "ran"
    mkm = AsyncMappingKernelManager()
    kid = await mkm.start_kernel(kernel_name="python3")
    km = mkm.get_kernel(kid)

    async def sampled(action):
        rows, t0, stop = [], time.perf_counter(), False

        async def sample():
            while not stop:
                state = (km.shutting_down, token(km), await km.is_alive())
                if not rows or rows[-1][1] != state:
                    rows.append((round((time.perf_counter() - t0) * 1e3, 1), state))
                await asyncio.sleep(0.001)

        task = asyncio.create_task(sample())
        await asyncio.sleep(0.02)
        began = (time.perf_counter() - t0) * 1e3
        await action()
        ended = (time.perf_counter() - t0) * 1e3
        await asyncio.sleep(0.05)
        stop = True
        await task
        first = rows[0][1][1]
        return {
            "call_ms": [round(began, 1), round(ended, 1)],
            "shuttingdown_samepid_alive": [(ms, [a, b == first, c]) for ms, (a, b, c) in rows],
        }

    out["manual_restart"] = await sampled(lambda: mkm.restart_kernel(kid))

    # A client connected to the old process, sending while there is no process.
    kc = await client_of(km)
    old = token(km)
    kc.execute(PID % (str(log), "before"))
    await asyncio.sleep(0.5)
    await km.shutdown_kernel(now=True, restart=True)
    kc.execute(PID % (str(log), "between"))
    await km.start_kernel()
    await asyncio.sleep(4)
    rows = [r.split() for r in log.read_text().splitlines()]
    out["sent_between_old_and_new"] = {
        "reached_new_process": any(p != str(old) and w == "between" for p, w in rows),
        "rows": len(rows),
    }
    kc.stop_channels()

    # The same with the client of the old generation closed first.
    log.unlink()
    kc = await client_of(km)
    kc.shell_channel.socket.linger = 0
    await km.shutdown_kernel(now=True, restart=True)
    kc.execute(PID % (str(log), "dropped"))
    kc.stop_channels()
    await km.start_kernel()
    await asyncio.sleep(4)
    out["client_closed_before_start"] = {"reached_new_process": log.exists()}

    # Death and automatic restart: the callback against the process.
    calls = []
    t0 = time.perf_counter()
    km.add_restart_callback(
        lambda: calls.append(((time.perf_counter() - t0) * 1e3, token(km))), "restart"
    )
    old = token(km)
    mkm.start_watching_activity(kid)

    async def death():
        nonlocal t0
        t0 = time.perf_counter()
        os.kill(old, signal.SIGKILL)
        while token(km) == old:
            await asyncio.sleep(0.005)

    out["automatic_restart"] = await sampled(death)
    out["automatic_restart"]["callback_ms_oldpid"] = [
        (round(ms, 1), pid == old) for ms, pid in calls
    ]
    await mkm.shutdown_all(now=True)
    print(json.dumps(out, indent=1))


asyncio.run(main())
