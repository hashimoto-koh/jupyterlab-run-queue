# JupyterLab Run Queue

Queue cells on the Jupyter server and decide which ones run next. Once the server
has accepted the cells, you can close the browser and later open the notebook on
another device to check the outputs and manage the remaining queue.

Development takes place on [`feat/server-side-run-queue`](https://github.com/hashimoto-koh/jupyterlab-run-queue/tree/feat/server-side-run-queue).
One Python package installs both the server and JupyterLab extensions.
This fork has not been published to PyPI or npm.

[Install](#install) · [Try it](#try-it) · [Manage the queue](#the-run-queue-panel) ·
[Choose how notebooks are saved](#the-notebook-file) · [Troubleshoot](#troubleshoot)

## Install

Run this in the Python environment that starts JupyterLab. You need Python 3.11
or later, JupyterLab 4.7 or later in the 4.x series, Git and Node.js.

```bash
pip install "git+https://github.com/hashimoto-koh/jupyterlab-run-queue.git@feat/server-side-run-queue"
```

Keep `@feat/server-side-run-queue` in the URL to install the latest Run Queue
commit. Omitting it selects the repository's default branch, `main`, which
still contains the upstream package. Pip checks out the branch in a temporary
directory and builds the extension for you.

If you use `jupyter-server-nbmodel` or `jupyterlab-cell-queue`, see
[Compatibility with other extensions](#compatibility-with-other-extensions)
before switching.

### After installation

1. Save your work and let running and queued cells finish. Restart the **Jupyter
   Server** that serves your notebook. Check the port in the startup log if you
   run more than one server.
2. Reload each open JupyterLab browser tab. If a tab still shows the previous
   behavior, use **Ctrl+Shift+R** (**Cmd+Shift+R** on macOS) to reload it.
3. Open a notebook and choose **Show Run Queue** in the command palette.
   You can also open **Run Queue** from the right sidebar.

**By default, the server saves the notebook file even when JupyterLab's
Autosave Documents is off.** To keep changes in a recovery draft until you
choose Save, select **Settings → Settings Editor → JupyterLab Run Queue →
Notebook saving → Manual save** and restart Jupyter Server. See
[Manual save and recovery drafts](#manual-save-and-recovery-drafts).

### Update an existing installation

To upgrade to a newer package version, add `--upgrade` to the install command.
The branch can also receive fixes without a version change. If you already
have the current version and its dependencies, use this command to reinstall
just the extension from the branch.

```bash
pip install --force-reinstall --no-deps "git+https://github.com/hashimoto-koh/jupyterlab-run-queue.git@feat/server-side-run-queue"
```

Repeat the [restart and reload steps](#after-installation). See the
[changelog](CHANGELOG.md) for changes since the last tag.

### From a prebuilt wheel

A prebuilt wheel requires neither Git nor Node.js. Run this command in the
directory containing your wheel, using its actual filename. For fixes made
after a tag, use a wheel built from the updated branch.

```bash
pip install ./jupyterlab_run_queue-1.0.0+6-py3-none-any.whl
```

### From a local checkout

With Node.js installed, run the following commands from the repository root.

```bash
git switch feat/server-side-run-queue
pip install .
```

If you have built an earlier checkout in the same directory, run `jlpm install`
and `jlpm build:prod` before `pip install .` to refresh the bundled frontend.
Follow the same [restart and reload steps](#after-installation).

## Why this project exists

We are grateful to the authors and contributors of two excellent projects that
make JupyterLab especially useful for long-running calculations.

- Datalayer's [`jupyter-server-nbmodel`](https://github.com/datalayer/jupyter-server-nbmodel)
  lets the server run cells and collect their outputs. You can close the browser or
  lose your connection and still see the results when you return.
- [`jupyterlab-cell-queue`](https://github.com/quietuseful/jupyterlab-cell-queue)
  gives you a clear view of what is running and what is waiting. You can remove one
  waiting cell or stop after the current cell without interrupting a calculation
  that may already have taken hours.

**We created JupyterLab Run Queue because these two extensions cannot be used
together, and we wanted both capabilities in the same notebook.** Both replace
JupyterLab's cell executor (`INotebookCellExecutor`), and only one can be active.
The executor decides what happens when you press Shift+Enter or choose **Run All**.
In `jupyterlab-cell-queue`, the browser tab holds the waiting cells and sends them
to the kernel one at a time. Closing the tab discards the waiting cells.

JupyterLab Run Queue is a fork of `jupyter-server-nbmodel`. We adapted the panel and
commands from `jupyterlab-cell-queue` to work with a queue on the server. A single
executor submits cells to that queue. The server sends one cell at a time to each
kernel, so you can still remove a waiting cell before the kernel receives it.

For example, suppose you queue three cells to train a model, run an optional
diagnostic, and save the model. While training runs, you decide to skip the
diagnostic. Remove just that cell in the **Run Queue** panel. Once the server
confirms the removal, you can close the tab. If training finishes successfully,
the save cell runs next, even if no browser is connected. The same server and
kernel must stay running.

This fork is independently maintained and is not endorsed by either upstream
project. [UPSTREAM.md](UPSTREAM.md) records the revisions, credits and licenses.

## Try it

In a new Python notebook, put these snippets in **two separate cells**.

```python
import time

for i in range(30):
    print(i, flush=True)
    time.sleep(1)
```

```python
print("The second cell ran.")
```

Choose **Run All**. While the first cell counts, the second shows `[*]` and
a blue **Queued** badge with a clock. Wait for the status bar to show
`Run Queue: 1 running, 1 queued`. Reload the page or reopen the same notebook
on another device connected to the same server. The count continues and the
second cell runs when the first finishes.

To test cancellation, run both cells again and click **Remove** beside the
waiting cell in **Run Queue**. The first cell keeps counting. The second
cell keeps its previous output and execution number.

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

The following configurations were tested on Linux with Chromium.

| Component | Tested versions |
| --- | --- |
| Python, JupyterLab, Jupyter Server | 3.12, 4.7.0, 2.21.3 |
| Loro | `loro` 1.21.3, `loro-sync` 2.2.2, `nbmodel` 2.1.3 |
| Python kernel | ipykernel 7.4.0 |
| Julia kernel | IJulia 1.34.5, with Julia 1.11.9 and 1.13.5 |
| Widgets | ipywidgets 8.1.9 |
| Other extensions | `jupyterlab-execute-time` 3.4.0, `jupyterlab-cell-flash` 0.4.0, `jupyterlab-freeze` 0.1.2, `jupyterlab-unfold` 0.3.4 |

Run Queue uses Jupyter kernel messages without injecting language-specific code.
Other kernels may also work. Jupyter Notebook 7 has not been tested.

## Compatibility with other extensions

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

To temporarily disable the frontend, run `jupyter labextension disable jupyterlab-run-queue`
and reload JupyterLab. Run `jupyter labextension enable jupyterlab-run-queue` and
reload to enable it again.

With `jupyterlab-freeze`, a frozen cell is not run and keeps its outputs, as in JupyterLab. Without
that extension a cell that was frozen runs.

### Coming from jupyter-server-nbmodel

- Configuration: `c.Extension.…` is now `c.RunQueueApp.…`, and
  `JUPYTER_SERVER_NBMODEL_COLLABORATION_BACKEND` is now
  `JUPYTERLAB_RUN_QUEUE_COLLABORATION_BACKEND`. The old names are not read.
- There is no `outputRecovery` setting, nor the route that switched it: the pages do not write the
  outputs of a shared notebook. See [Who writes the outputs](#who-writes-the-outputs).
- The old Loro snapshots, in the `nbmodel_loro` directory of Jupyter's data directory, are
  neither read nor deleted: a room starts again from its `.ipynb` file. Save the notebooks,
  stop the server and close the JupyterLab pages before switching.
- A `jupyter_server_nbmodel` entry left in the metadata of a cell is ignored.

### Coming from jupyterlab-cell-queue

There is nothing to move: its queue lived in the page. The commands have other names, under
`run-queue:`. *Stop After Current Cell* is the same; the rest is under
[Running cells](#running-cells).

### Renamed and replaced notebooks

Run Queue tracks notebooks by file ID across renames in JupyterLab, including
folder renames. Replacing a file outside JupyterLab at the same path keeps the
ID. In server autosave mode, Loro merges external changes into the open room.
In manual mode, an external change can [block saving a draft](#manual-save-and-recovery-drafts).

If the file id extension was disabled, running a cell says so and queues nothing: a notebook would be
known by its path only, and the one that takes its place would get its outputs and its results. Run
`jupyter server extension enable jupyter_server_fileid`, restart the server and reload the page.

## Running cells

By default Loro writes the notebook even if JupyterLab autosave is off.
Use [manual save](#manual-save-and-recovery-drafts) to keep a recovery draft instead.

Run cells as usual: **Run All**, a selection, Shift+Enter several times in a row.

- **When the page can be closed.** Keep the page open while the status bar
  says *being sent* or *not confirmed*. Once the server has accepted the cells,
  they can run with the page closed. Keep Jupyter Server and the kernel running.
- **Waiting cells** show `[*]` and a blue *Queued* badge with a clock. Their previous
  outputs and execution counts stay in the notebook until execution starts. Removing a
  waiting cell from the queue reveals its previous number or an empty prompt.
- **When the server does not answer**, the cells are sent again with the same id until it does, and
  are queued once. The server refuses an id older than `epoch_lifetime`; the page then looks for the
  cells in the queue and the results. What is run next waits, until the answer is known or you choose
  *Give up* in the notification. *Give up* stops retries. A request already sent may first
  reach the server after *Stop After Current Cell* and run then. Stop removes requests
  waiting on the server at the instant it processes the command. Check the queue and
  outputs before submitting the cells again.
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
| The notebook, with its outputs | The `.ipynb` file. With Loro the server saves automatically by default. In manual mode use Save to write the file. Yjs saves while the shared document is open. Other backends save when the page saves | As long as the file |
| The results: the outputs of each cell that ran, and the first line of its code | `results_dir`, one file each, readable by their owner only | 7 days, less when the limits on size or free space are reached |
| The queue, and an input that is waited for | Memory of the server | Until the server stops |
| Snapshots and history of the Loro rooms | `loro_snapshot_dir`, readable by their owner only | Snapshots and manual-mode drafts stay. History lasts as long as the results |

**Results are stored separately from the notebook.** In manual mode, new outputs
can be in the shared draft and the results while the original file still has
the previous outputs. Clearing a cell's outputs or discarding a draft does not
delete its execution result. See `result_lifetime` and `results_dir` under [Settings](#settings).

**When the server stops**, the cells that wait do not run, and the one that ran is said to be lost.
Results already saved can still be seen, under the cell or in the panel, whatever kernel they came
from. Nothing is run again by itself.

*Put in the cell* is available only when the server confirms there is no later execution.
Otherwise the dialog says *View only*. The page checks again before putting outputs in the cell.

Each server keeps its own `runs.open-<id>` marker in `results_dir`. After writing the execution
history, it records a clean stop in `runs.closed` and removes its own marker. If another marker
is present at startup, the server logs a warning. **Use a separate results directory for each
running server**, including servers with the same notebook root. Their default directories coincide.
The markers detect overlapping sessions but the servers do not coordinate result or history
writes. A separate `runs.held-*` marker keeps the latest view-only cutoff even if a different
server writes its shutdown record last. Leave these markers in place.

Marker locking was tested on local Linux storage. Tests simulate the writable file requirement
of NFS and unavailable locks. If locking fails, results are still saved. A crash can leave a
marker whose owner cannot be checked. To recover, stop every server using the directory,
move `runs.closed` (if present) and the leftover `runs.open-*` markers out of it, then start
one server. Results loaded during recovery stay view-only until they expire, including
after further clean restarts. New runs can be applied as usual.

Results loaded without a confirmed clean stop, with another server's marker, or with a damaged
execution history are view-only. This includes upgrades from versions without shutdown records.
The restriction survives later restarts. New executions are checked as usual once the history
can be written again. On shutdown, a timeout writing results is logged and the server proceeds
to save the Loro rooms and stop the kernels. Unsaved results may be lost. When setting a
container's shutdown grace period, allow up to 35 seconds for the queue, then up to 30 seconds
for rooms, plus time for kernel shutdown and any system writes already in progress.

**When the notebook cannot be found or opened** while its cells run, for example because it was moved
outside Jupyter, they run all the same, up to the last one. Their outputs are in the results, and
are offered with *Show* under the cell, to who may read the notebook. A file that took the place of
the notebook gets none of them.

### When something went wrong

| What you see | What to do |
| --- | --- |
| *Kept on the server, not in this notebook* under a cell | The outputs did not reach the notebook, and reloading does not bring them. *Show* them, then *Put in the cell* |
| *Did not come to this page. Reload it to see them* | The notebook on the server has the outputs, and this page does not. Reload the page. If they do not come then either, *Show* has them. *Put in the cell* writes them from this page, and they may then be in the notebook twice |
| *Did not come to this page*, and nothing of reloading | The server does not know whether it could write the outputs into the notebook. *Show* has them. Look whether another page has them before *Put in the cell* |
| *It is not known whether the cell shows the outputs of the last execution* | Only in a notebook that is not shared: the server could not give the result to compare them. *Show* has it, if it is kept |
| *Did not come, and the server does not keep them any more* | The outputs are gone. Run the cell again if you need them |
| A cell whose end is not known | Look at what it changed (files, variables) before running it again: it may have run in part or whole |
| *being sent* that stays | The server does not answer. Keep the page open: the cells are sent once it is back. *Give up* in the notification to go on without them |
| The queue is full | Nothing of that batch was queued. Run it again when there is room, or raise `max_queued_requests` |
| A result is not kept any more | It was older than `result_lifetime`, or made room for others. Run the cell again if its outputs are needed |
| A result could not be saved | The disk has less than `min_free_bytes` left, or cannot be written. Save the notebook elsewhere and make room |
| The page asks to be reloaded | It was away for longer than the history goes back. Copy what you typed meanwhile, then reload |
| The cells do not start | Another program may use the kernel, which the panel says. Interrupt or restart the kernel if it hangs |

### Who writes the outputs

In a shared notebook, only the server does. With the last of what a cell printed it writes into the
state of the document, which is not saved in the `.ipynb`, which request that was. A page that has it
has everything that came before, whoever cleared some of it since. Ten seconds after a page heard that
a cell ended, if it does not have that, it asks the server whether the document has it there. If so,
the page says under the cell that the outputs did not come. If not, it says nothing: the room was made
again from the file, or is not open there any more. When the server tells something else later, so does
the page. That
the server could not write the outputs is said at once. When the
server does not know whether it could, the page says so of the runs it saw end. It changes nothing on
its own.

*Put in the cell* writes the outputs, their number and whose they are from the page, in one change that
the other pages get. The dialog may have been open for long, so the page asks the server first, which
says in one answer whether the cell was run again, also when it does not keep that result any more. The
page puts nothing, and says why, when the cell runs again or ran again since, when the outputs came
meanwhile, when the cell is gone or cannot be changed, and when the server cannot tell, because it
cannot be asked or does not keep these outputs any more. That the cell only waits to run again does not
matter. If the page has lost the connection to the document at
that moment, or the cell starts to run in it, the cell may show the outputs of both runs: clear it, or
run it again.

A page of a notebook that is not shared writes the outputs of the runs it sees. It offers those that
came and went while it did not look. When such a notebook is opened, a cell that has the number of
the last run and as much text is taken to have its outputs, although they may be those of a run
before the kernel was restarted.

What you do on a page is another matter: clearing outputs, *Put in the cell*, and running a cell that
is empty, which clears it as in JupyterLab.

### What differs from JupyterLab's own execution

- What a cell asks the page to do through the reply of the kernel is not done: `%load` and
  `%recall` do not fill a cell, `obj?` does not open the pager.
- A notebook that is not shared (`yjs` without `jupyter-collaboration`) gets its outputs from the
  page. Cells that ended while it was closed offer them under the cell. A display that another cell
  updates (`update_display`) after its own cell ended does not change there.
- When no kernel is chosen in the dialog that asks for one, the cells do not run and keep what they show.
  JupyterLab clears them, and goes on as if they had run.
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
| Install from a local checkout | `pip install .` | `pip install ".[yjs]"` |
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
  `roomId` is the file id of the notebook when `jupyter-server-fileid` runs (it is
  then also returned as `fileId`; see [below](#the-notebook-file) for whose), else an id derived from the path, which changes when
  the notebook is renamed. `roomId` is the `document_id` of an execution request, which
  has to be a file id.
- `POST /api/loro/session/{path}` requires write access to contents. Send the live room's
  `roomId` and its Loro `frontiers` (an array of peer and counter pairs). A 204 confirms
  the save. A 409 means the server could not confirm it. In manual mode send
  `action` set to `keep` or `discard` and `draftFrontiers` in place of `frontiers`
  to flush the draft or replace it with the current file. Discard requires the
  exact current version and rejects queued or running work and other connections.
- `GET /api/loro/session/{path}?roomId=…` requires read access to contents. It returns
  `mode` and `saved` (the last confirmed file time or null). For a matching live
  room it also reports `pending`, `changed`, `conflict` and `failed`.
- `GET /api/loro/ws/notebook/{roomId}` is the room's WebSocket, speaking the
  [loro-sync](https://github.com/datalayer/loro-sync) protocol. It is authenticated like
  any Jupyter WebSocket (`?token=` or the login cookie). Who may write `contents`
  updates the room; who may only read them views it (the first frame says which).

### The notebook file

The line below the notebook toolbar shows **Server autosave** or **Manual save**.
This policy applies to all Loro notebooks on one server, including other editors
of the same notebook. JupyterLab's *Autosave Documents* setting does not control
it. Yjs and notebooks using the standard editor keep their own save behavior.

#### Manual save and recovery drafts

1. Open **Settings → Settings Editor** and search for **JupyterLab Run Queue**.
2. Under **Notebook saving**, choose **Manual save**. To enable automatic
   writes to the original file, choose **Server autosave**. Save or discard
   outstanding drafts before switching to automatic writes.
3. Wait for running and queued work to finish, restart **Jupyter Server** and
   reload JupyterLab. Restarting a kernel or refreshing a tab alone does not
   apply the change. Check the active mode below the notebook toolbar.

The choice applies to all Loro notebooks and editors on the server. Other
servers using the same JupyterLab user settings directory also pick it up
at their next start. A change never switches an open room to another store.

**Use server setting** (the default) follows `RunQueueApp.loro_save_mode`,
which defaults to `auto`. An explicit choice in the Settings Editor takes
precedence over both the Python configuration and the command line. If the
preference cannot be read or validated, Run Queue warns in the server log and
uses manual save to protect the original files.

To configure the server default, start JupyterLab with
`jupyter lab --RunQueueApp.loro_save_mode=manual` or set the following in
`jupyter_server_config.py` and restart the server.

```python
c.RunQueueApp.loro_save_mode = "manual"
```

- The **●** on the notebook tab indicates unsaved changes. It clears after
  the server confirms a save if no further changes are pending. If it stays
  visible after an update, see [Troubleshoot](#the-unsaved-dot-stays-after-save).
- **Draft · Manual save** means the server has kept changes separately from
  the file. Reopening the notebook resumes the shared draft, including outputs
  produced after all browsers closed. Closing a tab with **Keep draft and close**
  waits for the server to store the draft. Closing the browser, ending execution,
  evicting an idle room and stopping the server never publish a draft.
- **Save** (Ctrl+S) and **Save All** write the live notebook, including changes
  from other editors. **Save As** to another path creates a separate copy.
  Other software reading the original file sees its last saved version. Save
  before printing or exporting if the export should include your edits.
- **Discard draft…** replaces the shared notebook with the current file after
  confirmation. Close other connections and let queued and running cells finish first.
  A newer edit cancels the discard. This does not delete checkpoints, execution
  results or historical Loro operations.
- If the file changes outside the room (including a checkpoint restore), a
  clean room follows it. With unpublished changes, **File changed · Draft kept**
  blocks Save. Use **Save As** to keep a separate copy before discarding the draft.
  Jupyter's contents API cannot prevent an external write racing the final write.
- Recovery snapshots are owner-only files in `drafts/` under `loro_snapshot_dir`.
  One snapshot per room, including its file revision and edit history, remains
  across restarts without a time limit. Switching to automatic mode leaves these
  files alone. Resolve drafts before switching. Removing a notebook or losing its
  file ID may leave the corresponding draft inaccessible.
- A failed draft write is retried separately. Keep the tab open and copy your
  work if saving fails. An abrupt stop can lose edits that have not reached
  durable storage. A failed explicit Save is never retried as a background
  write to the notebook file.

#### Server autosave (default)

The `.ipynb` stays what every other tool reads. A room is loaded from it, and saved
back to it `loro_save_delay` seconds (1 by default) after the last change. A Loro
snapshot of the room is kept beside, in `loro_snapshot_dir` (by default a directory of
Jupyter's data directory, not the notebooks' folder): a client that reconnects after
the room left memory merges what it holds instead of duplicating it, and reopening a
notebook does not parse it again.

**Save** (Ctrl+S) waits for the server to receive the current edits and save the live room.
The page sends the version of the edits, without sending a copy of the notebook. The server
waits up to five seconds for these edits. If saving cannot be confirmed, keep the page
open, check the connection and notebook permissions, and try saving again. An automatic
save by the same room updates JupyterLab's file metadata when it checks for changes.

If the snapshot directory is full or unwritable, the server still tries to write the
`.ipynb`. It keeps the room in memory past the idle timeout and retries the snapshot.
Free space or fix permissions to let idle rooms leave memory. After a restart, the
server may have to rebuild the room from the notebook. If a returning page has changes
that the recovered history cannot account for, the server disconnects that page to
avoid applying the same edits and outputs twice. This can also happen if someone
changed the file while the room was closed. **Copy unsaved edits before reloading**,
then compare them with the saved file.

A full Jupyter data directory can also prevent Jupyter Server from writing its
signature database, even when the notebook folder is writable. After two consecutive
failures to save the notebook, each connected page gets a warning once until a save
succeeds. Keep the page open and copy any unsaved edits. Check whether the file was
deleted. If it still exists, check disk space and write permissions, then retry Ctrl+S.
Unsaved edits can be lost when the server stops.

A file changed outside its room (git, an editor, a script) is merged into the room
cell by cell, by cell id: added cells are inserted, removed ones deleted, changed ones
updated in place, and what was typed in the room meanwhile stays. The room is never
replaced by the file. Open notebooks are checked every `loro_file_poll_interval`
seconds (1 by default), and again whenever they are saved.

Jupyter Server writes a notebook in place. When something reads it through the server at that
moment, the server takes the half that is there for a damaged file: it renames it to
`<name>.ipynb.invalid`, and puts the one of before the save back, or none. The room takes such a save
for one that failed, and saves the notebook again. It renames and removes no file: `.invalid` stays, and
you can delete it. As before every save, it first reads what is there, and merges what somebody else
wrote.

With the standard file contents manager, the room also checks the device and inode of an existing
`.invalid` file. A replacement can have the same size and modification time. Other contents managers
may only supply timestamps and size, in which case an indistinguishable replacement can be missed.

Two things tell that a save was undone, within 5 seconds of it. Either an `.invalid` file with what was
saved appears, whatever is in the place of the notebook by then. Or the notebook has the time and the
content of before the save, and was not seen with the new one in between: so you can delete `.invalid` as
soon as the notebook is there. Within those seconds, this cannot always be told from your own doing:

- If you rename the notebook to exactly that name outside Jupyter, it comes back once, and `.invalid`
  stays too. If you delete it after Jupyter Server moved it aside and left none, it comes back as well.
- If you put the file of before the save back, with its time, within the second before the room looks, the
  notebook is saved again over it.

Later, it is you who did it. An older notebook that you put back then is merged as any other change, and
the outputs of since are gone from the open notebook. As with any program that saves files, what is
written between the look at the file and the save is lost: the contents API of Jupyter has no way to save
only if nothing changed. When there is no file for a moment and another notebook is put there outside
Jupyter, it is merged with what the room has.

Loro uses a separate `ArbitraryFileIdManager` from `jupyter-server-fileid` for each server root.
Its index is `file_ids.db` in the extension's directory under Jupyter's data directory. On first use,
existing canonical path IDs from the default server manager are imported for that root. Use the
`fileId` returned by the Loro session or `GET /api/run-queue/v1/documents?path=…` for the queue.
The server's own `/api/fileid` can return a different ID. Yjs continues to use the server's index.

A Jupyter rename moves the IDs of the notebook or folder and its children, retiring old IDs at the
destination even if the source has never been opened. Outside Jupyter, moving a file to a new path
makes it a different notebook. The room for `.invalid` is separate. Repeated separators and `.`
components in an API path refer to the same room. Paths containing a `..` component or a backslash
are unsupported. Use one path to a file when working with symbolic or hard links.

When the ID index is locked or cannot be updated, Jupyter file operations can still complete.
The server queues the index changes in memory and retries them in order on the next lookup or
file operation. The affected paths are unavailable to rooms until the index catches up. Resolve
the storage problem before shutting down. Pending index changes do not survive a restart.
During a lock the API can return HTTP 503 (`index_unavailable`). The page retries queue
requests and retries opening a notebook up to three times. If the lock persists, check the
server log for the index location and reopen the notebook once the lock is released.

If the server cannot open `file_ids.db` at startup because it is corrupt or unwritable, it logs
the path and assigns fresh in-memory IDs. Earlier results and room snapshots are not associated with the temporary IDs, and those for temporary
IDs cannot be recovered through the notebook after a restart. The server leaves the original
index in place. Stop all servers sharing it before repairing permissions or moving a damaged
index aside. Check notebook contents before reusing an old index if files changed paths.

A Loro document holds every value it ever had: ten runs of a cell that shows an image are ten
images. When a room is larger than `loro_history_limit`, and most of it is history, it starts
again from a recent version. The history goes to files for up to `result_lifetime`. A page that
was disconnected meanwhile catches up from them. If the server says your offline edits
are in the notebook, reload the page. Pasting the edits again could duplicate them.
If the history files are gone, the server cannot merge those edits. Copy them before
reloading and compare them with the reopened notebook.

### In JupyterLab

The server writes its backend to the page (`runQueueCollaborationBackend`), and the
JupyterLab extension follows it.

With `loro`:

- A notebook opens on its room: `PUT /api/loro/session/{path}`, then the room's
  WebSocket. Its shared model is a `LoroNotebook` of
  [`@datalayer/nbmodel/jupyter`](https://github.com/datalayer/nbmodel/blob/main/docs/docs/jupyter.md),
  on which JupyterLab's notebook and cell models run unchanged. The content does not
  come through the contents API. Save sends the room ID and the current Loro
  version to the server, which writes the live room to the notebook file.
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
| `loro_save_mode` | `auto` | Default when the Settings Editor uses **Use server setting**. Choose `manual` to keep recovery drafts until Save |
| `loro_save_delay` | `1.0` | Seconds of quiet before saving the file or draft |
| `loro_file_poll_interval` | `1.0` | Seconds between checks of an open notebook's file; `0` checks only when it is saved, and just after |
| `loro_output_flush_interval` | `0.016` | Least time between two updates carrying a running cell's outputs; `0` sends one per turn of the event loop |
| `loro_history_limit` | 32 MiB | Size of a Loro room above which its history is cut; `0` keeps it all |
| `loro_history_lag` | `60.0` | Seconds of history kept in the room for the pages connected to it when its history is cut |
| `loro_history_max_bytes` | 512 MiB | History kept per room once it was cut |
| `loro_room_idle_timeout` | `60.0` | Seconds a room nobody is connected to stays in memory |

## Uninstall

Save any drafts you want in the original files before uninstalling.

```bash
pip uninstall jupyterlab-run-queue
```

By default, execution results, snapshots and recovery drafts remain in Jupyter's
data directory (`jupyter --data-dir`).

## Troubleshoot

### A large notebook keeps loading

Loro sends the initial notebook snapshot in one WebSocket message. With
large outputs, the snapshot can be twice the size of the `.ipynb` file.
Older builds could hit the 64 MiB send queue limit and reconnect repeatedly
with `1013 too slow`. Closing the tab could then show
`the provider was disposed before the room synced`.

After updating, [restart Jupyter Server and reload JupyterLab](#after-installation).
The server can now queue up to 1 GiB per Loro connection, including the
message that completes the sync. It also accepts up to 1 GiB per incoming
WebSocket message, for example when pasting cells with large outputs. The
server allocates space as needed. These limits apply only to Loro notebook
connections. A proxy or client may impose a lower limit.

In a local test, a 393 MiB notebook with a video and 126 PNG images sent
about 785 MiB on first sync. The server process peaked at about 5 GiB of
RAM and the browser needed several more GiB. Allow extra memory when
opening several large notebooks at once. The size of the snapshot depends
on the outputs and edit history, so there is no fixed file size cutoff.

If you see **Notebook snapshot too large to sync**,
keep the original file and try opening a copy with large outputs removed.
If you have a [recovery draft](#manual-save-and-recovery-drafts), the file
on disk may be missing unsaved edits.

### The unsaved dot stays after Save

Check the line below the notebook toolbar. **Draft · Manual save** means the
draft still differs from the file. If saving failed or the file changed outside
JupyterLab, keep the page open and [protect your edits](#manual-save-and-recovery-drafts).

If the line says **Manual save** and you have confirmed that the file contains
your changes, reload the affected tab with **Ctrl+Shift+R** or **Cmd+Shift+R**
on macOS. A tab left open during a server restart can keep running the old
frontend. [Upgrade to 1.0.0+6 or later](#update-an-existing-installation)
to get the fix for tabs customized by other extensions.

### A notebook opens as text

If you see raw JSON, do not save it from the text editor. Close the text view
and use **Open With → Notebook**. If necessary, save other work first and
reload JupyterLab. To temporarily disable Run Queue in the JupyterLab
environment, run `jupyter labextension disable jupyterlab-run-queue` and reload.

If the Run Queue entry point loads but its WebAssembly download fails,
JupyterLab uses the standard notebook editor and cell execution. A warning
appears at startup. Keep the tab open and avoid editing the same notebook
on another device in this mode.

### Run Queue is off or the server answered 404

A server started before installation can serve the new frontend without the
queue API. If the page has no Run Queue backend, the extension warns you and
uses JupyterLab's standard cell execution. **Keep the tab open.** Waiting cells
and output recovery across disconnects are unavailable in this mode.

Save your work, wait for running jobs to finish, restart Jupyter Server, and
reload the notebook. Try `1 + 1` in a Python notebook and check for the Run Queue
panel. If the queue API returns a 404 after a submission, check what has already
run before trying again. The extension never resubmits that cell to the kernel
through the standard executor.

Run the following checks in the environment that starts Jupyter Server, which
may differ from the Python environment of your notebook kernel.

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

With the Yjs backend only. The server saves the outputs, and the pages do not get them, not even once
they are reloaded: the collaborative history of the document has updates that the browser cannot
integrate. The outputs are in the `.ipynb` file, and in the results under *Show*. Upstream's page on
[reconciliation](https://jupyter-server-nbmodel.datalayer.tech/output-reconciliation) tells how to find
out and what to do. The `outputRecovery` setting that it names is gone here.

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
| `GET /kernels/{kernel}/queue?document_id=[&changes=1]` | The requests of a notebook that run or wait, the `generation` of the kernel and the `epoch` to make operation ids with |
| `POST /kernels/{kernel}/batches` | Queue up to 500 cells, all or none: `{document_id, generation, batch_id, cells: [{cell_id, code, tags?, record_timing?}]}` |
| `GET /kernels/{kernel}/batches/{batch_id}?document_id=` | How that was answered |
| `DELETE /kernels/{kernel}/queued/{request}?document_id=&generation=` | Take one request out before it starts |
| `POST /kernels/{kernel}/stop-after-current` | Take every waiting request of the notebook out: `{document_id, generation, operation_id}` |
| `PATCH /kernels/{kernel}/queued` | Change the code of cells that wait, all or none: `{document_id, generation, operation_id, cells: [{cell_id, code, tags?, requests: [{request_id, version}]}]}` |
| `POST /kernels/{kernel}/queued/remove` | Take every waiting request of some cells out, all or none: the same without `code` |
| `POST /kernels/{kernel}/requests/{request}/input` | Answer the input a request waits for, once: `{document_id, generation, input_id, value}` |
| `GET /kernels/{kernel}/operations/{operation_id}?document_id=` | How that was answered |
| `GET /kernels/{kernel}/results/{request}?document_id=` | State, outputs and execution number of a request |
| `GET /documents/{document}/results[/{request}]` | The results kept for a notebook, whatever kernel they came from. `latest=1` lists the last one of each cell, and the last one the kernel was given when that is another, each with `in_document`: whether the open document says that it has its outputs, `null` when it is not open or not shared, or could not be read, which `document_unread` says. The answer about one request says with `superseded` whether its cell was run again since, or that this cannot be told. `now` is the time of the server, as in `ended`; `request_id=` (repeated) and `batch_id=` choose some |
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
- `changed_by` is the last operation that edited a request or took it out, if any. It is still there
  when the operation itself is not known any more. The queue says it only with `changes=1`.
- `clears` counts how often the code of a request cleared its outputs.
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
- `outputs_count` is how many outputs the kept result has: what a stream got in a row is one.
  `outputs_length` is how long the text of its streams is, as a terminal shows it, in units of UTF-16.
  The notebook has as much when the server could write it (`document_updated`), until somebody clears it.
- `accepted` in the queue is how many requests of this notebook the kernel got since it started, and
  `last_seq` the number of the last one from any notebook. With them a client notices one that came
  and went between two looks.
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

Use a separate Python environment with JupyterLab 4.7 and Node.js installed.
JupyterLab provides `jlpm`, its pinned version of Yarn. Skip the clone step
if you already have a checkout of the development branch.

```bash
git clone --branch feat/server-side-run-queue https://github.com/hashimoto-koh/jupyterlab-run-queue.git
cd jupyterlab-run-queue
```

Run the following commands from the repository root.

```bash
pip install -e ".[test,lint]"
jlpm install
jlpm build
jupyter labextension develop . --overwrite
jupyter server extension list
jupyter labextension list
```

Check for `jupyterlab_run_queue` in the server list and `jupyterlab-run-queue`
in the frontend list. If the server extension is disabled, run
`jupyter server extension enable --sys-prefix jupyterlab_run_queue`.
After reinstalling the Python package, restore the frontend link with
`jupyter labextension develop . --overwrite`.

For live development, run `jlpm watch` in one terminal and
`jupyter lab --autoreload` in another. Reload the browser after a frontend
rebuild. Use disposable notebooks because restarting the server stops the queue.

`jlpm build` generates source maps for the extension. To include JupyterLab
core source maps, run `jupyter lab build --minimize=False`.

### Testing the extension

Run the Python and frontend tests from the repository root.

```bash
python -m pytest
jlpm test
jlpm lint:check
jlpm build:prod
```

For focused checks, select the tests for the queue API, save settings or
legacy execution endpoint. The project-wide coverage threshold applies to
the full suite, so a subset can miss it even when every selected test passes.

```bash
python -m pytest jupyterlab_run_queue/tests/test_queue_api.py jupyterlab_run_queue/tests/test_lab_settings.py
python -m pytest jupyterlab_run_queue/tests/test_handlers.py -k test_post_execute
```

For longer randomized tests or to replay a specific seed, use the following commands.

```bash
RUN_QUEUE_SEEDS=5000 RUN_QUEUE_API_SEEDS=20 python -m pytest jupyterlab_run_queue/tests/test_random_operations.py
SEEDS=1000 jlpm jest --coverage=false random
SEED=17 jlpm jest --coverage=false randomOutputs
```

See [UI tests](ui-tests/README.md) for Playwright and Galata setup. After
installing the UI test dependencies and browser, run the manual save tests
on their own test server.

```bash
cd ui-tests
JUPYTER_UI_TEST_DRAFTS=1 jlpm playwright test drafts.spec.ts
```

For a manual check, follow [Try it](#try-it) with the default save mode.
Then switch to [Manual save](#manual-save-and-recovery-drafts), restart the
server and repeat. Verify that the original file stays unchanged until Save,
the tab's dot disappears after Save, and another edit brings it back.

### Development uninstall

Run `jupyter labextension list` to locate the development link. Remove the
`jupyterlab-run-queue` symlink created by `jupyter labextension develop`.
If you enabled the server extension manually, run
`jupyter server extension disable --sys-prefix jupyterlab_run_queue`.
Then follow [Uninstall](#uninstall).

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
