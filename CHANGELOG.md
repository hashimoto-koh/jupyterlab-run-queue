# Changelog

## 1.0.0+6

- Raise the Loro send queue limit from 64 MiB per connection and the incoming
  WebSocket limit from 256 MiB per message to 1 GiB each. Report oversized
  initial snapshots instead of reconnecting indefinitely.
- Avoid a file load error when closing a notebook during initial sync.
- Clear the unsaved dot after a successful manual save even when another
  extension has reordered the notebook tab's CSS classes.

## 1.0.0+5

- Choose **Manual save**, **Server autosave** or **Use server setting** in
  JupyterLab's Settings Editor under **JupyterLab Run Queue**. Restart Jupyter
  Server to apply the choice to all Loro notebooks.

## 1.0.0+4

- Show the server's Loro save policy in notebooks. Set
  `RunQueueApp.loro_save_mode` to `manual` to keep shared recovery drafts and
  update the original notebook only on explicit save. The default is `auto`.

## 1.0.0+3

- Show `[*]` and a blue _Queued_ badge with a clock on waiting cells. Keep the
  previous execution count and outputs intact until the cell starts.

## 1.0.0+2

- If Loro fails to load at startup, keep the notebook editor and standard cell
  execution available and warn that Run Queue is off.
- If Jupyter Server has not loaded Run Queue yet, the frontend warns you and uses
  standard JupyterLab cell execution until you restart the server and reload the page.

## 1.0.0+1

### JupyterLab Run Queue

- Forked from `jupyter-server-nbmodel` 0.3.0 and renamed; see [UPSTREAM.md](UPSTREAM.md), and
  the README for what changes in an existing configuration.
- What `jupyter-server-nbmodel` changed up to 1.0.0 is in. JupyterLab 4.7 or later, Python 3.11 or later,
  `loro` 1.21.3 or later and `loro-sync` 2.2.2 or later are required.
- `jupyter-server-fileid` is a dependency, so that a room follows its notebook when it is
  renamed. When it is not enabled, no cell is queued, and a message says how to enable it: another
  notebook at the same path would get the outputs and the results.
- The other extensions that execute cells are disabled in JupyterLab, or named together with the
  command that disables them. Beside an enabled `jupyter_server_nbmodel`, this extension stays
  inactive.
- Run queue API, under `/api/run-queue/v1`: queue a batch of cells once however often it is sent,
  take cells out before they start, and read the results as often as needed. See the README.
- An error skips the cells queued behind it for the same notebook only, and none when the cell is
  tagged `raises-exception`. Running a cell again while it waits queues it twice.
- `DELETE /api/kernels/{id}/requests/{id}` takes a waiting request out and no longer interrupts a
  running one, which is answered `409`. The `cancel_grace_period` setting is gone.
- A restarted kernel ends the requests of the previous one instead of leaving them pending. So does
  a kernel that died and that nothing restarts, and a notebook connected to another kernel.
- Results are kept on disk for 7 days, within limits, and survive a restart of the server.
- Waiting cells can be edited, and removed several at once; an input is answered once.
- `execute_reply_timeout` is 10 seconds instead of 60, and also covers a reply that comes without
  the end of the outputs. After a lost reply the next cells run, unless the cell showed an error.
- `clear_output(wait=True)` clears when the next output comes, and `update_display` updates the
  cells of the notebook that show the display.
- The history of a Loro room is cut when it is large.
- A notebook file no longer disappears, or goes back to older outputs, when it is saved while it
  is checked for changes. A save that failed, or that Jupyter Server undid, is done again; no file is
  renamed for that, and what somebody else wrote meanwhile is merged. The file that Jupyter Server moved
  aside is another notebook, and may be deleted.
- Loro keeps its own file ID index. Equivalent spellings of an API path share a room.
  Jupyter renames move IDs even for folders with brackets in their names and retire stale
  destination IDs even when the source has never been opened.
- Loro saves the notebook even when its snapshot cannot be written. Explicit saves wait
  for the page's edits and report failures. JupyterLab recognizes saves by the same room.
  Startup checks SQLite tables and indexes, and a cold room retries a busy index.
- Rooms keep their unsaved history in memory while snapshot writes fail. After a restart,
  a page with ambiguous edits is asked to reload to prevent duplicate edits and outputs.
  Pages warn when notebook saves fail repeatedly. Recovery instructions fit in a notification
  even for long file names. Pages whose offline edits were merged ask only for a reload.
