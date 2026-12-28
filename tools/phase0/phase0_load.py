"""Measure upstream costs with generated data, one kernel and four document IDs."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import resource
import sqlite3
import stat
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path

from jupyter_server_nbmodel.execution_stack import ExecutionStack
from tools.phase0.phase0_baseline import KERNEL, main, wait_for

CELLS = 500
DOCUMENTS = 4
PREPARE = """
from io import BytesIO
from IPython.display import Image, display
from PIL import Image as Raster
buf = BytesIO()
Raster.new('L', (1024, 1024)).save(buf, format='PNG', compress_level=0)
fixture = Image(data=buf.getvalue(), format='png')
"""


def index_size():
    """Size a single-cell replay index, using synthetic IDs and a logical clock."""
    count = 100_000
    with tempfile.TemporaryDirectory() as root:
        fd, path = tempfile.mkstemp(dir=root)
        os.close(fd)
        with closing(sqlite3.connect(path)) as db:
            db.execute("""CREATE TABLE replay (
                operation BLOB PRIMARY KEY, kernel BLOB, generation BLOB,
                document BLOB, request BLOB, fingerprint BLOB, expires INTEGER
            ) WITHOUT ROWID""")
            db.execute("CREATE INDEX expiry ON replay(expires)")
            start = time.perf_counter()
            with db:
                db.executemany(
                    "INSERT INTO replay VALUES (?,?,?,?,?,?,?)",
                    (
                        (
                            i.to_bytes(16, "big"),
                            bytes(16),
                            bytes(16),
                            (i % DOCUMENTS).to_bytes(16, "big"),
                            i.to_bytes(16, "big"),
                            bytes(32),
                            600 + i * 600 // count,
                        )
                        for i in range(count)
                    ),
                )
            elapsed = time.perf_counter() - start
            size = Path(path).stat().st_size
            with db:
                db.execute("DELETE FROM replay WHERE expires <= ?", (600,))
                remaining = db.execute("SELECT COUNT(*) FROM replay").fetchone()[0]
                assert remaining == count - (count + 599) // 600
                db.execute("DELETE FROM replay WHERE expires <= ?", (1200,))
                assert db.execute("SELECT COUNT(*) FROM replay").fetchone()[0] == 0
            return dict(
                records=count,
                db_bytes=size,
                insert_ms=round(1000 * elapsed, 2),
                after_delete_bytes=Path(path).stat().st_size,
            )


def export_results(stack, ids, mixed):
    """Measure a private export of synthetic data. The upstream stack is memory-only."""
    with tempfile.TemporaryDirectory() as root:
        assert stat.S_IMODE(Path(root).stat().st_mode) == 0o700
        fd, path = tempfile.mkstemp(dir=root)
        start = time.perf_counter()
        with os.fdopen(fd, "wb") as f:
            for i, uid in enumerate(ids):
                result = stack.get(KERNEL, uid)
                assert result["status"] == "ok" and not result["pending"]
                outputs = json.loads(result["outputs"])
                if mixed and i % 50 == 0:
                    assert len(outputs[0]["data"]["image/png"]) >= 1398100
                elif mixed and i % 50 == 1:
                    assert (
                        sum(len(x["text"]) for x in outputs if x["output_type"] == "stream")
                        == 524288
                    )
                else:
                    assert outputs[0]["output_type"] == "execute_result"
                f.write(json.dumps(result).encode() + b"\n")
            f.flush()
            os.fsync(f.fileno())
        duration = time.perf_counter() - start
        info = Path(path).stat()
        assert stat.S_IMODE(info.st_mode) == 0o600
        with Path(path).open("rb") as f:
            assert [json.loads(line)["request_id"] for line in f] == ids
        return dict(
            export_bytes=info.st_size,
            allocated_bytes=info.st_blocks * 512,
            export_ms=round(duration * 1000, 2),
        )


async def measure(client, mixed):
    stack = ExecutionStack(client, resolver=None)

    def list_size():
        return len(json.dumps(dict(kernel_id=KERNEL, requests=stack.pending(KERNEL))).encode())

    def submit(i):
        doc = str(i % DOCUMENTS)
        code = "1"
        if mixed and i % 50 == 0:
            code = "display(fixture)"
        if mixed and i % 50 == 1:
            # In-process OutStream needs the parent set after stdout is redirected.
            code = (
                "import sys\nsys.stdout.set_parent(get_ipython().kernel.get_parent())\n"
                "print('x'*524288, end='', flush=True)"
            )
        return stack.put(
            KERNEL,
            f"record({i})\n{code}",
            dict(cell_id=f"cell-{i}", document_id=doc, document_path=doc + ".ipynb"),
        )

    try:
        warm = stack.put(KERNEL, PREPARE)
        await wait_for(lambda: not stack.pending(KERNEL))
        assert stack.get(KERNEL, warm)["status"] == "ok"
        samples = []

        def sample(msg):
            if msg["header"]["msg_type"] in {"display_data", "stream"}:
                samples.append(list_size())

        client.after_output = sample
        before = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        start = time.perf_counter()
        ids = [submit(i) for i in range(CELLS)]
        admitted = time.perf_counter()
        queued = list_size()
        # Leave every result unread until the worker has processed the last cell.
        async with asyncio.timeout(120):
            while len(client.order) < CELLS or stack.pending(KERNEL):
                await asyncio.sleep(0.01)
        finish = time.perf_counter()
        assert client.order == list(range(CELLS))
        assert len(set(ids)) == CELLS
        assert bool(samples) == mixed
        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        report = dict(
            cells=CELLS,
            documents=DOCUMENTS,
            mixed=mixed,
            queued_bytes=queued,
            largest_list_bytes=max([queued, *samples]),
            admission_ms=round((admitted - start) * 1000, 2),
            total_ms=round((finish - start) * 1000, 2),
            peak_rss_increase_kib=peak - before,
        )
        report.update(export_results(stack, ids, mixed))
        return report
    finally:
        await stack.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--mixed", action="store_true")
    group.add_argument("--index", action="store_true")
    args = parser.parse_args()
    if args.index:
        json.dump(index_size(), sys.stdout, indent=2)
        sys.stdout.write("\n")
    else:
        main(lambda client: measure(client, args.mixed))
