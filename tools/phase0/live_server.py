"""Characterize the original extension on a real server and a real kernel.

Usage: python tools/phase0/live_server.py SCENARIO [--port N] [--backend loro|yjs]

Every scenario starts its own authenticated loopback server with temporary
configuration, data and notebooks, and prints one JSON object of observations.
A false value is a finding, not a test failure. See README.md.
"""
# ruff: noqa: E501, S110, S603

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests
import websocket

# Ports where a real JupyterLab is likely to run. Never touch them.
RESERVED = {8880, 8881, 8882, 8883, 8888}

CONFIG = """
import asyncio, os
from pathlib import Path
from jupyter_server.auth import AllowAllAuthorizer
from jupyter_server.services.contents.largefilemanager import AsyncLargeFileManager
FLAGS = Path(os.environ["PROBE_FLAGS"])

class ProbeAuthorizer(AllowAllAuthorizer):
    def is_authorized(self, handler, user, action, resource):
        with (FLAGS / "authz.log").open("a") as f:
            f.write(f"{type(handler).__name__} {action} {resource}\\n")
        return not ((FLAGS / "deny").exists() and resource == "kernels" and action in ("execute", "write"))

class ProbeContents(AsyncLargeFileManager):
    async def get(self, path, *args, **kwargs):
        if path.endswith("target.ipynb"):
            if (FLAGS / "fail").exists():
                raise OSError("probe: storage failure")
            while (FLAGS / "hang").exists():
                await asyncio.sleep(0.05)
        return await super().get(path, *args, **kwargs)

c.ServerApp.authorizer_class = ProbeAuthorizer
c.ServerApp.contents_manager_class = ProbeContents
"""

OLD = {
    "output_type": "execute_result",
    "execution_count": 17,
    "data": {"text/plain": "77"},
    "metadata": {},
}


def cell(cid, source, old=False):
    return {
        "cell_type": "code",
        "id": cid,
        "metadata": {},
        "source": source,
        "execution_count": 17 if old else None,
        "outputs": [OLD] if old else [],
    }


def notebook(*cells):
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "cells": list(cells),
        "metadata": {
            "kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"}
        },
    }


def until(name, check, timeout=30.0, optional=False):
    end = time.monotonic() + timeout
    while True:
        value = check()
        if value:
            return value
        if time.monotonic() > end:
            if optional:
                return None
            raise TimeoutError(name)
        time.sleep(0.02)


