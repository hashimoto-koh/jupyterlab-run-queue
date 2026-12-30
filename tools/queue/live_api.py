"""Try the run queue routes on a real server, as clients that come and go.

Usage: python tools/queue/live_api.py SCENARIO [--port N] [--backend loro|yjs] [--auth token|password]

Every scenario starts its own loopback server under a sub-path, with temporary
configuration, data and notebooks, and prints one JSON object. It fails when a
check does. Neither code nor outputs are printed.
"""
# ruff: noqa: E501, S101, S311, T201

from __future__ import annotations

import argparse
import json
import os
import random
import re
import secrets
import signal
import statistics
import sys
import threading
import time
import uuid
from pathlib import Path

import requests
import websocket

sys.path.insert(0, str(Path(__file__).parents[1] / "phase0"))
from live_server import Server, cell, gate, mark, notebook, saved, text, until

V1 = "run-queue/v1/"


class QueueServer(Server):
    """A server its clients log in to with a token, or with a password and cookies."""

    def __init__(self, port, backend, auth, extra=()):
        self.auth, self.password = auth, secrets.token_hex(12)
        extra = [f"--RunQueueApp.collaboration_backend={backend}", *extra]
        if auth == "password":
            from jupyter_server.auth import passwd

            extra += [
                "--IdentityProvider.token=",
                f"--PasswordIdentityProvider.hashed_password={passwd(self.password)}",
            ]
        super().__init__(port, backend, base="/probe/", extra=extra)

    def _up(self):
        assert self.proc.poll() is None, "the server ended"
        try:
            self.http = self.client()
            return self.http.get(self.url + "status", timeout=2).ok
        except requests.ConnectionError:
            return False

    def stop_kernels(self):
        """Stop the kernels a killed server left: those with a file in its runtime folder."""
        ours = str(self.home / "runtime")
        for proc in Path("/proc").glob("[0-9]*"):
            try:
                if ours in (proc / "cmdline").read_text():
                    os.kill(int(proc.name), signal.SIGKILL)
            except (OSError, ValueError):
                continue

    def client(self):
        http = requests.Session()
        if self.auth == "token":
            http.headers["Authorization"] = "token " + self.token
            return http
        login = self.url.removesuffix("api/") + "login"
        http.get(login, timeout=5)
        form = {"_xsrf": http.cookies.get("_xsrf"), "password": self.password}
        http.post(login, data=form, timeout=5, allow_redirects=False)
        http.headers["X-XSRFToken"] = http.cookies.get("_xsrf")
        return http


class Notebook:
    """A client of one notebook."""

    def __init__(self, server, path, kernel_id, document_id):
        self.s, self.path, self.kernel_id, self.document_id = server, path, kernel_id, document_id

    def call(self, method, route, body=None, ok=True, **query):
        params = query if body else {"document_id": self.document_id, **query}
        return self.s.call(
            method, f"{V1}kernels/{self.kernel_id}/{route}", body, ok=ok, params=params
        )

    def queue(self):
        return self.call("GET", "queue").json()

    def body(self, operation, view=None, **fields):
        view = view or self.queue()
        return {
            "document_id": self.document_id,
            "generation": view["generation"],
            operation: f"{view['epoch']}.{uuid.uuid4()}",
            **fields,
        }

    def submit(self, *cells, view=None):
        items = [{"cell_id": i, "code": code} for i, code in cells]
        r = self.call("POST", "batches", self.body("batch_id", view, cells=items))
        return [x["request_id"] for x in r.json()["requests"]]

    def result(self, request_id):
        return self.call("GET", f"results/{request_id}").json()

    def ended(self, request_id, timeout=60):
        return until(
            "end", lambda: (lambda r: r if r["ended"] else None)(self.result(request_id)), timeout
        )


def open_notebook(s, *cells, path="target.ipynb"):
    s.write(path, notebook(*cells))
    kernel_id = s.session(path)["kernel"]["id"]
    # The id a page gets when it opens the notebook.
    if s.backend == "loro":
        document_id = s.call("PUT", f"loro/session/{path}", {}).json()["roomId"]
    else:
        body = {"format": "json", "type": "notebook"}
        document_id = (
            "json:notebook:" + s.call("PUT", f"collaboration/session/{path}", body).json()["fileId"]
        )
    return Notebook(s, path, kernel_id, document_id)


