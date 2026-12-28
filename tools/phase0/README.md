# Upstream characterization

> These probes characterize `jupyter-server-nbmodel` at `53f0c03`, before the package was renamed.
> Run them from the commit that added them (`f811a1f`); later commits have other module names.

These manual probes target the original server at `53f0c03a5c87c4e17e39430ac8c51b475b681cd6`.
They document behavior that is expected to change. Keep the normal upstream tests
and coverage checks separate. Use disposable Linux environments and synthetic data.

## Worker and notebook actions

From the repository root, with Python 3.12, ipykernel 7.4.0, Jupyter Server
2.21.3, JupyterLab 4.7.0 and Node.js 24 in the active environment, run

```sh
python -m tools.phase0.phase0_baseline
node tools/phase0/selection.cjs "$(python -c 'import sys; print(sys.prefix)')"/share/jupyter/lab/static/jlab_core*.js
```

The Python probe uses a real in-process kernel with a temporary IPython profile.
The original worker runs on another thread. A barrier lets the test enqueue work
while the kernel is busy. A test double invokes the handlers directly. No HTTP,
authorization, shared document or ZMQ transport is involved. Channel timestamps
are taken at delivery to the in-process client. The adapter forwards matching
messages to the worker after execution. Missing-channel tests use a simulated
client with a 200 ms reply deadline. Kernel actions use the Server decorator
around controlled coroutines. Timing includes adapter overhead. Peak RSS is
reported in KiB on Linux.

The Node probe checks the bundle digest and exercises the wheel's
`run`, `runAndAdvance`, `runAll`, `runSelected` and `runCells` functions
with a test executor and a minimal notebook model. The mock acceptance event records the
collector boundary. Two synchronous calls in the same session demonstrate the
ambiguity. A control groups targets explicitly. This probe does not exercise
the browser command registry or keyboard bindings.

With TypeScript 5.9.3 and @lumino/coreutils available to Node, also run
`node tools/phase0/executor.cjs`. It transpiles the checkout's executor,
submission queue, settings, metadata, reconciliation and HTTP polling code
in memory. The model and HTTP responses are controlled. The four cases
vary output recovery and loss of the first acknowledgement. Upstream clears
the output areas before sending the first POST, and a rejected first POST
still releases the next submission.

## Additional probes

Run these modules separately with assertions enabled. Exit status zero means
the observations match this upstream revision. Some are behaviors that the
queue implementation must fix.

```sh
python -m tools.phase0.phase0_yjs
python -m tools.phase0.phase0_restart
python -m tools.phase0.phase0_channels
python -m tools.phase0.phase0_fileid
python -m tools.phase0.phase0_profiles
python -m tools.phase0.phase0_load
python -m tools.phase0.phase0_load --mixed
python -m tools.phase0.phase0_load --index
```

- The Yjs probe uses jupyter-ydoc 4.1.1 and pycrdt 0.14.8. It runs the upstream
  resolver against controlled room lookups. The replica receives no updates
  between the initial copy and the final sync. The probe writes the resulting
  model to a temporary file itself. A real collaboration server must separately
  demonstrate disconnection, autosave, file identity and reload.
- The restart probe runs the Jupyter Server manager and jupyter_client automatic
  restarter with process operations and the kernel channel replaced. A recorded
  send means the worker called the channel. It does not imply kernel execution.
  A separate case changes one of two sessions in the Server session database
  while the worker is busy.
- The channel probe uses AsyncKernelClient, Session, pyzmq inproc and the
  original worker. A relay runs synthetic requests on an in-process ipykernel
  and forwards the messages under the client request ID. It can withhold
  the shell reply or idle independently. The deadline is 200 ms. Delayed
  messages are released after a 400 ms observation. This measures behavior
  under controlled ordering, without TCP or a separate kernel process.