- The page rechecks missing outputs in case another page cleared them. The _Give up_
  warning explains that a submission can still arrive after _Stop After Current Cell_.
- With the standard file contents manager, a replaced `.invalid` file is detected even when its
  size and modification time match those of its predecessor.
- JupyterLab queues the cells of a **Run All**, or of a selection, in one request. The page can be
  closed once the status bar no longer says that cells are being sent.
- A lost answer is asked for again with the same id. A batch that was refused, or meant for a kernel
  that was restarted, is not sent again.
- Waiting cells keep their outputs and number, and are marked _Queued_. A note says when the code of
  a cell is no longer the one that ran, and when the end of an execution is not known.
- **Run Queue panel**: what runs and waits, with a button to take a cell out, _Stop After Current
  Cell_, _Remove Selected Cells From Run Queue_, and the results that are not in the notebook.
- An edit of a cell that waits changes the code that will run. Cells deleted, split, merged or
  converted leave the queue.
- An input asked by the first cell after the kernel started is no longer lost, which left the cell
  running for ever: the server waits for its input channel to be connected.
- _Undo Cell Operation_ and _Redo Cell Operation_ work on Loro notebooks: they failed with
  "undoManager.on is not a function".
- An input is asked on every page that has the notebook open, answered once, and shown in the
  outputs; a password is not.
- A failed or interrupted cell rejects the promise of `runCell` with a `KernelError`, as in
  JupyterLab. The page no longer polls the routes under `/api/kernels`, and the metadata of a running
  cell no longer holds a `requestUrl`.
- With the Loro backend the server disables the notebook plugins of `jupyter-collaboration` in the
  pages it serves: they opened the notebook in a room of their own.
- An input asked by IJulia (`readline()`) reaches the page: the server failed on a field it did not
  expect.
- With `jupyterlab-freeze`, frozen cells do not run.
- A display that is updated (`update_display`) changes on the open pages too, not only in the
  notebook, and stays before the outputs that follow it.
- What the page sends about a kernel goes in the order the user asked, also between two notebooks that
  share the kernel, and answers to an input too. Cells run after a _Stop_ whose fate is not known wait
  until it is.
- A _Stop_ that failed, with the kernel restarted since, is said to be unknown: it was said not to be
  made, although it may have been.
- An answer that comes late does not bring back the outputs of an earlier run, nor those the user
  cleared, in the notebooks whose outputs the page writes.
- A cell keeps its outputs and number until the kernel was given it, also when that fails.
- An input that could not be given to the kernel is asked again. What comes after one that may not have
  arrived waits until that is known.
- A result that comes late does not replace the outputs of a newer run of the cell that another page
  asked for, nor is it lost when the next run of the cell fails before the kernel has it.
- A page that was not connected while a cell ran again shows the new outputs. It showed none, and wrote
  them a second time in the notebook, when the cell printed text before and after.
- The `outputRecovery` setting and its route are gone. Only the server writes the outputs of a shared
  notebook. A page that does not get them says so under the cell, also when the cell shows those of an
  older run with the same number, and offers to show them. It tells those that the notebook on the
  server has from those that are only in the results, and from those that are not kept any more. The
  server names the last run of each cell in the state of the document, with the last of its outputs: what
  a page has of a run is known, also when somebody or the code cleared it.
- _Put in the cell_ asks the server first, and puts nothing over the outputs of a later run, however long
  the dialog was open. Saved results loaded without a clean shutdown record stay available for
  viewing only. This includes results from versions without that record.
- A busy or read-only Loro index no longer turns a completed file operation into an error.
  Rooms cannot save to affected paths while the index changes are pending.
  The page retries busy index lookups. An index that is corrupt or unwritable at startup
  falls back to temporary IDs and the server logs its path.
- Slow result writes no longer abort server shutdown. Each server has its own open marker.
  Results are still saved when marker locking is unavailable. A later shutdown of another
  server cannot clear a recorded view-only cutoff.
  A damaged history row restricts results loaded at startup without affecting later runs
  once the history has been repaired. The result dialog identifies view-only outputs upfront.
- Results are kept for as long as `result_lifetime` says also when the clock of the server is set.
- A run that began and ended between two looks at the queue is noticed, also when the next one takes
  long, the server cannot be reached at that moment, the page is just opened, or the kernel was
  restarted since. The queue tells for that how many requests it got (`accepted`, `last_seq`).