def scenario_leave(s):
    """T01: every client leaves while A runs; B was removed, and C still runs."""
    nb = open_notebook(s, cell("A", "a", True), cell("B", "b", True), cell("C", "c", True))
    header = [f"{k}: {v}" for k, v in s.http.headers.items() if k in ("Authorization",)]
    cookie = "; ".join(f"{c.name}={c.value}" for c in s.http.cookies)
    channels = websocket.create_connection(
        s.url.replace("http", "ws", 1) + f"kernels/{nb.kernel_id}/channels",
        header=header,
        cookie=cookie or None,
        timeout=10,
    )
    a, b, c = nb.submit(("A", gate("A")), ("B", mark("B", "42")), ("C", mark("C", "43")))
    until("A", lambda: s.order() == "A")
    states = [r["state"] for r in nb.queue()["requests"]]
    assert states == ["running", "queued", "queued"], states
    generation = nb.queue()["generation"]
    assert nb.call("DELETE", f"queued/{b}", generation=generation).json()["state"] == "cancelled"
    # Everybody leaves. From here to the end of C there is no connection at all.
    channels.close()
    s.http.close()
    time.sleep(1)
    (s.root / "release").touch()
    until("C", lambda: s.order() == "AC")
    # Yjs has no room for a notebook that no page has open: only the results are kept.
    in_document = s.backend == "loro"
    if not in_document:
        time.sleep(3)
    on_disk = {
        i: saved(s, nb.path, i, v, timeout=10 if in_document else 0)
        for i, v in (("A", "41"), ("C", "43"))
    }
    kept = text(s.disk(nb.path)["B"]) == ["77", 17]
    # Another client comes back.
    s.http = s.client()
    first = [nb.result(r) for r in (a, b, c)]
    assert all([nb.result(r) for r in (a, b, c)] == first for _ in range(3))
    by_document = f"{V1}documents/{nb.document_id.removeprefix('json:notebook:')}/results"
    assert [s.call("GET", f"{by_document}/{r}").json() for r in (a, b, c)] == [
        {**r, "superseded": r["request_id"] == b} for r in first
    ]
    assert [r["state"] for r in first] == ["succeeded", "cancelled", "succeeded"]
    assert s.order() == "AC"
    assert set(on_disk.values()) == {in_document}, on_disk
    assert [first[i]["document_updated"] for i in (0, 2)] == [in_document] * 2
    assert [
        [text({"outputs": r["outputs"], "execution_count": r["execution_count"]})]
        for r in (first[0], first[2])
    ] == [[["41", 1]], [["43", 2]]]
    assert kept
    return {"ran": "A once, C once, B never", "on_disk": on_disk, "B_kept": kept, "reads_equal": 4}


def scenario_race(s, rounds=150):
    """T02: removals and stops thrown at the moment a request starts."""
    nb = open_notebook(s, *(cell(i, i) for i in "ABCD"))
    nb.ended(nb.submit(("A", "pass"))[0])
    tally = {"removed": 0, "refused": 0, "stop_both": 0, "stop_one": 0, "stop_none": 0}
    ran = 0

    def lines():
        f = s.root / "order"
        return f.read_text().split() if f.exists() else []

    http = s.client()
    for n in range(rounds):
        view = nb.queue()
        stop = n % 2
        body = nb.body("operation_id", view)
        wait = random.uniform(0, 0.03)
        ids = nb.submit(*((i, mark(f"{n}{i} ")) for i in "ABC"), view=view)
        answers = []
        url = f"{s.url}{V1}kernels/{nb.kernel_id}/"

        def act(stop=stop, wait=wait, ids=ids, body=body, answers=answers, url=url, view=view):
            time.sleep(wait)
            if stop:
                answers.append(http.post(url + "stop-after-current", json=body, timeout=30))
            else:
                q = {"document_id": nb.document_id, "generation": view["generation"]}
                answers.append(http.delete(f"{url}queued/{ids[1]}", params=q, timeout=30))

        thread = threading.Thread(target=act)
        thread.start()
        thread.join()
        (last,) = nb.submit(("D", mark(f"{n}D ")))
        assert nb.ended(last)["state"] == "succeeded"
        if stop:
            assert answers[0].status_code == 200, answers[0].status_code
            removed = answers[0].json()["removed"]
            tally[["stop_none", "stop_one", "stop_both"][min(len(removed), 2)]] += 1
        else:
            assert answers[0].status_code in (200, 409), answers[0].status_code
            removed = [ids[1]] if answers[0].status_code == 200 else []
            tally["removed" if removed else "refused"] += 1
        expected = [f"{n}{i}" for i, r in zip("ABC", ids, strict=True) if r not in removed]
        now = lines()
        assert now[ran:] == [*expected, f"{n}D"], (n, stop, len(removed))
        ran = len(now)
        states = [nb.result(r)["state"] for r in ids]
        assert states == ["cancelled" if r in removed else "succeeded" for r in ids], states
    log = (s.home / "server.log").read_text()
    interrupts = len(re.findall(r"interrupted|KeyboardInterrupt|Reconnecting to kernel", log))
    assert interrupts == 0
    return {"rounds": rounds, **tally, "interrupts_or_dropped_clients": interrupts}