- The file ID probe needs [jupyter_server_fileid 0.10.0](https://github.com/jupyter-server/jupyter_server_fileid/tree/c2902acd44b63a421e7226c3bc8b6856943d4c0d).
  It attaches its event listener to a real FileContentsManager. It compares
  the default and local managers on a temporary Linux filesystem and reports
  whether a replacement can still resolve through the original ID.
- The profiles probe requires argon2-cffi. It uses Jupyter Server login forms,
  signed cookies and XSRF checks with an in-memory Tornado connection. The
  legacy cancelled-result handler returns 500. The probe counts policy calls
  and verifies a denial on a separate control with the authorization decorator.
- Load runs require Pillow and Python 3.12. Run each variant three times in
  fresh processes. Compare medians on the same host. Each run uses four
  document IDs on one kernel, leaving 500 results unread until the queue
  drains. The mixed case replaces 20 short cells with ten uncompressed
  1024 × 1024 grayscale PNGs and ten 512 KiB streams. Listing sizes count
  JSON bytes before HTTP compression. Export writes synthetic results to a
  private temporary JSON Lines file, syncs it and checks ID order on reload.
  This measures a candidate representation, separate from upstream storage.
  The index variant times one bulk transaction with 100,000 synthetic replay
  records and tests logical expiry using a 600-second window. Database file
  size excludes the transient journal and any result bodies.

## Live server probes

These start real servers and kernels on loopback, each with a temporary home.
They refuse ports 8880 to 8883 and 8888. Give parallel runs distinct ports and
leave ten free ports after `--port`. Install the extension's wheel first.

```sh
python tools/phase0/live_server.py api --port 18301
python tools/phase0/live_server.py restart --port 18310
python tools/phase0/live_server.py restart_idle --port 18320
python tools/phase0/live_server.py document --port 18330
python tools/phase0/live_server.py document-id --port 18340
python tools/phase0/live_server.py memory --port 18350
python tools/phase0/live_server.py load --port 18360
python tools/phase0/live_server.py load-mixed --port 18360
python tools/phase0/live_generation.py
python tools/phase0/live_channels.py python3 1000
```

- `api` covers the queue, consumed results, issue #102, coalescing by cell id, a
  denying authorizer, XSRF, a sub-path and client-supplied servers.
- `restart` acts on a busy kernel shared by two notebooks. `restart_idle` runs
  cells right after a restart, 20 times.
- `document` sends only a path. `document-id` sends the room id as the browser
  does. Run both with and without `jupyter-server-fileid`. Storage failures come
  from a contents manager in the temporary configuration.
- `memory` reruns cells with images. `load*-nodoc` drops the shared document.
  Run load cases one at a time. `EXTRA` passes server options.
- `live_generation` samples the kernel manager during restarts and sends a
  request between two processes with the old client.

`KEEP=1` keeps the temporary home, which holds the server token, for inspection.

The browser counterpart compares standard commands and outputs.

```sh
cd ui-tests
MODE=ops BACKEND=loro PORT=18501 node phase0_ops.cjs
MODE=display WINDOWING=full BACKEND=loro PORT=18502 node phase0_ops.cjs
MODE=outputs BACKEND=std PORT=18503 node phase0_ops.cjs
MODE=disconnected AWAY=9 BACKEND=yjs PORT=18504 node phase0_ops.cjs
```

`std` needs an environment without this extension. Install ipywidgets for the
output comparison. `AWAY` shortens room retention to 2 seconds and waits longer.

The upstream Playwright test opens `localhost:8888` whatever the configuration
says. Never run it while another server uses that port. Copy it with a different
address, and set the same port in a copy of the Playwright configuration.
Unpack the sources in a directory not named `src`, or Jest also collects it.

## Disconnection experiment

On Linux with Python 3.12, Node.js 24, Git, Chromium system dependencies,
package registry access and loopback available, run from the repository root

```sh
bash tools/phase0/browser-matrix.sh --check
bash tools/phase0/browser-matrix.sh
```

The first command checks staging, virtual environment creation and script
syntax. The second also checks loopback, builds the pinned upstream revision,
installs the wheel in separate default and Yjs environments, and runs all
eight combinations of backend, authentication and recovery. The temporary
directories are removed on exit. A failed scenario sets a nonzero exit code
after the other cases have run. Output mismatches are reported as observations.

For a single case, start with the original extension built and enabled in a dedicated Python
environment. Check `jupyter server extension list` and `jupyter labextension list`.
Install the dependencies in [the UI test guide](../../ui-tests/README.md).
Run these commands from the repository root, using separate installations for
the default Loro backend and the optional Yjs dependencies.

```sh
export PORT=18100
BACKEND=loro RECOVERY=0 node ui-tests/phase0.cjs
BACKEND=loro RECOVERY=1 node ui-tests/phase0.cjs
BACKEND=yjs RECOVERY=0 node ui-tests/phase0.cjs
BACKEND=yjs RECOVERY=1 node ui-tests/phase0.cjs
```

Repeat with `AUTH=password` for browser form login. The controller always
uses a separate random token for API calls. Password mode requires
argon2-cffi and a Python environment with Jupyter Server password login.

The script starts its own authenticated loopback server with temporary
configuration, data and notebook directories. It runs all three cells, waits
for A to enter a file barrier, deletes queued B through the legacy API and
closes the first browser context. It checks tracked WebSockets, kernel connection
count and pending request IDs before releasing A from Node. The second context
authenticates independently and must attach to the same kernel.

Inspect both `disk` and `restored` in the JSON report. Each array records matches
for A's new result, B's previous result and count, and C's new result, in that
order. Observations have a 10-second window each. False values are findings,
even if the process exits successfully. The browser probe does not count kernel
interrupts or test authorizer denial. The separate upstream
Playwright suite remains unchanged.