- A page of a notebook that is not shared does not take the outputs of before a restart for those of a
  later run with the same number, and does not show a cell as running when a later run of it ended.
- Cells keep their outputs and numbers when no kernel is chosen for them. They were cleared, for everyone.
- The same output twice in a row is twice in the notebook. The second one was left out.
- Outputs that come before others, or are added to one that is not the last, show where they are. The
  page had them in another order than the notebook, or did not show them.
- Two streams of the same name in a row show as one, and stay as they are in the notebook. JupyterLab
  wrote the text of the second one into the first as well, for everyone, and showed nothing when one of
  the two went.
- A run that ended is not shown as running again, with what was cleared of it, when an older answer
  about the queue comes last, also when another page restarted the kernel in between.
- When the answer to a _Stop_ was lost, and the server does not remember it any more, the page does not
  tell a number of cells that may be too small, nor that any was taken out or that none waits when
  nothing shows it.
- In a notebook that is not shared, a result is asked for again when the server cannot be reached or
  fails, and one that comes late does not replace the outputs of the run that the page shows.
- Cells that were queued are not said to be refused, nor one that was taken out to be still there, when
  the server failed to say so, also when they end while the page asks. An edit of several cells is said
  to be made only when all of them have it.
- The results of the other cells come when the server fails to give some. One that it fails to give 10
  times is left there, and the cell says so.
- `max_operations` has to be at least 2.
- A list of 500 cells that were edited while they wait is not longer than 256 KiB.
- A cell of a Loro notebook that ran before is shown as running, `[*]`, when it runs again.
- A copy made while a cell runs does not say that its own cell runs.
- After an interrupt, the cells behind do not run even if the reply of the kernel is lost.
- A cell that is twice in one batch ends twice.
- The server does not keep the code of the requests that ended, finds a few results among many without
  going through them all, and applies the same limits to the results after a restart.
- A notebook of the Loro backend that was read while the server saved it has what was saved. Jupyter
  Server took the half that was written for a damaged file, and put the one of before the save back,
  or none. The saved file gets its name again. One that somebody changed, replaced or deleted
  meanwhile stays as it is.
- The `lab` extra no longer installs `jupyter-docprovider` and `jupyter-server-ydoc`, which only the
  Yjs backend needs: they are in the `yjs` extra.
- The Loro snapshots and history are readable by their owner only.
- The routes under `/api/kernels` (`execute`, `requests`, `input`) are deprecated.
- The `kernel_error` of the execution events holds the names of the errors, not their messages.
- The execution routes check the `kernels` and `contents` rights, and that the notebook runs on the
  kernel. A kernel of another server (`server` in the body) is refused.

### Enhancements made

- Loro collaboration backend, the default. The extension hosts the notebook rooms itself
  (`PUT /api/loro/session/{path}`, WebSocket `/api/loro/ws/notebook/{roomId}`, the
  [loro-sync](https://github.com/datalayer/loro-sync) protocol) and no longer needs
  `jupyter-collaboration`. Rooms are loaded from and saved to the `.ipynb` through the
  ContentsManager, with a Loro snapshot kept in `loro_snapshot_dir`; a file changed outside
  its room is merged into it cell by cell.
- `collaboration_backend` setting (`--Extension.collaboration_backend=yjs`, or the
  `JUPYTER_SERVER_NBMODEL_COLLABORATION_BACKEND` environment variable) to run with Yjs:
  the rooms are then those of `jupyter-collaboration`, as before. Install it with the
  `yjs` extra.
- Kernel outputs are written to a Loro room in batches (`loro_output_flush_interval`):
  a cell printing fast makes a few updates, not one per chunk.

### Maintenance and upkeep improvements

- `ExecutionStack(manager, resolver)` takes a `DocumentResolver` in place of the
  `jupyter_server_ydoc` extension; `actions.py` writes through a `CellHandle`
  (`jupyter_server_nbmodel.resolver`).
- The execution stack is disposed when the extension stops.
- New dependencies: `loro>=1.10`, `loro-sync>=2.0.0` (the rooms, their protocol and the
  room handler of the notebook kind) and `nbmodel>=2.0.0` (the notebook mapping on Loro,
  to and from nbformat); in the labextension, `@datalayer/loro-sync` (the provider that
  keeps a notebook in its room) and `@datalayer/nbmodel` (the shared notebook and its
  CodeMirror binding).

## 0.2.10

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.2.8...9a621cb286ce05e8e15bbfacb43359289a968c83))