def scenario_auth(s):
    """Who is not logged in, or sends no XSRF token with a cookie, gets nothing."""
    nb = open_notebook(s, cell("A", "a"))
    done = nb.submit(("A", mark("A")))[0]
    nb.ended(done)
    view = nb.queue()
    kernel = f"{V1}kernels/{nb.kernel_id}/"
    document = f"{V1}documents/{nb.document_id.removeprefix('json:notebook:')}/results"
    q = {"document_id": nb.document_id, "generation": view["generation"]}
    batch = nb.body("batch_id", view, cells=[{"cell_id": "A", "code": mark("X")}])
    calls = [
        ("GET", kernel + "queue", q, None),
        ("GET", kernel + "batches/x", q, None),
        ("GET", kernel + "operations/x", q, None),
        ("GET", kernel + f"results/{done}", q, None),
        ("GET", document, None, None),
        ("GET", f"{document}/{done}", None, None),
        ("GET", f"kernels/{nb.kernel_id}/execute", None, None),
        ("GET", f"kernels/{nb.kernel_id}/requests/{done}", None, None),
    ]
    changes = [
        ("POST", kernel + "batches", None, batch),
        ("POST", kernel + "stop-after-current", None, nb.body("operation_id", view)),
        ("PATCH", kernel + "queued", None, nb.body("operation_id", view, cells=[])),
        ("POST", kernel + "queued/remove", None, nb.body("operation_id", view, cells=[])),
        ("POST", kernel + f"requests/{done}/input", None, nb.body("operation_id", view, value="x")),
        ("DELETE", kernel + f"queued/{done}", q, None),
        ("POST", f"kernels/{nb.kernel_id}/execute", None, {"code": mark("X")}),
        ("POST", f"kernels/{nb.kernel_id}/input", None, {"input": "x"}),
        ("DELETE", f"kernels/{nb.kernel_id}/requests/{done}", None, None),
    ]

    def codes(http, what):
        return {
            http.request(
                m, s.url + p, params=q, json=b, timeout=10, allow_redirects=False
            ).status_code
            for m, p, q, b in what
        }

    stranger = codes(requests.Session(), calls + changes)
    assert stranger == {403}, stranger
    out = {"not_logged_in": sorted(stranger), "routes": len(calls + changes)}
    if s.auth == "password":
        no_xsrf = s.client()
        del no_xsrf.headers["X-XSRFToken"]
        out["cookie_without_xsrf"] = sorted(codes(no_xsrf, changes))
        assert out["cookie_without_xsrf"] == [403]
    time.sleep(0.5)
    assert s.order() == "A"
    log = (s.home / "server.log").read_text()
    assert "open('order'" not in log
    assert s.token not in log
    assert s.password not in log
    return out