class Server:
    def __init__(self, port, backend="loro", base="/", extra=()):
        assert port not in RESERVED
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            probe.bind(("127.0.0.1", port))
        self.home = Path(tempfile.mkdtemp(prefix="nbmodel-live-"))
        self.root, self.flags = self.home / "nb", self.home / "flags"
        for d in (self.root, self.flags, self.home / "config"):
            d.mkdir()
        (self.home / "config/jupyter_server_config.py").write_text(CONFIG)
        self.token = secrets.token_hex(24)
        self.origin = f"http://127.0.0.1:{port}"
        self.url = self.origin + base + "api/"
        self.env = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.home),
            "PYTHONNOUSERSITE": "1",
            "PROBE_FLAGS": str(self.flags),
            "JUPYTER_TOKEN": self.token,
            "IPYTHONDIR": str(self.home / "ipython"),
            "JUPYTER_CONFIG_DIR": str(self.home / "config"),
            "JUPYTER_DATA_DIR": str(self.home / "data"),
            "JUPYTER_RUNTIME_DIR": str(self.home / "runtime"),
        }
        self.log = (self.home / "server.log").open("w")
        self.command = [
            sys.executable,
            "-m",
            "jupyter",
            "server",
            "--no-browser",
            "--ServerApp.ip=127.0.0.1",
            f"--ServerApp.port={port}",
            "--ServerApp.port_retries=0",
            f"--ServerApp.base_url={base}",
            f"--Extension.collaboration_backend={backend}",
            *extra,
        ]
        self.start()

    def start(self):
        """Start the server, again on the same files if it ran before."""
        self.proc = subprocess.Popen(
            self.command,
            cwd=self.root,
            env=self.env,
            stdout=self.log,
            stderr=self.log,
            start_new_session=True,
        )
        self.http = requests.Session()
        self.http.headers["Authorization"] = "token " + self.token
        until("server", self._up)

    def _up(self):
        assert self.proc.poll() is None, (self.home / "server.log").read_text()[-3000:]
        try:
            return self.http.get(self.url + "status", timeout=2).ok
        except requests.ConnectionError:
            return False

    def call(self, method, path, body=None, ok=True, **kwargs):
        r = self.http.request(
            method, self.url + path, json=body, timeout=60, allow_redirects=False, **kwargs
        )
        if ok:
            assert r.status_code < 300, (method, path, r.status_code, r.text[:300])
        return r

    def write(self, path, nb):
        (self.root / path).write_text(json.dumps(nb))

    def disk(self, path):
        try:
            return {c["id"]: c for c in json.loads((self.root / path).read_text())["cells"]}
        except (OSError, ValueError):
            return {}

    def session(self, path, kernel=None):
        body = {
            "path": path,
            "name": path,
            "type": "notebook",
            "kernel": {"id": kernel} if kernel else {"name": "python3"},
        }
        return self.call("POST", "sessions", body).json()

    def run(self, kernel, path, cid, code, room=None):
        r = self.call(
            "POST",
            f"kernels/{kernel}/execute",
            {
                "code": code,
                "metadata": {"cell_id": cid, "document_path": path, "document_id": room},
            },
        )
        return r.json()["request_id"]

    def result(self, kernel, rid):
        r = self.call("GET", f"kernels/{kernel}/requests/{rid}", ok=False)
        return r.status_code, r.json()

    def final(self, kernel, rid, timeout=40):
        return until(
            "final " + rid,
            lambda: (lambda s: s if s[0] not in (202, 300) else None)(self.result(kernel, rid)),
            timeout,
        )

    def queue(self, kernel):
        return [
            (q["cell_id"], q["request_status"])
            for q in self.call("GET", f"kernels/{kernel}/execute").json()["requests"]
        ]

    def order(self):
        f = self.root / "order"
        return f.read_text() if f.exists() else ""

    def rss(self):
        status = Path(f"/proc/{self.proc.pid}/status").read_text()
        return {k: int(re.search(rf"{k}:\s+(\d+)", status)[1]) for k in ("VmRSS", "VmHWM")}

    def close(self):
        try:
            self.call("POST", "shutdown", ok=False)
            self.proc.wait(15)
        except Exception:
            pass
        # Only the group this script created.
        try:
            os.killpg(self.proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        self.proc.wait()
        self.log.close()
        if os.environ.get("KEEP"):
            print("kept", self.home, file=sys.stderr)
        else:
            shutil.rmtree(self.home, ignore_errors=True)


def mark(label, tail=""):
    return f"with open('order','a') as _f: _f.write('{label}')\n{tail}"


def gate(label, name="release", tail="41"):
    return mark(label) + (
        f"import time, pathlib\n_e=time.time()+60\nwhile not pathlib.Path('{name}').exists():\n"
        f"    assert time.time()<_e\n    time.sleep(0.02)\n{tail}"
    )


def text(c):
    if not c:
        return None
    return [
        "".join(o.get("data", {}).get("text/plain", o.get("text", o.get("ename", ""))))
        for o in c["outputs"]
    ] + [c["execution_count"]]


def saved(s, path, cid, value, timeout=10):
    return bool(until("save", lambda: value in (text(s.disk(path).get(cid)) or []), timeout, True))


def scenario_api(port, backend):
    """Queue, deletion, consumed results, error propagation, authorization, sub-path."""
    out = {}
    s = Server(port, backend, base="/probe/")
    try:
        nb = notebook(cell("A", "a"), cell("B", "b", True), cell("C", "c"))
        s.write("target.ipynb", nb)
        s.write("other.ipynb", nb)
        k = s.session("target.ipynb")["kernel"]["id"]
        s.session("other.ipynb", k)
        a = s.run(k, "target.ipynb", "A", gate("A"))
        until("A", lambda: s.order() == "A")
        b = s.run(k, "target.ipynb", "B", mark("B", "42"))
        c = s.run(k, "target.ipynb", "C", mark("C", "43"))
        out["queue"] = s.queue(k)
        out["delete"] = s.call("DELETE", f"kernels/{k}/requests/{b}").status_code
        (s.root / "release").touch()
        out["final_A"] = s.final(k, a)[0]
        until("C", lambda: s.order() == "AC")
        out["disk"] = {
            "A": saved(s, "target.ipynb", "A", "41"),
            "C": saved(s, "target.ipynb", "C", "43"),
            "B_kept": text(s.disk("target.ipynb")["B"]) == ["77", 17],
        }
        out["C_first_second"] = [s.final(k, c)[0], s.result(k, c)[0]]
        out["other_untouched"] = all(
            not x["outputs"] or i == "B" for i, x in s.disk("other.ipynb").items()
        )

        # Issue #102: the same failure, registered before or after the error.
        def failing(before):
            (s.root / "order").unlink(missing_ok=True)
            (s.root / "g").unlink(missing_ok=True)
            e = s.run(k, "target.ipynb", "A", gate("e", "g", "1/0"))
            until("e", lambda: s.order() == "e")
            rest = []
            if before:
                rest = [
                    s.run(k, "target.ipynb", "B", mark("b")),
                    s.run(k, "other.ipynb", "C", mark("o")),
                ]
            (s.root / "g").touch()
            s.final(k, e)
            if not before:
                rest = [
                    s.run(k, "target.ipynb", "B", mark("b")),
                    s.run(k, "other.ipynb", "C", mark("o")),
                ]
            codes = [s.final(k, r)[0] for r in rest]
            return {"order": s.order(), "same_other_doc": codes}

        out["error_queued_before"] = failing(True)
        out["error_queued_after"] = failing(False)
        # The same cell twice, and the same cell id in another notebook.
        for name, second in (
            ("same_cell_twice", "target.ipynb"),
            ("same_id_other_doc", "other.ipynb"),
        ):
            for f in ("order", "g"):
                (s.root / f).unlink(missing_ok=True)
            s.run(k, "target.ipynb", "A", gate("x", "g"))
            until("x", lambda: s.order() == "x")
            # Duplicates are dropped when the worker takes the request ahead of them.
            s.run(k, "target.ipynb", "B", mark("-"))
            s.run(k, "target.ipynb", "C", mark("1"))
            last = s.run(k, second, "C", mark("2"))
            (s.root / "g").touch()
            s.final(k, last)
            out[name] = s.order()
        # A raises-exception tag is unknown to the server.
        r = s.call(
            "POST", f"kernels/{k}/execute", {"code": mark("t"), "metadata": {"cell_id": "A"}}
        )
        out["location_has_base_url"] = r.headers["Location"].startswith("/probe/")
        # Authorization: the standard API against this extension's handlers.
        s.final(k, r.json()["request_id"])
        (s.flags / "authz.log").unlink()
        (s.flags / "deny").touch()
        denied = {
            "standard_interrupt": s.call("POST", f"kernels/{k}/interrupt", ok=False).status_code
        }
        r = s.call("POST", f"kernels/{k}/execute", {"code": mark("Z"), "metadata": {}}, ok=False)
        denied["nbmodel_execute"] = r.status_code
        denied["nbmodel_list"] = s.call("GET", f"kernels/{k}/execute", ok=False).status_code
        rid = r.json().get("request_id")
        denied["nbmodel_result"] = s.final(k, rid)[0] if rid else None
        denied["code_ran"] = "Z" in s.order()
        r = s.run(k, "target.ipynb", "A", "input('?')")
        until("input", lambda: s.result(k, r)[0] == 300)
        denied["nbmodel_input"] = s.call(
            "POST", f"kernels/{k}/input", {"input": "x"}, ok=False
        ).status_code
        denied["nbmodel_setting"] = s.call(
            "PUT", "nbmodel/settings/output-recovery", {"outputRecovery": False}, ok=False
        ).status_code
        out["authorizer_denies"] = denied
        out["authorizer_saw"] = sorted(set((s.flags / "authz.log").read_text().splitlines()))
        # Cookie login without the XSRF header.
        browser = requests.Session()
        browser.get(s.url + "status", params={"token": s.token})
        out["cookie_without_xsrf"] = browser.post(
            s.url + f"kernels/{k}/execute", json={"code": "1"}
        ).status_code
        # The client may name any server.
        with socket.socket() as sink:
            sink.bind(("127.0.0.1", 0))
            sink.listen()
            sink.settimeout(10)
            s.call(
                "POST",
                "kernels/00000000-0000-0000-0000-000000000001/execute",
                {
                    "code": "1",
                    "server": {"url": f"http://127.0.0.1:{sink.getsockname()[1]}", "token": "t"},
                },
                ok=False,
            )
            try:
                sink.accept()[0].close()
                out["contacts_client_supplied_server"] = True
            except TimeoutError:
                out["contacts_client_supplied_server"] = False
        log = (s.home / "server.log").read_text()
        out["code_in_info_log"] = "_f.write" in log
    finally:
        s.close()
    return out


def scenario_restart_idle(port, backend, rounds=20):
    """Run cells right after restarting an idle kernel, as Restart and Run All does."""

    def one(i):
        s = Server(port + i, backend)
        try:
            s.write("target.ipynb", notebook(cell("A", "a"), cell("B", "b")))
            rows = []
            for n in range(rounds // 5):
                k = s.call("POST", "kernels", {"name": "python3"}).json()["id"]
                s.final(k, s.run(k, "target.ipynb", "A", "1"))
                (s.root / "order").unlink(missing_ok=True)
                s.call("POST", f"kernels/{k}/restart")
                time.sleep(0.25 * n)
                last = [s.run(k, "target.ipynb", c, mark(c)) for c in "AB"][-1]
                done = until(
                    "end", lambda k=k, last=last: s.result(k, last)[0] not in (202, 300), 12, True
                )
                rows.append((0.25 * n, s.order(), bool(done)))
                s.call("DELETE", f"kernels/{k}")
            return rows
        finally:
            s.close()

    with ThreadPoolExecutor(5) as pool:
        rows = [r for x in pool.map(one, range(5)) for r in x]
    return {
        "delay_ran_ended": sorted(rows),
        "stuck": sum(not r[2] for r in rows),
        "rounds": len(rows),
    }


class Events:
    """kernel_actions events with their arrival times."""

    def __init__(self, s):
        self.rows = []
        self.ws = websocket.create_connection(
            s.url.replace("http", "ws") + "events/subscribe",
            header=["Authorization: token " + s.token],
        )
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        try:
            while True:
                e = json.loads(self.ws.recv())
                if "kernel_actions" in e.get("schema_id", ""):
                    self.rows.append((time.time(), e["action"], e.get("status")))
        except Exception:
            pass


def scenario_restart(port, backend):
    """Restart, automatic restart, interrupt, shutdown and session change with a busy kernel.

    A runs, B and C wait. O belongs to another notebook on the same kernel.
    """
    stamp = "import os,time\nwith open('ran','a') as _f: _f.write(f'%s {os.getpid()} {time.time()}\\n')\n"
    killed = "import signal; time.sleep(1); os.kill(os.getpid(), signal.SIGKILL)"

    def new_kernel(s, k):
        new = s.call("POST", "kernels", {"name": "python3"}).json()["id"]
        s.call("PATCH", "sessions/" + s.session("target.ipynb")["id"], {"kernel": {"id": new}})

    cases = {
        "restart": ("time.sleep(60)", lambda s, k: s.call("POST", f"kernels/{k}/restart")),
        "autorestart": (killed, lambda s, k: None),
        "interrupt": ("time.sleep(60)", lambda s, k: s.call("POST", f"kernels/{k}/interrupt")),
        # The other notebook keeps its session on the first kernel.
        "session_change": ("time.sleep(4)", new_kernel),
        "shutdown": ("time.sleep(60)", lambda s, k: s.call("DELETE", f"kernels/{k}")),
    }

    def case(name, port):
        s = Server(port, backend)
        try:
            s.write("target.ipynb", notebook(*(cell(c, c, c == "B") for c in "ABC")))
            s.write("other.ipynb", notebook(cell("O", "o")))
            tail, action = cases[name]

            def ran():
                f = s.root / "ran"
                return [line.split() for line in f.read_text().splitlines()] if f.exists() else []

            k = s.session("target.ipynb")["kernel"]["id"]
            s.session("other.ipynb", k)
            s.final(k, s.run(k, "target.ipynb", "A", "1"))
            events = Events(s)
            a = s.run(k, "target.ipynb", "A", stamp % "A" + tail)
            until("A", ran)
            rids = [
                a,
                *(s.run(k, "target.ipynb", c, stamp % c) for c in "BC"),
                s.run(k, "other.ipynb", "O", stamp % "O"),
            ]
            t0 = time.time()
            action(s, k)
            r = {"call_s": round(time.time() - t0, 3)}
            time.sleep(12)
            rows = ran()
            r |= {
                "ran": [x[0] for x in rows],
                "in_new_process": [x[0] for x in rows if x[1] != rows[0][1]],
                "events_after_s": [(round(t - t0, 3), what) for t, what, _ in events.rows],
                "kernel_exists": s.call("GET", f"kernels/{k}", ok=False).status_code == 200,
                "status_A_B_C_O": [s.result(k, x)[0] for x in rids],
                "queue": s.queue(k),
            }
            d = s.call(
                "POST", f"kernels/{k}/execute", {"code": stamp % "D", "metadata": {}}, ok=False
            )
            r["new_request"] = d.status_code
            if d.ok:
                rid = d.json()["request_id"]
                done = until("D", lambda: s.result(k, rid)[0] not in (202, 300), 8, True)
                r["new_request_ends_in_8s"] = bool(done)
            r["busy_shown_in_file"] = {
                i: c["metadata"] for i, c in s.disk("target.ipynb").items() if c["metadata"]
            }
            return r
        finally:
            s.close()

    with ThreadPoolExecutor(len(cases)) as pool:
        return dict(zip(cases, pool.map(case, cases, range(port, port + len(cases))), strict=True))


def scenario_document(port, backend, with_id=False):
    """Rename, replacement, copy, deletion and storage failures while nobody is connected.

    One server per case, four at a time: a room kept in memory must not leak into the next case.
    """
    nb = notebook(cell("A", "a"), cell("B", "b", True), cell("C", "c"))

    def rename(s):
        s.call("PATCH", "contents/target.ipynb", {"path": "renamed.ipynb"})

    def replace(s):
        rename(s)
        s.write("target.ipynb", nb)

    def recreate(s):
        s.call("DELETE", "contents/target.ipynb")
        s.call(
            "PUT", "contents/target.ipynb", {"type": "notebook", "format": "json", "content": nb}
        )

    cases = {
        "control": lambda s: None,
        "rename": rename,
        "rename_then_same_name": replace,
        "delete_then_same_name": recreate,
        "copy": lambda s: s.call("POST", "contents/", {"copy_from": "target.ipynb"}),
        "deleted": lambda s: s.call("DELETE", "contents/target.ipynb"),
        # The room of A is in memory; whether B looks the file up again is the question.
        "storage_fail": lambda s: (s.flags / "fail").touch(),
        "storage_hang": lambda s: (s.flags / "hang").touch(),
    }

    def files(s):
        return {
            p.name: {i: text(c) for i, c in s.disk(p.name).items()}
            for p in sorted(s.root.glob("*.ipynb"))
        }

    def case(name, port):
        # A short idle timeout shows whether a room retries a failed save when it is evicted.
        extra = ["--Extension.loro_room_idle_timeout=15"] if name == "storage_fail" else []
        s = Server(port, backend, extra=extra)
        try:
            s.write("target.ipynb", nb)
            s.write("free.ipynb", nb)
            if name.startswith("unopened"):
                # The first look-up of the notebook fails or never returns. C is in another one.
                k = s.session("free.ipynb")["kernel"]["id"]
                flag = s.flags / name.split("_")[1]
                flag.touch()
                s.run(k, "target.ipynb", "A", mark("A"))
                s.run(k, "free.ipynb", "C", mark("C"))
                until("order", lambda: s.order() == "AC", 5, True)
                r = {"ran_while_unavailable": s.order(), "queue": s.queue(k)}
                flag.unlink()
                until("order", lambda: "C" in s.order(), 5, True)
                return {**r, "ran_after": s.order()}
            k = s.session("target.ipynb")["kernel"]["id"]
            # What the JupyterLab extension reads from the shared document's state.
            room = (
                s.call("PUT", "loro/session/target.ipynb", {}).json()["roomId"] if with_id else None
            )
            rids = [s.run(k, "target.ipynb", "A", gate("A"), room)]
            until("A", lambda: s.order() == "A")
            rids += [
                s.run(k, "target.ipynb", "B", mark("B", "42"), room),
                s.run(k, "target.ipynb", "C", mark("C", "43"), room),
            ]
            time.sleep(
                1.5
            )  # Let the room save what A cleared, so the change below is not a save conflict.
            cases[name](s)
            (s.root / "release").touch()
            until("C ran", lambda: s.order() == "ABC", 6, True)
            time.sleep(3)
            r = {"ran": s.order(), "status": [s.result(k, x)[0] for x in rids], "queue": s.queue(k)}
            for f in ("fail", "hang"):
                (s.flags / f).unlink(missing_ok=True)
            if name.startswith("storage"):
                time.sleep(11)  # More than one maximal autosave interval.
                r["files_before_eviction"] = files(s)["target.ipynb"]
                time.sleep(12 if name == "storage_fail" else 0)
            r["files"] = {n: c for n, c in files(s).items() if n != "free.ipynb"}
            r["fileid"] = (
                "jupyter_server_fileid | extension was successfully loaded"
                in (s.home / "server.log").read_text()
            )
            return r
        finally:
            s.close()

    names = [*cases, "unopened_fail", "unopened_hang"]
    with ThreadPoolExecutor(4) as pool:
        return dict(zip(names, pool.map(case, names, range(port, port + len(names))), strict=True))


def scenario_load(port, backend, mixed=False, count=500, document=True):
    """500 cells in four notebooks on one kernel over HTTP. Without a document only results are kept."""
    # EXTRA: server options to compare, for example --Extension.loro_save_delay=10
    s = Server(port, backend, extra=os.environ.get("EXTRA", "").split())
    try:
        docs = [f"d{i}.ipynb" for i in range(4)]
        ids = [f"c{i}" for i in range(count)]
        for d in docs:
            s.write(d, notebook(*(cell(i, i) for i in ids[docs.index(d) :: 4])))
        k = s.session(docs[0])["kernel"]["id"]
        for d in docs[1:]:
            s.session(d, k)
        png = (
            "import struct,zlib,os\nfrom IPython.display import Image,display\n"
            "def _p(n=1024):\n raw=b''.join(b'\\0'+os.urandom(n) for _ in range(n))\n"
            " c=lambda t,d: struct.pack('>I',len(d))+t+d+struct.pack('>I',zlib.crc32(t+d))\n"
            " return b'\\x89PNG\\r\\n\\x1a\\n'+c(b'IHDR',struct.pack('>IIBBBBB',n,n,8,0,0,0,0))"
            "+c(b'IDAT',zlib.compress(raw,0))+c(b'IEND',b'')\n"
        )
        s.final(k, s.run(k, docs[0], ids[0], png))
        s.run(k, docs[0], ids[0], gate("A"))
        until("A", lambda: s.order() == "A")
        base = s.rss()
        big = set(range(25, count, 25)) if mixed else set()
        each, t0, rids = [], time.perf_counter(), []
        for i, cid in enumerate(ids):
            code = str(i)
            if i in big:
                code = "display(Image(_p()))" if i % 50 else "print('x'*(512*1024))"
            t = time.perf_counter()
            rids.append(s.run(k, docs[i % 4] if document else None, cid, code))
            each.append(time.perf_counter() - t)
        accepted = time.perf_counter() - t0
        listing = s.call("GET", f"kernels/{k}/execute")
        (s.root / "release").touch()
        t0 = time.perf_counter()
        peak, lists = 0, []
        while True:
            t = time.perf_counter()
            r = s.call("GET", f"kernels/{k}/execute")
            lists.append(time.perf_counter() - t)
            peak = max(peak, len(r.content))
            if not r.json()["requests"]:
                break
            time.sleep(0.05)
        drained = time.perf_counter() - t0
        time.sleep(3)
        after = s.rss()
        time.sleep(float(os.environ.get("SETTLE", 0)))
        settled = s.rss()["VmRSS"]
        sizes = [len(s.call("GET", f"kernels/{k}/requests/{r}").content) for r in rids]
        each.sort()
        return {
            "mixed": mixed,
            "document": document,
            "count": count,
            "accept_total_ms": round(accepted * 1e3),
            "accept_p50_ms": round(each[len(each) // 2] * 1e3, 2),
            "accept_p99_ms": round(each[int(len(each) * 0.99)] * 1e3, 2),
            "drain_ms": round(drained * 1e3),
            "listing_queued_B": len(listing.content),
            "listing_peak_B": peak,
            "listing_max_ms": round(max(lists) * 1e3, 1),
            "rss_before_KiB": base["VmRSS"],
            "rss_after_KiB": after["VmRSS"],
            "rss_peak_KiB": after["VmHWM"],
            "rss_settled_KiB": settled,
            "results_B": sum(sizes),
            "files_B": sum((s.root / d).stat().st_size for d in docs),
            "snapshots_B": sum(
                f.stat().st_size for f in (s.home / "data").rglob("*") if f.is_file()
            ),
        }
    finally:
        s.close()


def scenario_memory(port, backend, rounds=6):
    """Rerun ten cells of one notebook, each with a new 1 MiB image."""
    s = Server(port, backend, extra=["--Extension.loro_room_idle_timeout=5"])
    try:
        ids = [f"c{i}" for i in range(10)]
        s.write("target.ipynb", notebook(*(cell(i, i) for i in ids)))
        k = s.session("target.ipynb")["kernel"]["id"]
        code = (
            "import os\nfrom IPython.display import display\n"
            "display({'image/png': __import__('base64').b64encode(os.urandom(1 << 20)).decode()}, raw=True)"
        )
        rows = [s.rss()["VmRSS"]]
        for _ in range(rounds):
            for r in [s.run(k, "target.ipynb", i, code) for i in ids]:
                assert s.final(k, r)[0] == 200
            time.sleep(1.5)
            rows.append(s.rss()["VmRSS"])
        time.sleep(10)
        return {
            "rss_KiB_by_round": rows,
            "rss_after_eviction_KiB": s.rss()["VmRSS"],
            "file_B": (s.root / "target.ipynb").stat().st_size,
            "snapshot_B": sum(f.stat().st_size for f in (s.home / "data").rglob("*.loro")),
        }
    finally:
        s.close()


def main():
    p = argparse.ArgumentParser()
    p.add_argument(
        "scenario",
        choices=[
            "api",
            "restart",
            "restart_idle",
            "document",
            "document-id",
            "memory",
            "load",
            "load-mixed",
            "load-nodoc",
            "load-mixed-nodoc",
        ],
    )
    p.add_argument("--port", type=int, required=True)
    p.add_argument("--backend", default="loro", choices=["loro", "yjs"])
    a = p.parse_args()
    try:
        if a.scenario == "document-id":
            assert a.backend == "loro"
            out = scenario_document(a.port, a.backend, with_id=True)
        elif a.scenario.startswith("load"):
            out = scenario_load(
                a.port, a.backend, "mixed" in a.scenario, document="nodoc" not in a.scenario
            )
        else:
            out = globals()["scenario_" + a.scenario](a.port, a.backend)
    except Exception:
        traceback.print_exc()
        sys.exit(1)
    print(json.dumps({"scenario": a.scenario, "backend": a.backend, **out}, indent=1))


if __name__ == "__main__":
    main()