0.2.9 went to PyPI only, with no tag, so this entry covers it too.

### Enhancements made

- Add a cancel route so a cancelled wait stops the run ([5284c00](https://github.com/datalayer/jupyter-server-nbmodel/commit/5284c00)) ([@echarles](https://github.com/echarles))

### Bugs fixed

- Keep a lost execute reply from wedging a kernel's request queue [#96](https://github.com/datalayer/jupyter-server-nbmodel/pull/96) ([@lawrencelee-insitro](https://github.com/lawrencelee-insitro))

### Maintenance and upkeep improvements

- Depend on the released Datalayer packages [#95](https://github.com/datalayer/jupyter-server-nbmodel/pull/95) ([@echarles](https://github.com/echarles))
- Change comparison operator for PR update check [#93](https://github.com/datalayer/jupyter-server-nbmodel/pull/93) ([@JarLob](https://github.com/JarLob))
- Release on a `v*` tag with no token, drop Jupyter Releaser, rename the workflows to `.yaml` [#97](https://github.com/datalayer/jupyter-server-nbmodel/pull/97) ([@echarles](https://github.com/echarles))

### Documentation improvements

- fix: broken link on readme [#94](https://github.com/datalayer/jupyter-server-nbmodel/pull/94) ([@echarles](https://github.com/echarles))

### Contributors to this release

The following people contributed discussions, new ideas, code and documentation contributions, and review.
See [our definition of contributors](https://github-activity.readthedocs.io/en/latest/use/#how-does-this-tool-define-contributions-in-the-reports).

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2026-08-20&to=2026-10-31&type=c))

@echarles ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2026-08-20..2026-10-31&type=Issues)) | @JarLob ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3AJarLob+updated%3A2026-08-20..2026-10-31&type=Issues)) | @lawrencelee-insitro ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Alawrencelee-insitro+updated%3A2026-08-20..2026-10-31&type=Issues))

## 0.2.8

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.2.7...bfbb9c6371f8345edead02ea5b7827ea4b576182))

### Enhancements made

- Better cross origin behavior [#90](https://github.com/datalayer/jupyter-server-nbmodel/pull/90) ([@echarles](https://github.com/echarles))

### Contributors to this release

The following people contributed discussions, new ideas, code and documentation contributions, and review.
See [our definition of contributors](https://github-activity.readthedocs.io/en/latest/use/#how-does-this-tool-define-contributions-in-the-reports).

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2026-08-18&to=2026-08-20&type=c))

@echarles ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2026-08-18..2026-08-20&type=Issues))

## 0.2.7

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.2.6...d6b9b18d459499f3d3c176ccaa5a52136904024b))

### Enhancements made

- fix: session path [#89](https://github.com/datalayer/jupyter-server-nbmodel/pull/89) ([@echarles](https://github.com/echarles))

### Contributors to this release

The following people contributed discussions, new ideas, code and documentation contributions, and review.
See [our definition of contributors](https://github-activity.readthedocs.io/en/latest/use/#how-does-this-tool-define-contributions-in-the-reports).

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2026-08-17&to=2026-08-18&type=c))

@echarles ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2026-08-17..2026-08-18&type=Issues))

## 0.2.6

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.2.5...8ff2b5f4218f90719c3f88308491965e4e165a45))

### Enhancements made

- fix: streaming reliability [#88](https://github.com/datalayer/jupyter-server-nbmodel/pull/88) ([@echarles](https://github.com/echarles))

### Contributors to this release

The following people contributed discussions, new ideas, code and documentation contributions, and review.
See [our definition of contributors](https://github-activity.readthedocs.io/en/latest/use/#how-does-this-tool-define-contributions-in-the-reports).

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2026-08-15&to=2026-08-17&type=c))

@echarles ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2026-08-15..2026-08-17&type=Issues))

## 0.2.5

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.2.4...aca6abc187eeae45f40b6405199256d5078effba))

### Enhancements made

- feat: settings handler [#86](https://github.com/datalayer/jupyter-server-nbmodel/pull/86) ([@echarles](https://github.com/echarles))

### Contributors to this release

The following people contributed discussions, new ideas, code and documentation contributions, and review.
See [our definition of contributors](https://github-activity.readthedocs.io/en/latest/use/#how-does-this-tool-define-contributions-in-the-reports).

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2026-08-14&to=2026-08-15&type=c))

