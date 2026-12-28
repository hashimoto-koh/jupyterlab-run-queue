# Run queue check

`live_api.py` drives the queue routes on a real server, under a `base_url`, with the package
installed in the active environment. It starts its own server on a loopback port, in a temporary
home, and prints counts and times only. Install `requests` and `websocket-client` beside it.

```bash
python tools/queue/live_api.py leave --port 18951
python tools/queue/live_api.py race --port 18952 --auth password
```

| Scenario | |
| --- | --- |
| `leave` | Every client leaves while a cell runs; the removed cell never runs, the next one does, and the results read the same afterwards |
| `race` | Removals and stops sent around the moment a request starts, 150 times: what was removed did not run, everything else ran once, and nothing was interrupted |
| `auth` | Every route without a login, and with a cookie but no XSRF token |
| `batch` | Time to queue 500 cells, and size of the list |

`--backend yjs` needs the `yjs` extra. No page has the notebook open in `leave`, so with Yjs the
outputs are in the results only.