def scenario_batch(s, count=500):
    """A batch of 500 cells: its time, and the size of the list."""
    ids = [str(uuid.uuid4()) for _ in range(count)]
    nb = open_notebook(s, *(cell(i, "") for i in ids))
    nb.submit((ids[0], gate("A")))
    until("A", lambda: s.order() == "A")
    line = (
        "値の合計 = 前処理(読み込んだ表, 列の名前, 欠けた値の扱い, 並べ替えの順番) + 後処理(集計した表)  # 長い説明を付けた行"
        * 2
    )
    accept, listing, size = [], [], 0
    for turn in range(9):
        items = [{"cell_id": i, "code": line} for i in ids]
        body = nb.body("batch_id", cells=items)
        t = time.perf_counter()
        nb.call("POST", "batches", body)
        accept.append((time.perf_counter() - t) * 1e3)
        if turn % 3 == 1:
            # All of them were edited since.
            waiting = {r["cell_id"]: r for r in nb.call("GET", "queue").json()["requests"][1:]}
            cells = [
                {
                    "cell_id": i,
                    "code": line + " ",
                    "requests": [{k: waiting[i][k] for k in ("request_id", "version")}],
                }
                for i in ids
            ]
            nb.call("PATCH", "queued", nb.body("operation_id", cells=cells))
        t = time.perf_counter()
        r = nb.call("GET", "queue")
        listing.append((time.perf_counter() - t) * 1e3)
        assert len(r.json()["requests"]) == count + 1
        size = max(size, len(r.content))
        removed = nb.call("POST", "stop-after-current", nb.body("operation_id")).json()["removed"]
        assert len(removed) == count
    (s.root / "release").touch()
    out = {
        "count": count,
        "accept_p50_ms": round(statistics.median(accept), 1),
        "accept_max_ms": round(max(accept), 1),
        "listing_p50_ms": round(statistics.median(listing), 1),
        "listing_max_ms": round(max(listing), 1),
        "listing_B": size,
    }
    assert out["accept_max_ms"] <= 250, out
    assert size <= 256 * 1024, out
    return out


def scenario_restart(s):
    """T08: the server stops, or is killed, with a cell that runs and one that waits."""
    out = {}
    for how in ("SIGTERM", "SIGKILL"):
        path = f"{how}.ipynb"
        nb = open_notebook(s, cell("A", "a"), cell("B", "b"), cell("C", "c"), path=path)
        a = nb.submit(("A", mark(f"{how}-A ", "'kept'")))[0]
        before = nb.ended(a)
        until("saved", lambda nb=nb, a=a: nb.result(a)["saved"])
        b, c = nb.submit(("B", gate(f"{how}-B ")), ("C", mark(f"{how}-C ")))
        until("B", lambda how=how: f"{how}-B" in s.order())
        s.proc.send_signal(getattr(signal, how))
        s.proc.wait(30)
        if how == "SIGKILL":
            # Nobody is left to stop the kernels of that server.
            s.stop_kernels()
        s.start()
        until("server", s._up)
        room = open_notebook_again(s, nb)
        by_document = f"{V1}documents/{nb.document_id.removeprefix('json:notebook:')}/results"
        states = {r["request_id"]: r["state"] for r in s.call("GET", by_document).json()["results"]}
        kept = s.call("GET", f"{by_document}/{a}").json()
        assert kept["outputs"] == before["outputs"]
        assert room.queue()["requests"] == []
        d = room.submit(("A", mark(f"{how}-D ")))[0]
        assert room.ended(d)["state"] == "succeeded"
        assert f"{how}-C" not in s.order()
        assert s.order().count(f"{how}-B") == 1
        out[how] = [states.get(r) for r in (a, b, c)]
    assert out == {
        "SIGTERM": ["succeeded", "lost", "cancelled"],
        # What was not over is not known: there is no result, and no second run.
        "SIGKILL": ["succeeded", None, None],
    }, out
    return out


def open_notebook_again(s, nb):
    """The notebook, on the kernel a page would start for it."""
    kernel_id = s.session(nb.path)["kernel"]["id"]
    if s.backend == "loro":
        s.call("PUT", f"loro/session/{nb.path}", {})
    return Notebook(s, nb.path, kernel_id, nb.document_id)


def folder_bytes(folder, pattern):
    return sum(p.stat().st_size for p in folder.rglob(pattern))