@echarles ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2026-08-14..2026-08-15&type=Issues))

## 0.2.4

No merged PRs

## 0.2.3

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.2.2...2e5f5be3b4da9966aea583edd6603afe52ab224e))

### Enhancements made

- fix: tqdm [#85](https://github.com/datalayer/jupyter-server-nbmodel/pull/85) ([@echarles](https://github.com/echarles))
- settings for recover + docs [#84](https://github.com/datalayer/jupyter-server-nbmodel/pull/84) ([@echarles](https://github.com/echarles))

### Contributors to this release

The following people contributed discussions, new ideas, code and documentation contributions, and review.
See [our definition of contributors](https://github-activity.readthedocs.io/en/latest/use/#how-does-this-tool-define-contributions-in-the-reports).

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2026-08-10&to=2026-08-13&type=c))

@echarles ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2026-08-10..2026-08-13&type=Issues))

## 0.2.2

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.2.0...7a4e3d6276ae46a582e1e29eb3b3c979425e16fb))

### Bugs fixed

- fix: cell exec order [#83](https://github.com/datalayer/jupyter-server-nbmodel/pull/83) ([@echarles](https://github.com/echarles))

### Contributors to this release

The following people contributed discussions, new ideas, code and documentation contributions, and review.
See [our definition of contributors](https://github-activity.readthedocs.io/en/latest/use/#how-does-this-tool-define-contributions-in-the-reports).

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2026-08-10&to=2026-08-10&type=c))

@echarles ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2026-08-10..2026-08-10&type=Issues))

## 0.2.0

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.1.3...871868ac7fdc6db59304bb16a3c37468acc6a0db))

### Bugs fixed

- enh: synchroniser to workaround YStore discrampencies [#82](https://github.com/datalayer/jupyter-server-nbmodel/pull/82) ([@echarles](https://github.com/echarles))
- Fix timezone handling in execution timestamps [#80](https://github.com/datalayer/jupyter-server-nbmodel/pull/80) ([@samssh](https://github.com/samssh), [@echarles](https://github.com/echarles))

### Maintenance and upkeep improvements

- ci: publish release for trusted publisher [#81](https://github.com/datalayer/jupyter-server-nbmodel/pull/81) ([@echarles](https://github.com/echarles))

### Contributors to this release

The following people contributed discussions, new ideas, code and documentation contributions, and review.
See [our definition of contributors](https://github-activity.readthedocs.io/en/latest/use/#how-does-this-tool-define-contributions-in-the-reports).

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2026-08-09&to=2026-08-10&type=c))

@echarles ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2026-08-09..2026-08-10&type=Issues)) | @samssh ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Asamssh+updated%3A2026-08-09..2026-08-10&type=Issues))

## 0.1.3

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.1.1a5...04dc0cde712fd1cc5df0f7f89def24716dd5d384))

### Enhancements made

