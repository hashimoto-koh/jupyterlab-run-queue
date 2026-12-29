# JupyterLab Run Queue

Runs the cells of a notebook on the Jupyter server: a reload, a closed laptop or a
dropped connection does not stop them, and their outputs are in the notebook when you
come back.

> **Status: in development, not released.** The package is on neither PyPI nor npm.

JupyterLab Run Queue is a fork of
[`jupyter-server-nbmodel`](https://github.com/datalayer/jupyter-server-nbmodel) by
Datalayer, with the panel of
[`jupyterlab-cell-queue`](https://github.com/quietuseful/jupyterlab-cell-queue) rewritten for a
queue on the server. It is maintained separately, and not endorsed by either project.
[UPSTREAM.md](UPSTREAM.md) records the revisions and the licenses.

It is one Python package, `jupyterlab-run-queue`, that holds the server extension
(`jupyterlab_run_queue`) and the JupyterLab extension (`jupyterlab-run-queue`). Run the
snippet below in JupyterLab, reload the page, and the numbers go on.

```py
import time

for i in range(1, 1000):
    print(i)
    time.sleep(1)
```

Streaming outputs also work with `tqdm`, whose progress bar overwrites its line
instead of printing one line per update.

```py
from tqdm import tqdm  # Standard tqdm, not tqdm.notebook
import time

for i in tqdm(range(100)):
    time.sleep(0.1)  # Simulate long-running process
```

`tqdm.notebook` and other widgets work too, within [limits](#widgets).

## Requirements

- Python `>=3.11` and Jupyter Server `>=2.0.1,<3`.
- JupyterLab `>=4.7,<5`, or a Jupyter Notebook 7 that is made with it.
- Nothing else for live output sync: the extension hosts the shared notebooks itself, in
  [Loro](https://loro.dev) rooms.
- `jupyter-server-fileid`, installed and enabled with this package. It tells a notebook from another
  one put in its place, and follows it when it is renamed. Cells are not queued without it.
- With the Yjs backend (see below): `jupyter-collaboration`.

What it was tested with, on Linux with Chromium. Other versions may work.

| | |
| --- | --- |
| Python, JupyterLab, Jupyter Server | 3.12, 4.7.0, 2.21.3 |
| Loro | `loro` 1.21.3, `loro-sync` 2.2.2, `nbmodel` 2.1.3 |
| Python kernel | ipykernel 7.4.0 |
| Julia kernel | IJulia 1.34.5, with Julia 1.11.9 and 1.13.5 |
| Widgets | ipywidgets 8.1.9 |
| Other extensions | `jupyterlab-execute-time` 3.4.0, `jupyterlab-cell-flash` 0.4.0, `jupyterlab-freeze` 0.1.2, `jupyterlab-unfold` 0.3.4 |

It goes by the messages of the kernel and sends it no code of its own, so other kernels should work
too. Jupyter Notebook 7 was not tested.

## Install

From a checkout, with Node.js installed:

```bash
pip install ".[lab]"
```

This brings JupyterLab. Where it is already installed, and for API-only use, `pip install .` is
enough. A wheel made with `python -m build` installs without Node.js.

Both extensions are enabled by the installation. Restart the server, reload the page, and check with
`jupyter server extension list` and `jupyter labextension list`. To turn the extension off without
removing it, and on again:

```bash
jupyter labextension disable jupyterlab-run-queue
jupyter labextension enable jupyterlab-run-queue
```

### Beside other extensions

Only one extension can execute the cells. Installing this one disables the JupyterLab
extensions of `jupyter-server-nbmodel` and `jupyterlab-cell-queue`, and JupyterLab's own
cell executors. If one of them was enabled again, JupyterLab names it and the command that
disables it.

The server extension of `jupyter-server-nbmodel` has to be disabled by hand. While it is
enabled this extension stays inactive: notebooks open as they do in JupyterLab, and running
a cell shows this command instead.

```bash
jupyter server extension disable jupyter_server_nbmodel
```

Uninstalling or disabling this package gives JupyterLab its own executor back.

With `jupyterlab-freeze`, a frozen cell is not run and keeps its outputs, as in JupyterLab. Without
that extension a cell that was frozen runs.

### Coming from jupyter-server-nbmodel

- Configuration: `c.Extension.…` is now `c.RunQueueApp.…`, and
  `JUPYTER_SERVER_NBMODEL_COLLABORATION_BACKEND` is now
  `JUPYTERLAB_RUN_QUEUE_COLLABORATION_BACKEND`. The old names are not read.
- The JupyterLab setting `outputRecovery` has to be turned on again.
- The old Loro snapshots, in the `nbmodel_loro` directory of Jupyter's data directory, are
  neither read nor deleted: a room starts again from its `.ipynb` file. Save the notebooks,
  stop the server and close the JupyterLab pages before switching.
- A `jupyter_server_nbmodel` entry left in the metadata of a cell is ignored.

### Coming from jupyterlab-cell-queue

There is nothing to move: its queue lived in the page. The commands have other names, under
`run-queue:`. *Stop After Current Cell* is the same; the rest is under
[Running cells](#running-cells).

### Renamed and replaced notebooks

A notebook is known by its file id. The id follows a rename made in JupyterLab. A file
overwritten in place, by a tool that writes into the same inode, keeps the id: it is taken
for the same notebook, and the changes are merged into the open room.

If the file id extension was disabled, running a cell says so and queues nothing: a notebook would be
known by its path only, and the one that takes its place would get its outputs and its results. Run
`jupyter server extension enable jupyter_server_fileid`, restart the server and reload the page.

## Running cells

Run cells as usual: **Run All**, a selection, Shift+Enter several times in a row.

- **When the page can be closed.** The status bar shows `Run Queue:` with the cells that run and
  wait. While it says *being sent*, the server does not have every cell yet, and closing the page
  asks for a confirmation. After that the cells run without it.
- **Waiting cells** are marked *Queued*, and keep their previous outputs and number until they
  start.
- **When the server does not answer**, the cells are sent again with the same id until it does, and
  are queued once. The server refuses an id older than `epoch_lifetime`; the page then looks for the
  cells in the queue and the results. What is run next waits, until the answer is known or you choose
  *Give up* in the notification.
- **A full queue, or a kernel that was restarted meanwhile**: nothing is queued, and a notification
  says why. Nothing is sent again by itself.
- **Inputs** are asked on every page that has the notebook open. The first answer is taken. It shows
  in the outputs, as `········` for a password.
- **Edited cells.** A note under a cell says when its code is no longer the one that ran.
- **Errors** skip the cells that wait behind, unless the cell is tagged `raises-exception`. An
  interrupt stops the running cell and skips those that wait, tagged or not. To let the running
  cell finish, use *Stop After Current Cell* instead.
- **A cell whose end is not known**, because its kernel died or the server stopped, says so. It is
  not run again by itself.

### The Run Queue panel

*Show Run Queue* in the command palette, the icon in the right sidebar, or a click on `Run Queue:`
in the status bar. It lists the cells of the current notebook that run or wait, with their number,
their first line and whether an edit has reached the server. A click on one goes to the cell, also
after it moved.

| Command | |
| --- | --- |
| *Stop After Current Cell* (`run-queue:stop-after-current`) | Takes every waiting cell of the notebook out. The running one goes on. Cells run later are queued as usual |
| *Remove Selected Cells From Run Queue* (`run-queue:remove-selected-cells`) | Takes the selected cells out, however often they wait. Also in the context menu of a cell |
| **Remove**, on a line of the panel | Takes that one request out |

A cell that has started is never taken out, and none of these interrupts the kernel. If the server
does not answer, the change is sent again until it does, in the order things were asked for: cells run
after it, and answers to an input, wait for it. If that took longer than `epoch_lifetime`, the queue and
the results tell whether it was made. When it was not, a notification says so, and it is not made anew.
When nothing tells, what comes next waits until you choose *Give up*.

What you typed for an input is sent once. If it is not known whether the kernel got it, the cell asks
again as long as the kernel waits, and what you did after it waits too.

### Changing a cell that waits

- **An edit** replaces the code that waits. It is sent half a second after the last key, or when the
  editor loses the focus. Until the panel no longer says *edit not sent yet* or *sending the edit*,
  the earlier code runs if the turn of the cell comes. Closing the page before that asks for a
  confirmation.
- Only the page where the edit was made sends it. A line that says *differs from the cell* waits with
  another code than the cell has, for example because the file was changed by another program. *Use
  the edited code* sends the one in the cell.
- **A cell left empty** is not sent: the earlier code still waits.
- **Deleting, splitting or merging** cells, or making them Markdown or raw, takes them out. Undoing
  that does not queue them again. Moving a cell changes neither its place in the queue nor its code.
- **Clearing the outputs of the running cell** clears what it printed so far. What it prints next shows.
- **Editing the running cell** changes nothing of what runs. Its outputs still go to the cell.

### When the kernel goes away

Restarting, changing or shutting down the kernel ends the cells that run and wait, for every notebook
that uses it. A server can also be set to shut down idle kernels (`MappingKernelManager.cull_idle_timeout`,
off by default): the variables are then lost, and with `cull_busy` even a running cell is ended. The
panel says so when that is set. This extension does not change those settings.

### Who may do what

Running cells, taking them out, editing them and answering an input take the `write` right on
`contents`, and `execute` on `kernels`. The rights are checked when a cell is queued. **What was
queued runs to its end even if the right is withdrawn afterwards**, also with no page open, and
writes its outputs to the notebook. To stop it, someone who still has the rights uses *Stop After
Current Cell*, interrupts the kernel or shuts it down; so does whoever runs the server.

### What is kept, and for how long

| | Where | How long |
| --- | --- | --- |
| The notebook, with its outputs | The `.ipynb` file. With Loro it is saved by the server, page or no page; with Yjs while the shared document is open; otherwise when the page saves it | As long as the file |
| The results: the outputs of each cell that ran, and the first line of its code | `results_dir`, one file each, readable by their owner only | 7 days, less when the limits on size or free space are reached |
| The queue, and an input that is waited for | Memory of the server | Until the server stops |
| Snapshots and history of the Loro rooms | `loro_snapshot_dir`, readable by their owner only | Snapshots stay; history as long as the results |

**The outputs are on disk twice**, in the notebook and in the results: clearing the outputs of a cell
does not delete its result. Stop the server and delete `results_dir` to be rid of them, or lower
`result_lifetime`.

**When the server stops**, the cells that wait do not run, and the one that ran is said to be lost.
Results already saved can still be seen, under the cell or in the panel, whatever kernel they came
from. Nothing is run again by itself.

**When the notebook cannot be found or opened** while its cells run, for example because it was moved
outside Jupyter, they run all the same, up to the last one. Their outputs are in the results, and
are offered with *Show* under the cell, to who may read the notebook. A file that took the place of
the notebook gets none of them.

### When something went wrong

| What you see | What to do |
| --- | --- |
| *Kept on the server* under a cell | The outputs did not reach the notebook. *Show* them, then *Put in the cell* |
| A cell whose end is not known | Look at what it changed (files, variables) before running it again: it may have run in part or whole |
| *being sent* that stays | The server does not answer. Keep the page open: the cells are sent once it is back. *Give up* in the notification to go on without them |
| The queue is full | Nothing of that batch was queued. Run it again when there is room, or raise `max_queued_requests` |
| A result is not kept any more | It was older than `result_lifetime`, or made room for others. Run the cell again if its outputs are needed |
| A result could not be saved | The disk has less than `min_free_bytes` left, or cannot be written. Save the notebook elsewhere and make room |
| The page asks to be reloaded | It was away for longer than the history goes back. Copy what you typed meanwhile, then reload |
| The cells do not start | Another program may use the kernel, which the panel says. Interrupt or restart the kernel if it hangs |

### With the `outputRecovery` setting

It is off by default. When it is on, the open pages write the outputs in a shared notebook too, in case
those of the server do not come. The server keeps every result: what is not written by a page is still
under *Show*.

- **A page writes only what it is sure of**: the last run of the cell, in a cell that nobody changed
  since the page asked for the outputs, and that nobody cleared since the run started. After the server
  was started again it is not known what ran last, and nothing is written.
- **While a cell runs**, its outputs may show twice, or beside those of its run before, when several
  pages write them at once.
- **When it ended**, the pages that are open compare the cell with the result, and again when outputs or
  a number come that are not those of the last run, as when a page that wrote them is connected again.
  They put it right up to 5 times for each run. No page does if all of them were closed or opened since,
  or saw the cell being cleared. To a page that was not connected, a run that it missed looks the same.
- **Pages that lose the connection and write the same outputs** may, rarely, leave those of an earlier run
  in the notebook, or show none that the notebook has. Open the notebook again to see what it has, or
  run the cell again. The server still has the result of the last run.
- **Outputs that were cleared may come back** when a page writes that did not hear of it: one that was
  not connected, or was opened later. It cannot tell them from those that never came. The same goes for a
  clear at the very moment the code clears them too.
- **A result that the server fails to read** 10 times is left there, and the cell says so.

### What differs from JupyterLab's own execution

- What a cell asks the page to do through the reply of the kernel is not done: `%load` and
  `%recall` do not fill a cell, `obj?` does not open the pager.
- A notebook that is not shared (`yjs` without `jupyter-collaboration`) gets its outputs from the
  page. Cells that ended while it was closed offer them under the cell. A display that another cell
  updates (`update_display`) after its own cell ended does not change there.
- IJulia 1.34 has no way to update a display from another cell, so that was tested with ipykernel only.

#### Widgets

A widget lives in the kernel, and shows on any page as long as the kernel runs: also one that was
made while no page was open. It is not guaranteed that a widget is as it was after a disconnection,
and once the kernel is gone it does not show any more.

What is printed inside an `Output` widget while a cell runs goes to the outputs of the cell, not into
the widget. So `interact` shows its first output beside the widget, where it stays when the slider is
moved; what is printed from then on goes into the widget.

## Collaboration backend: Loro or Yjs

The notebook a cell writes its outputs into is a shared document. Two backends hold it:

| | `loro` (default) | `yjs` |
| --- | --- | --- |
| Rooms hosted by | this extension | `jupyter-collaboration` (`jupyter_server_ydoc`), which must be installed |
| Install | `pip install .` | `pip install ".[yjs]"` |
| Room of a notebook | `PUT /api/loro/session/{path}` | `PUT /api/collaboration/session/{path}` |
| WebSocket | `/api/loro/ws/notebook/{roomId}` | `/api/collaboration/room/{format}:{type}:{fileId}` |

Loro is the default. To run with Yjs, set the flag, in any of these ways:

```bash
jupyter lab --RunQueueApp.collaboration_backend=yjs
JUPYTERLAB_RUN_QUEUE_COLLABORATION_BACKEND=yjs jupyter lab
```

```python
# jupyter_server_config.py
c.RunQueueApp.collaboration_backend = "yjs"
```

With `loro` the extension does not need `jupyter-collaboration` at all.

With `yjs` a notebook is a shared document only while a page has it open, and for a minute
after. The cells keep running, but what they print later is not in the notebook: it is in
their [results](#run-queue-api) only.

### The Loro endpoints

- `PUT /api/loro/session/{path}` answers `{"roomId", "fileId"?, "format": "json", "type": "notebook"}`.
  `roomId` is the file id of `jupyter-server-fileid` when that extension runs (it is
  then also returned as `fileId`), else an id derived from the path, which changes when
  the notebook is renamed. `roomId` is the `document_id` of an execution request, which
  has to be a file id.
- `GET /api/loro/ws/notebook/{roomId}` is the room's WebSocket, speaking the
  [loro-sync](https://github.com/datalayer/loro-sync) protocol. It is authenticated like
  any Jupyter WebSocket (`?token=` or the login cookie). Who may write `contents`
  updates the room; who may only read them views it (the first frame says which).

### The notebook file

The `.ipynb` stays what every other tool reads. A room is loaded from it, and saved
back to it `loro_save_delay` seconds (1 by default) after the last change. A Loro
snapshot of the room is kept beside, in `loro_snapshot_dir` (by default a directory of
Jupyter's data directory, not the notebooks' folder): a client that reconnects after
the room left memory merges what it holds instead of duplicating it, and reopening a
notebook does not parse it again.

A file changed outside its room (git, an editor, a script) is merged into the room
cell by cell, by cell id: added cells are inserted, removed ones deleted, changed ones
updated in place, and what was typed in the room meanwhile stays. The room is never
replaced by the file. Open notebooks are checked every `loro_file_poll_interval`
seconds (1 by default), and again whenever they are saved.

A Loro document holds every value it ever had: ten runs of a cell that shows an image are ten
images. When a room is larger than `loro_history_limit`, and most of it is history, it starts
again from a recent version. The history goes to files for up to `result_lifetime`. A page that
was disconnected meanwhile catches up from them. If it was also edited meanwhile, its edits are
merged cell by cell and it asks to be reloaded; if the files are gone, they are not merged.

### In JupyterLab

The server writes its backend to the page (`runQueueCollaborationBackend`), and the
JupyterLab extension follows it.

With `loro`:

- A notebook opens on its room: `PUT /api/loro/session/{path}`, then the room's
  WebSocket. Its shared model is a `LoroNotebook` of
  [`@datalayer/nbmodel/jupyter`](https://github.com/datalayer/nbmodel/blob/main/docs/docs/jupyter.md),
  on which JupyterLab's notebook and cell models run unchanged. The content does not
  come through the contents API, and saving sends nothing: the server saves the room.
- The editor of a cell is bound to the cell's Loro text: what is typed is sent as text
  splices, and what the others type arrives as editor changes. Their carets and
  selections show in the editor, with their name and color.
- Undo and redo cover your own changes in the whole notebook, never what the others or
  the server wrote.
- A cell is executed by the server, which writes the outputs into the room: a stream
  grows in place for everyone.
- A connection the server lets view only gets a read-only notebook.
- Other files (text, Markdown) keep the contents API.

With `yjs` the extension steps aside: notebooks open as JupyterLab and
`jupyter-collaboration` open them.

The extension disables JupyterLab's `@jupyterlab/codemirror-extension:binding` and
registers the same editor extension (`shared-model-binding`) itself: it binds a Loro
cell with the Loro binding and any other shared model with JupyterLab's Yjs binding.

`jupyter-collaboration` is not needed with `loro`. If it is installed, its notebook
plugins (`@jupyter/docprovider-extension:ynotebook` and
`@jupyter/collaboration-extension:userEditorCursors`) cannot run beside the Loro
backend: the server disables them in the pages it serves. No configuration file is
changed, and they are back with `yjs`.

### Settings

| Setting (`c.RunQueueApp.…`) | Default | |
| --- | --- | --- |
| `collaboration_backend` | `loro` | `loro` or `yjs` |
| `execute_reply_timeout` | `10.0` | Seconds the reply of a cell and the end of its outputs may come apart before one is taken for lost; `0` waits forever |
| `document_timeout` | `2.0` | Seconds a cell waits for its notebook to open; past them it runs, and its outputs are in its result only |
| `epoch_lifetime` | `600.0` | Seconds a batch or a stop can be sent again without being done twice |
| `max_queued_requests` | `1000` | Cells that may wait for one kernel |
| `max_queued_bytes` | 16 MiB | Bytes of code that may wait for one kernel |
| `max_operations`, `max_operation_bytes` | `100000`, 32 MiB | What is remembered per kernel to answer operations sent again. A tenth is kept for taking cells out. At least 2 operations |
| `results_dir` | Jupyter data dir | Where the results are kept |
| `result_lifetime` | 7 days | Seconds a result is kept |
| `max_result_bytes`, `max_total_result_bytes` | 1 GB, 5 GB | Bytes of the files of the results kept per kernel and in all, the oldest ones forgotten first |
| `min_free_bytes` | 2 GB | Space left free on the disk of the results |
| `loro_snapshot_dir` | Jupyter data dir | Where the Loro snapshots are kept |
| `loro_save_delay` | `1.0` | Seconds of quiet before a room is saved to its file |
| `loro_file_poll_interval` | `1.0` | Seconds between checks of an open notebook's file; `0` checks at save only |
| `loro_output_flush_interval` | `0.016` | Least time between two updates carrying a running cell's outputs; `0` sends one per turn of the event loop |
| `loro_history_limit` | 32 MiB | Size of a Loro room above which its history is cut; `0` keeps it all |
| `loro_history_lag` | `60.0` | Seconds of history kept in the room for the pages connected to it when its history is cut |
| `loro_history_max_bytes` | 512 MiB | History kept per room once it was cut |
| `loro_room_idle_timeout` | `60.0` | Seconds a room nobody is connected to stays in memory |

## Uninstall

To remove the extension, execute:

```bash
pip uninstall jupyterlab_run_queue
```

The results and the Loro snapshots stay in Jupyter's data directory (`jupyter --data-dir`).

## Troubleshoot

If you are seeing the frontend extension, but it is not working, check
that the server extension is enabled:

```bash
jupyter server extension list
```

If the server extension is installed and enabled, but you are not seeing
the frontend extension, check the frontend extension is installed:

```bash
jupyter labextension list
```

### Existing notebooks stop receiving live outputs

With the Yjs backend only.

---

![Work in progress](https://img.shields.io/badge/%E2%9A%A0%EF%B8%8F-Work%20in%20progress-E67E22?style=for-the-badge&labelColor=A0522D)

Outputs are saved by the server and never appear in the notebook: the
collaborative history of that document carries updates the browser cannot
integrate.

[**Reconciliation**](https://jupyter-server-nbmodel.datalayer.tech/output-reconciliation) explains what was
found, what writes the outputs in each mode, and the `outputRecovery` setting that works around it.

---

## How it works

Running a cell, or many, is one request: the page sends the code of the cells as a batch, and
the server queues them for the kernel, in order, one at a time.

```mermaid
sequenceDiagram
    actor Page; participant Queue as Server queue; actor Kernel; participant Notebook as Shared notebook
    Page->>+Queue: POST batches (the cells)
    Queue-->>-Page: 202, a request id for each cell
    Note over Page: from here on, the page can be closed
    loop each cell
        Queue->>Kernel: execute_request
        Kernel->>Queue: outputs, idle, reply
        Queue->>Notebook: outputs, execution number
        Notebook-->>Page: the update, on every page open
    end
    loop while a page is open
        Page->>Queue: GET queue
        Queue-->>Page: what runs, waits, or asks for an input
    end
```

The code runs as it was when the cell was run, or last edited while it waited. A batch whose answer was lost is sent again with
the same id, and queued once.

The queue orders only what goes through it: a console that sends code to the kernel itself is not
ordered.

### Run queue API

Clients queue cells, and take them out again, under `/api/run-queue/v1`:

| Route | |
| --- | --- |
| `GET /kernels/{kernel}/queue?document_id=` | The requests of a notebook that run or wait, the `generation` of the kernel and the `epoch` to make operation ids with |
| `POST /kernels/{kernel}/batches` | Queue up to 500 cells, all or none: `{document_id, generation, batch_id, cells: [{cell_id, code, tags?, record_timing?}]}` |
| `GET /kernels/{kernel}/batches/{batch_id}?document_id=` | How that was answered |
| `DELETE /kernels/{kernel}/queued/{request}?document_id=&generation=` | Take one request out before it starts |
| `POST /kernels/{kernel}/stop-after-current` | Take every waiting request of the notebook out: `{document_id, generation, operation_id}` |
| `PATCH /kernels/{kernel}/queued` | Change the code of cells that wait, all or none: `{document_id, generation, operation_id, cells: [{cell_id, code, tags?, requests: [{request_id, version}]}]}` |
| `POST /kernels/{kernel}/queued/remove` | Take every waiting request of some cells out, all or none: the same without `code` |
| `POST /kernels/{kernel}/requests/{request}/input` | Answer the input a request waits for, once: `{document_id, generation, input_id, value}` |
| `GET /kernels/{kernel}/operations/{operation_id}?document_id=` | How that was answered |
| `GET /kernels/{kernel}/results/{request}?document_id=` | State, outputs and execution number of a request |
| `GET /documents/{document}/results[/{request}]` | The results kept for a notebook, whatever kernel they came from. `latest=1` lists the last one of each cell, and the last one the kernel was given when that is another; `request_id=` (repeated) and `batch_id=` choose some |
| `GET /documents?path=` | The `document_id` of a notebook |

- `batch_id` and `operation_id` are `<epoch>.<8 to 64 letters, digits, - or _>`. Sent again, they
  do nothing more and get the same answer. An old epoch is answered `410`.
- A restarted kernel is another `generation`. What was queued before it does not run, and
  operations that name the old one are answered `409`.
- A request that has started is never removed (`409`), and removing never interrupts the kernel.
  `POST /api/kernels/{kernel}/interrupt` does that.
- A cell that fails skips the ones queued behind it for the same notebook, not those of other
  notebooks on the kernel. One tagged `raises-exception` skips nothing.
- A notebook without a file id is answered `409` (`no_file_id`): nothing is queued.
- `delivered` says that the kernel was given a request. Its cell keeps its outputs until then.
- `time` is the clock of the server when it answered, to compare with when a request `started`.
- The answer about one result says with `is_latest` whether nothing ran in the cell since. It is false
  when that is not sure: for all that ran before the server was started, and once the last result of
  the cell is not kept any more.
- `changed_by` is the last operation that edited a request or took it out, if any. It is still there
  when the operation itself is not known any more.
- `clears` counts how often the code of a request cleared its outputs, and `emptied` how often the
  notebook had some then.
- An input that could not be given to the kernel is answered `500` (`input_not_sent`), and can be
  answered again.
- Each request of the queue has the first 16 digits of the SHA-256 of its code as `code_digest`, to
  compare with a cell. A result has all 64. `idle_shutdown` is `null`, or says when the server shuts
  the kernel down: `{seconds, busy, connected}`.
- `PATCH` and `queued/remove` name every waiting request of a cell with its version, as the queue
  shows them. If another page changed the queue since, nothing changes and the answer is `409`.
- A full queue is answered `429`, with `Retry-After`. So is an operation when too many are remembered
  (`too_many_operations`). Cells can still be taken out.
- A request ends `succeeded`, `failed`, `interrupted`, `cancelled` (taken out, or its kernel or
  notebook went away before it ran), `skipped` (after a failure) or `lost` (it was sent, and what
  became of it is not known). A lost request is never run again by itself.
- `outputs_incomplete` says that the kernel did not confirm the end of the outputs.
- `outputs=all`, `errors` or `none` says which outputs the results come with.
- Reading a result does not consume it. Results are written to `results_dir`, readable by their
  owner only, and are still there after the server restarts. They hold the outputs, and the first
  line of the code. `saved` and `save_problem` (`low_space`, `write_failed`) say whether one is on
  disk. One that was forgotten is answered `410` with its `cause`, and is listed under `expired`.
- The queue is not kept: a cell that waits when the server stops does not run.
- Reading takes the `read` and `execute` rights on `kernels` and `read` on `contents`; the rest also
  takes `write` on `contents`. The notebook must have a session on the kernel.

The older routes under `/api/kernels/{kernel}` (`execute`, `requests/{request}`, `input`) go
through the same queue, with the same rights. They are deprecated: the JupyterLab extension no
longer uses them, and a later version will remove them.

---

## Contributing

### Development install

Note: You will need NodeJS to build the extension package.

The `jlpm` command is JupyterLab's pinned version of
[yarn](https://yarnpkg.com/) that is installed with JupyterLab. You may use
`yarn` or `npm` in lieu of `jlpm` below.

```bash
# Clone the repo to your local environment
# Change directory to the jupyterlab_run_queue directory
# Install package in development mode
pip install -e ".[test]"
# Link your development version of the extension with JupyterLab
jupyter labextension develop . --overwrite
# Server extension must be manually installed in develop mode
jupyter server extension enable jupyterlab_run_queue
# Rebuild extension Typescript source after making changes
jlpm build
```

You can watch the source directory and run JupyterLab at the same time in different terminals to watch for changes in the extension's source and automatically rebuild the extension.

```bash
# Watch the source directory in one terminal, automatically rebuilding when needed
jlpm watch
# Run JupyterLab in another terminal
jupyter lab --autoreload
```

With the watch command running, every saved change will immediately be built locally and available in your running JupyterLab. Refresh JupyterLab to load the change in your browser (you may need to wait several seconds for the extension to be rebuilt).

By default, the `jlpm build` command generates the source maps for this extension to make it easier to debug using the browser dev tools. To also generate source maps for the JupyterLab core extensions, you can run the following command:

```bash
jupyter lab build --minimize=False
```

### Development uninstall

```bash
# Server extension must be manually disabled in develop mode
jupyter server extension disable jupyterlab_run_queue
pip uninstall jupyterlab_run_queue
```

In development mode, you will also need to remove the symlink created by `jupyter labextension develop`
command. To find its location, you can run `jupyter labextension list` to figure out where the `labextensions`
folder is located. Then you can remove the symlink named `jupyterlab-run-queue` within that folder.

### Testing the extension

#### Server tests

This extension is using [Pytest](https://docs.pytest.org/) for Python code testing.

Install test dependencies (needed only once):

```sh
pip install -e ".[test]"
# Each time you install the Python package, you need to restore the front-end extension link
jupyter labextension develop . --overwrite
```

To execute them, run:

```sh
pytest
```

#### Frontend tests

This extension is using [Jest](https://jestjs.io/) for JavaScript code testing.

To execute them, execute:

```sh
jlpm
jlpm test
```

#### Integration tests

This extension uses [Playwright](https://playwright.dev/docs/intro) for the integration tests (aka user level tests).
More precisely, the JupyterLab helper [Galata](https://github.com/jupyterlab/jupyterlab/tree/master/galata) is used to handle testing the extension in JupyterLab.

More information are provided within the [ui-tests](./ui-tests/README.md) README.

### Manual testing

```bash
# Terminal 1.
# You can also invoke `make jupyter-server`
jupyter server --port 8888 --autoreload --ServerApp.disable_check_xsrf=True --IdentityProvider.token= --ServerApp.port_retries=0
```

```bash
# Terminal 2.
KERNEL=$(curl -X POST http://localhost:8888/api/kernels)
echo $KERNEL

KERNEL_ID=$(echo $KERNEL | jq --raw-output '.id')
echo $KERNEL_ID

RESPONSE=$(curl --include http://localhost:8888/api/kernels/$KERNEL_ID/execute -d "{ \"code\": \"print('1+1')\" }")
echo $RESPONSE

RESULT_PATH=$(echo $RESPONSE | grep -oP 'Location:\s*\K[^ ]+' | tr -d '\r\n')
echo $RESULT_PATH

URL="http://localhost:8888${RESULT_PATH}"
echo $URL

curl "$URL"
# {"status": "ok", "execution_count": 1, "outputs": "[{\"output_type\": \"stream\", \"name\": \"stdout\", \"text\": \"1+1\\n\"}]"}
```

### Running Tests

Install dependencies:

```bash
pip install -e ".[test]"
```

To run the python tests, use:

```bash
pytest

# To test a specific file
pytest jupyterlab_run_queue/tests/test_handlers.py

# To run a specific test
pytest jupyterlab_run_queue/tests/test_handlers.py -k "test_post_execute"

# To play more of the random stories: on the queue, on a kernel, and on pages
RUN_QUEUE_SEEDS=5000 RUN_QUEUE_API_SEEDS=20 pytest jupyterlab_run_queue/tests/test_random_operations.py
SEEDS=1000 jlpm jest --coverage=false random
# To play one again, with what happened in it
SEED=17 jlpm jest --coverage=false randomOutputs
```

### Development uninstall

```bash
pip uninstall jupyterlab_run_queue
```

### Packaging the extension

See [RELEASE](RELEASE.md)

---

## Credits

JupyterLab Run Queue is built on
[`jupyter-server-nbmodel`](https://github.com/datalayer/jupyter-server-nbmodel) by
[Datalayer](https://datalayer.ai), and its panel comes from
[`jupyterlab-cell-queue`](https://github.com/quietuseful/jupyterlab-cell-queue) by its
contributors. All three are under the BSD-3-Clause license: see [LICENSE](LICENSE),
[LICENSE-jupyterlab-cell-queue](LICENSE-jupyterlab-cell-queue) and [UPSTREAM.md](UPSTREAM.md).
