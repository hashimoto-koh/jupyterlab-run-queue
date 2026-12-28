# Upstream code and licenses

## jupyter-server-nbmodel

- Source: <https://github.com/datalayer/jupyter-server-nbmodel>
- Forked at `53f0c03a5c87c4e17e39430ac8c51b475b681cd6` (0.3.0). The history is kept: `git diff 53f0c03` lists every change.
- License: BSD-3-Clause, Copyright (c) 2024, Datalayer. The text is in [LICENSE](LICENSE), which the wheel and the sdist carry.
- `docs/` and the entries of `CHANGELOG.md` up to 0.3.0 are upstream's, unchanged. This project does not publish `docs/`.

### Upstream tests whose expectation changed

| Test                                                                                                                                      | Upstream                                                                               | Here, and why                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test_handlers.py::test_cancel_execute_interrupts_the_run`, now `test_cancel_execute_leaves_the_interrupt_to_its_own_route`               | `DELETE` interrupts a running request                                                  | `409`, nothing is interrupted: a client that removes a waiting request may find that it has just started                                                |
| `test_lost_reply.py::test_cancel_abandons_a_request_the_kernel_never_ends`, now `test_a_request_the_kernel_never_got_ends_with_a_restart` | `DELETE` drops the request and the worker of its kernel                                | `409`; restarting the kernel ends the request, and the next one runs                                                                                    |
| `test_handlers.py::test_kernel_worker_reports_error`                                                                                      | Calls the worker function with its own queue                                           | The same failure through the routes: the worker is now part of `ExecutionStack`                                                                         |
| `test_actions.py::test_dedup_task_queue*` (removed)                                                                                       | The older of two waiting requests of a cell is dropped                                 | Both run: running a cell twice is two requests. Covered by `test_run_queue.py`                                                                          |
| `test_fd_leak.py::test_cancel_*`, now `test_drop_*`                                                                                       | `ExecutionStack.cancel()` closes the client                                            | `cancel()` is gone; the same checks on the method that closes a client                                                                                  |
| `test_actions.py`, the clients that stand for a kernel (`_PrintingClient`, `_FakeClient`)                                                 | Replace `execute_interactive()`                                                        | Give the messages of each channel: the extension reads the channels itself, to notice a lost reply or end. What the tests check is the same             |
| `test_loro.py`, on who may open a notebook                                                                                                | Refused without the `write` right on `contents`                                        | Refused without `read`: a viewer can open a notebook                                                                                                    |
| `test_handlers.py::test_pending_execute_returns_stream_outputs`, the metadata of the cell                                                 | Holds `requestUrl`                                                                     | Does not: a page finds the request in the queue, and a URL in the file is of no use to another server                                                   |
| `executor.spec.ts`                                                                                                                        | Mocks the routes under `/api/kernels`; `runCell` answers `true` for a cell that failed | A server that stands for `/api/run-queue/v1`; `runCell` rejects with a `KernelError`, as JupyterLab's own executor does, so that a failure is told once |
| `jupyterlab_run_queue.spec.ts`, the two on the metadata of a request to resume                                                            | A page that is reloaded resumes from the metadata                                      | From the queue. What is left to read is the number and the times: `executionOf`                                                                         |
| `conflicts.spec.ts` (added in this fork)                                                                                                  | Mocks `requestServer`                                                                  | Mocks `fetch`: the function it replaced is gone. What it checks is the same                                                                             |
| `ui-tests/tests/server_execution.spec.ts` (added in this fork), a lost answer                                                             | The cell is not sent again                                                             | It is sent again with the same id, and runs once                                                                                                        |

## jupyterlab-cell-queue

- Source: <https://github.com/quietuseful/jupyterlab-cell-queue>
- Reference for the panel and the queue commands, read at `0f82ca3e98207a4f60913c77384c21283e66f660`.
- License: BSD-3-Clause, Copyright (c) 2026, jupyterlab-cell-queue contributors.
- No file is copied so far. A file taken from it is listed here with its changes, and the copyright notice and the license are added to what the wheel and the sdist carry.