- feat: remote server [#71](https://github.com/datalayer/jupyter-server-nbmodel/pull/71) ([@echarles](https://github.com/echarles))

### Other merged PRs

- Bump actions/cache from 5 to 6 [#78](https://github.com/datalayer/jupyter-server-nbmodel/pull/78) ([@echarles](https://github.com/echarles))
- Update pytest-cov requirement from \<7 to \<8 [#77](https://github.com/datalayer/jupyter-server-nbmodel/pull/77) ([@echarles](https://github.com/echarles))
- Update pytest requirement from ~=8.2 to >=8.2,\<10.0 [#76](https://github.com/datalayer/jupyter-server-nbmodel/pull/76) ([@echarles](https://github.com/echarles))
- Bump actions/checkout from 6 to 7 [#75](https://github.com/datalayer/jupyter-server-nbmodel/pull/75) ([@echarles](https://github.com/echarles))
- Bump actions/setup-python from 6 to 7 [#74](https://github.com/datalayer/jupyter-server-nbmodel/pull/74) ([@echarles](https://github.com/echarles))
- Bump actions/download-artifact from 7 to 8 [#73](https://github.com/datalayer/jupyter-server-nbmodel/pull/73) ([@echarles](https://github.com/echarles))
- Bump actions/upload-artifact from 6 to 7 [#72](https://github.com/datalayer/jupyter-server-nbmodel/pull/72) ([@echarles](https://github.com/echarles))
- bump: 0.1.2 [#70](https://github.com/datalayer/jupyter-server-nbmodel/pull/70) ([@echarles](https://github.com/echarles))
- Bugfix / Errors when triggering restart kernel and run all cells [#51](https://github.com/datalayer/jupyter-server-nbmodel/pull/51) ([@truongle1501](https://github.com/truongle1501), [@echarles](https://github.com/echarles))

### Contributors to this release

The following people contributed discussions, new ideas, code and documentation contributions, and review.
See [our definition of contributors](https://github-activity.readthedocs.io/en/latest/use/#how-does-this-tool-define-contributions-in-the-reports).

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2026-07-22&to=2026-08-09&type=c))

@echarles ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2026-07-22..2026-08-09&type=Issues)) | @truongle1501 ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Atruongle1501+updated%3A2026-07-22..2026-08-09&type=Issues))

## 0.1.1a5

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.1.1a4...ac6c647308fae05cd63bc9184b9fa6bafd900080))

### Bugs fixed

- Fix file descriptor leak in ExecutionStack.cancel() and dispose() [#64](https://github.com/datalayer/jupyter-server-nbmodel/pull/64) ([@YDawn](https://github.com/YDawn), [@echarles](https://github.com/echarles))

### Maintenance and upkeep improvements

- fix: build with latest jupyterlab [#68](https://github.com/datalayer/jupyter-server-nbmodel/pull/68) ([@echarles](https://github.com/echarles), [@krassowski](https://github.com/krassowski))
- Bump actions/checkout from 4 to 6 [#61](https://github.com/datalayer/jupyter-server-nbmodel/pull/61) ([@echarles](https://github.com/echarles))
- Bump actions/cache from 4 to 5 [#60](https://github.com/datalayer/jupyter-server-nbmodel/pull/60) ([@echarles](https://github.com/echarles))
- Bump actions/upload-artifact from 4 to 6 [#59](https://github.com/datalayer/jupyter-server-nbmodel/pull/59) ([@echarles](https://github.com/echarles))
- Bump actions/download-artifact from 4 to 7 [#58](https://github.com/datalayer/jupyter-server-nbmodel/pull/58) ([@echarles](https://github.com/echarles))
- Bump actions/setup-python from 5 to 6 [#53](https://github.com/datalayer/jupyter-server-nbmodel/pull/53) ([@echarles](https://github.com/echarles))

### Documentation improvements

- Enhancements to README [#69](https://github.com/datalayer/jupyter-server-nbmodel/pull/69) ([@echarles](https://github.com/echarles))

### Contributors to this release

The following people contributed discussions, new ideas, code and documentation contributions, and review.
See [our definition of contributors](https://github-activity.readthedocs.io/en/latest/use/#how-does-this-tool-define-contributions-in-the-reports).

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2025-10-30&to=2026-07-22&type=c))

@echarles ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2025-10-30..2026-07-22&type=Issues)) | @krassowski ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Akrassowski+updated%3A2025-10-30..2026-07-22&type=Issues)) | @YDawn ([activity](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3AYDawn+updated%3A2025-10-30..2026-07-22&type=Issues))

## 0.1.1a4

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.1.1a2...740c31d03daa816dd32171da4fd0e3a0d7801093))

### Enhancements made

- feat:support gateway kernel client [#45](https://github.com/datalayer/jupyter-server-nbmodel/pull/45) ([@dualc](https://github.com/dualc))
- Split javascript and python source files [#37](https://github.com/datalayer/jupyter-server-nbmodel/pull/37) ([@echarles](https://github.com/echarles))

### Bugs fixed

- Fix crash when handling a stream after non-stream output [#48](https://github.com/datalayer/jupyter-server-nbmodel/pull/48) ([@krassowski](https://github.com/krassowski))
- Propagate Error to API [#44](https://github.com/datalayer/jupyter-server-nbmodel/pull/44) ([@Darshan808](https://github.com/Darshan808))
- Remove outdated references to [rtc] in README [#32](https://github.com/datalayer/jupyter-server-nbmodel/pull/32) ([@Darshan808](https://github.com/Darshan808))

### Maintenance and upkeep improvements

- Fix build and CI [#50](https://github.com/datalayer/jupyter-server-nbmodel/pull/50) ([@krassowski](https://github.com/krassowski))
- Bump actions/create-github-app-token from 1 to 2 [#36](https://github.com/datalayer/jupyter-server-nbmodel/pull/36) ([@dependabot](https://github.com/dependabot))

### Documentation improvements

- Diagram fix: Kernel doesn't update Y doc, Server does [#41](https://github.com/datalayer/jupyter-server-nbmodel/pull/41) ([@cben](https://github.com/cben))

### Other merged PRs

- demo gift [#40](https://github.com/datalayer/jupyter-server-nbmodel/pull/40) ([@eleonorecharles](https://github.com/eleonorecharles))
- Bump webpack from 5.91.0 to 5.98.0 [#35](https://github.com/datalayer/jupyter-server-nbmodel/pull/35) ([@dependabot](https://github.com/dependabot))
- Bump nanoid from 3.3.7 to 3.3.11 [#34](https://github.com/datalayer/jupyter-server-nbmodel/pull/34) ([@dependabot](https://github.com/dependabot))
- Bump cross-spawn from 6.0.5 to 6.0.6 [#33](https://github.com/datalayer/jupyter-server-nbmodel/pull/33) ([@dependabot](https://github.com/dependabot))

### Contributors to this release

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2025-02-28&to=2025-10-30&type=c))

[@cben](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Acben+updated%3A2025-02-28..2025-10-30&type=Issues) | [@Darshan808](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3ADarshan808+updated%3A2025-02-28..2025-10-30&type=Issues) | [@dependabot](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Adependabot+updated%3A2025-02-28..2025-10-30&type=Issues) | [@dualc](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Adualc+updated%3A2025-02-28..2025-10-30&type=Issues) | [@echarles](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2025-02-28..2025-10-30&type=Issues) | [@eleonorecharles](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aeleonorecharles+updated%3A2025-02-28..2025-10-30&type=Issues) | [@github-actions](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Agithub-actions+updated%3A2025-02-28..2025-10-30&type=Issues) | [@krassowski](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Akrassowski+updated%3A2025-02-28..2025-10-30&type=Issues)

## 0.1.1a3

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.1.1a2...740c31d03daa816dd32171da4fd0e3a0d7801093))

### Enhancements made

- feat:support gateway kernel client [#45](https://github.com/datalayer/jupyter-server-nbmodel/pull/45) ([@dualc](https://github.com/dualc))
- Split javascript and python source files [#37](https://github.com/datalayer/jupyter-server-nbmodel/pull/37) ([@echarles](https://github.com/echarles))

### Bugs fixed

- Fix crash when handling a stream after non-stream output [#48](https://github.com/datalayer/jupyter-server-nbmodel/pull/48) ([@krassowski](https://github.com/krassowski))
- Propagate Error to API [#44](https://github.com/datalayer/jupyter-server-nbmodel/pull/44) ([@Darshan808](https://github.com/Darshan808))
- Remove outdated references to [rtc] in README [#32](https://github.com/datalayer/jupyter-server-nbmodel/pull/32) ([@Darshan808](https://github.com/Darshan808))

### Maintenance and upkeep improvements

- Fix build and CI [#50](https://github.com/datalayer/jupyter-server-nbmodel/pull/50) ([@krassowski](https://github.com/krassowski))
- Bump actions/create-github-app-token from 1 to 2 [#36](https://github.com/datalayer/jupyter-server-nbmodel/pull/36) ([@dependabot](https://github.com/dependabot))

### Documentation improvements

- Diagram fix: Kernel doesn't update Y doc, Server does [#41](https://github.com/datalayer/jupyter-server-nbmodel/pull/41) ([@cben](https://github.com/cben))

### Other merged PRs

- demo gift [#40](https://github.com/datalayer/jupyter-server-nbmodel/pull/40) ([@eleonorecharles](https://github.com/eleonorecharles))
- Bump webpack from 5.91.0 to 5.98.0 [#35](https://github.com/datalayer/jupyter-server-nbmodel/pull/35) ([@dependabot](https://github.com/dependabot))
- Bump nanoid from 3.3.7 to 3.3.11 [#34](https://github.com/datalayer/jupyter-server-nbmodel/pull/34) ([@dependabot](https://github.com/dependabot))
- Bump cross-spawn from 6.0.5 to 6.0.6 [#33](https://github.com/datalayer/jupyter-server-nbmodel/pull/33) ([@dependabot](https://github.com/dependabot))

### Contributors to this release

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2025-02-28&to=2025-10-30&type=c))

[@cben](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Acben+updated%3A2025-02-28..2025-10-30&type=Issues) | [@Darshan808](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3ADarshan808+updated%3A2025-02-28..2025-10-30&type=Issues) | [@dependabot](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Adependabot+updated%3A2025-02-28..2025-10-30&type=Issues) | [@dualc](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Adualc+updated%3A2025-02-28..2025-10-30&type=Issues) | [@echarles](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aecharles+updated%3A2025-02-28..2025-10-30&type=Issues) | [@eleonorecharles](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Aeleonorecharles+updated%3A2025-02-28..2025-10-30&type=Issues) | [@github-actions](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Agithub-actions+updated%3A2025-02-28..2025-10-30&type=Issues) | [@krassowski](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Akrassowski+updated%3A2025-02-28..2025-10-30&type=Issues)

## 0.1.1a2

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/v0.1.1a1...5f76b6cea5278d4ac6648a107c76ef75bc3d9502))

### Enhancements made

- Add execution start and end time metadata for code cells [#29](https://github.com/datalayer/jupyter-server-nbmodel/pull/29) ([@Darshan808](https://github.com/Darshan808))
- Set `execution_state` when executing a cell [#25](https://github.com/datalayer/jupyter-server-nbmodel/pull/25) ([@krassowski](https://github.com/krassowski))

### Contributors to this release

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2024-07-29&to=2025-02-28&type=c))

[@Darshan808](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3ADarshan808+updated%3A2024-07-29..2025-02-28&type=Issues) | [@github-actions](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Agithub-actions+updated%3A2024-07-29..2025-02-28&type=Issues) | [@krassowski](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Akrassowski+updated%3A2024-07-29..2025-02-28&type=Issues)

## 0.1.1a1

([Full Changelog](https://github.com/datalayer/jupyter-server-nbmodel/compare/bf5719ce10580303de08342073b66e3d579e7cdc...2facfb378e11f8f564593f4329af5c71d7fa67f2))

### Enhancements made

- Preparation for first release [#20](https://github.com/datalayer/jupyter-server-nbmodel/pull/20) ([@fcollonval](https://github.com/fcollonval))
- Add jupyter_client to dep to ensure it contains the needed fix [#17](https://github.com/datalayer/jupyter-server-nbmodel/pull/17) ([@fcollonval](https://github.com/fcollonval))
- Internalize frontend cell executor [#14](https://github.com/datalayer/jupyter-server-nbmodel/pull/14) ([@fcollonval](https://github.com/fcollonval))

### Bugs fixed

- Internalize frontend cell executor [#14](https://github.com/datalayer/jupyter-server-nbmodel/pull/14) ([@fcollonval](https://github.com/fcollonval))
- Fix returning pending input for the correct request [#10](https://github.com/datalayer/jupyter-server-nbmodel/pull/10) ([@fcollonval](https://github.com/fcollonval))

### Documentation improvements

- Optionally depend on server ydoc and docprovider [#21](https://github.com/datalayer/jupyter-server-nbmodel/pull/21) ([@krassowski](https://github.com/krassowski))
- Fix mermaidJS graph [#18](https://github.com/datalayer/jupyter-server-nbmodel/pull/18) ([@fcollonval](https://github.com/fcollonval))

### Other merged PRs

- Multiple enhancements [#9](https://github.com/datalayer/jupyter-server-nbmodel/pull/9) ([@fcollonval](https://github.com/fcollonval))
- Bump actions/github-script from 3 to 7 [#4](https://github.com/datalayer/jupyter-server-nbmodel/pull/4) ([@dependabot](https://github.com/dependabot))
- Update pytest requirement from ~=7.0 to ~=8.2 [#1](https://github.com/datalayer/jupyter-server-nbmodel/pull/1) ([@dependabot](https://github.com/dependabot))

### Contributors to this release

([GitHub contributors page for this release](https://github.com/datalayer/jupyter-server-nbmodel/graphs/contributors?from=2024-05-06&to=2024-07-29&type=c))

[@dependabot](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Adependabot+updated%3A2024-05-06..2024-07-29&type=Issues) | [@fcollonval](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Afcollonval+updated%3A2024-05-06..2024-07-29&type=Issues) | [@github-actions](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Agithub-actions+updated%3A2024-05-06..2024-07-29&type=Issues) | [@krassowski](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3Akrassowski+updated%3A2024-05-06..2024-07-29&type=Issues) | [@Wh1isper](https://github.com/search?q=repo%3Adatalayer%2Fjupyter-server-nbmodel+involves%3AWh1isper+updated%3A2024-05-06..2024-07-29&type=Issues)