def scenario_images(s, rounds=12, count=10, size=1_000_000):
    """T10: a cell that shows ten images, run again and again."""
    nb = open_notebook(s, cell("A", "a"))
    code = (
        "import os, base64\nfrom IPython.display import display\n"
        f"for _ in range({count}): display({{'image/png': base64.b64encode(os.urandom({size * 3 // 4})).decode()}}, raw=True)"
    )
    data = s.home / "data" / "jupyterlab_run_queue"
    rss, snapshots, times = [], [], []
    for _ in range(rounds):
        t = time.perf_counter()
        done = nb.ended(nb.submit(("A", code))[0])
        times.append(time.perf_counter() - t)
        about = {k: v for k, v in done.items() if k != "outputs"}
        assert (done["state"], len(done["outputs"])) == ("succeeded", count), about
        last = done["outputs"][-1]["data"]["image/png"]
        until("saved", lambda last=last: saved_image(s, nb.path) == last, 30)
        rss.append(s.rss()["VmRSS"] * 1024)
        snapshots.append(sum(p.stat().st_size for p in data.glob("*/*.loro")))
    until(
        "written", lambda: nb.result(done["request_id"])["saved"] and not list(data.rglob("*.tmp"))
    )
    results = folder_bytes(data, "results/*.json")
    out = {
        "rounds": rounds,
        "shown_MB": round(count * size / 1e6),
        "notebook_MB": round((s.root / nb.path).stat().st_size / 1e6, 1),
        "room_MB_max": round(max(snapshots) / 1e6, 1),
        "room_MB_last": round(snapshots[-1] / 1e6, 1),
        "history_MB": round(folder_bytes(data, "history/*/*.loro") / 1e6, 1),
        "results_MB": round(results / 1e6, 1),
        "rss_MB": [round(r / 1e6) for r in rss],
        "run_p50_s": round(statistics.median(times), 2),
    }
    if s.backend == "loro":
        assert max(snapshots) < 80e6, out
    return out


def saved_image(s, path):
    outputs = s.disk(path).get("A", {}).get("outputs") or [{}]
    return "".join(outputs[-1].get("data", {}).get("image/png", ""))


def scenario_pages(s, rounds=60):
    """T09: pages that come, run a cell, and go."""
    nb = open_notebook(s, cell("A", "a"))
    header = [f"Authorization: token {s.token}"]
    ws = s.url.replace("http", "ws", 1)
    room = f"loro/ws/notebook/{nb.document_id}"

    def visit():
        sockets = [
            websocket.create_connection(ws + route, header=header, timeout=10)
            for route in (f"kernels/{nb.kernel_id}/channels", room)[
                : 2 if s.backend == "loro" else 1
            ]
        ]
        (request,) = nb.submit(("A", "print('x' * 1000)"))
        for socket in sockets:
            socket.close()
        s.http.close()
        assert nb.ended(request)["state"] == "succeeded"

    def used():
        s.http.close()
        until("closed", lambda: s.call("GET", f"kernels/{nb.kernel_id}").json()["connections"] == 0)
        time.sleep(1.5)
        proc = Path("/proc") / str(s.proc.pid)
        return {
            "fds": len(list((proc / "fd").iterdir())),
            "threads": len(list((proc / "task").iterdir())),
            "rss_MB": round(s.rss()["VmRSS"] / 1e3, 1),
        }

    for _ in range(10):
        visit()
    before = used()
    for _ in range(rounds):
        visit()
    after = used()
    out = {"rounds": rounds, "before": before, "after": after}
    assert after["fds"] - before["fds"] <= 3, out
    assert after["threads"] - before["threads"] <= 3, out
    assert after["rss_MB"] - before["rss_MB"] <= 20, out
    return out


def main():
    scenarios = {k[9:]: v for k, v in globals().items() if k.startswith("scenario_")}
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scenario", choices=sorted(scenarios))
    parser.add_argument("--port", type=int, default=18990)
    parser.add_argument("--backend", choices=("loro", "yjs"), default="loro")
    parser.add_argument("--auth", choices=("token", "password"), default="token")
    args = parser.parse_args()
    s = QueueServer(args.port, args.backend, args.auth)
    try:
        s.backend = args.backend
        out = scenarios[args.scenario](s)
    finally:
        s.close()
    print(
        json.dumps({"scenario": args.scenario, "backend": args.backend, "auth": args.auth, **out})
    )


if __name__ == "__main__":
    main()
