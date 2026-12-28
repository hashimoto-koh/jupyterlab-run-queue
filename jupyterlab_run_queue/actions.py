# Copyright (c) 2024-2025 Datalayer, Inc.
#
# Distributed under the terms of the Modified BSD License.

from __future__ import annotations

import asyncio
import json
import typing as t
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import partial

import nbformat
from jupyter_core.utils import ensure_async

from jupyterlab_run_queue.event_logger import event_logger
from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.models import (
    InputDescription,
    InputRequest,
    PendingInput,
)

if t.TYPE_CHECKING:
    from nbformat import NotebookNode

    from jupyterlab_run_queue.resolver import CellHandle, DocumentResolver


async def _get_cell(
    resolver: DocumentResolver | None,
    metadata: dict | None,
) -> CellHandle | None:
    """Get the cell from which the execution was triggered.

    Args:
        resolver: Finds cells in the shared documents of the collaboration backend
        metadata: Execution context, including the notebook path and cell ID
    Returns:
        The cell
    """
    if resolver is None:
        msg = "jupyter-collaboration extension is not installed on the server. Outputs won't be written within the document."  # noqa: E501
        get_logger().warning(msg)
        return None
    document_id = metadata.get("document_id")
    document_path = metadata.get("document_path")
    cell_id = metadata.get("cell_id")
    if (document_id is None and document_path is None) or cell_id is None:
        msg = (
            "Neither document_path nor document_id is defined with cell_id. "
            "The outputs won't be written within the document."
        )
        get_logger().debug(msg)
        return None
    return await resolver.get_cell(
        cell_id,
        document_id=document_id,
        path=document_path if isinstance(document_path, str) and document_path else None,
    )


async def _get_cell_in_time(
    resolver: DocumentResolver | None, metadata: dict, timeout: float | None
) -> CellHandle | None:
    """Get the cell, or None when its document cannot be had within `timeout` seconds.

    A document that does not open is no reason not to run the code, nor to
    keep the other documents of the kernel waiting.
    """
    lookup = asyncio.ensure_future(_get_cell(resolver, metadata))
    try:
        done, _ = await asyncio.wait({lookup}, timeout=timeout)
    except asyncio.CancelledError:
        lookup.add_done_callback(_release_late_cell)
        raise
    if not done:
        # Not cancelled: whoever else waits for the document still gets it.
        lookup.add_done_callback(_release_late_cell)
        get_logger().warning("The document of a request did not open within %gs.", timeout)
        return None
    try:
        return lookup.result()
    except Exception as error:
        get_logger().warning("The document of a request cannot be written: %r", error)
        return None


def _release_late_cell(lookup: asyncio.Future) -> None:
    if not lookup.cancelled() and lookup.exception() is None and lookup.result() is not None:
        lookup.result().release()


@dataclass
class _StreamState:
    """The stream this hook is writing into a cell, as the server sees it.

    The kernel sends the raw bytes a terminal would receive, control
    characters included, so the text of the cell is not their concatenation:
    it is what a terminal would be showing. Holding the result here — rather
    than deriving it from the cell — keeps it the authority on what the kernel
    printed, whoever else writes to the shared document.
    """

    #: Name of the stream, ``stdout`` or ``stderr``.
    name: str = ""
    #: What the stream shows, control characters applied.
    text: str = ""
    #: Where the next character lands in ``text``.
    cursor: int = 0

    def reset(self, name: str = "", text: str = "") -> None:
        self.name = name
        self.text = text
        self.cursor = len(text)


def _apply_terminal_controls(text: str, new_text: str, cursor: int) -> tuple[str, int]:
    """Write ``new_text`` at ``cursor``, applying ``\\b``, ``\\r`` and ``\\n``.

    Mirrors ``Private.processText`` of JupyterLab, in
    ``packages/outputarea/src/model.ts``, so that a cell executed on the server
    shows what the same cell executed in the browser would show — a progress
    bar overwriting its line rather than one line per update.

    Args:
        text: What the stream shows so far
        new_text: The text the kernel just emitted
        cursor: Where in ``text`` the new text starts landing

    Returns:
        The text the stream now shows, and the new cursor
    """
    if (
        cursor == len(text)
        and "\b" not in new_text
        and "\r" not in new_text
        and text[-1:] not in ("\b", "\r")
    ):
        # Plain text at the end of the stream, the usual case: appended, with
        # no pass over what the stream already shows.
        text += new_text
        return text, len(text)

    chars = list(text)

    # A control character left at the end of the text is a cursor made
    # durable: whoever stored that text — a notebook saved mid-stream, or the
    # browser applying an HTTP snapshot — could not store the cursor with it.
    # Put it back in front of the new text and let the loop below apply it.
    if chars and chars[-1] in ("\b", "\r"):
        new_text = chars.pop() + new_text
        cursor = min(max(cursor - 1, 0), len(chars))

    for char in new_text:
        match char:
            case "\b":
                if cursor > 0 and chars[cursor - 1] != "\n":
                    del chars[cursor - 1]
                    cursor -= 1
            case "\r":
                while cursor > 0 and chars[cursor - 1] != "\n":
                    cursor -= 1
            case "\n":
                chars.append("\n")
                cursor = len(chars)
            case _:
                if cursor < len(chars):
                    chars[cursor] = char
                else:
                    chars.append(char)
                cursor += 1

    return "".join(chars), cursor


def _stream_text(value: t.Any) -> str:
    """The text of a stream output, however the shared document holds it."""
    if isinstance(value, list):
        return "".join(value)
    return str(value) if value else ""


def _common_prefix_length(left: str, right: str) -> int:
    """How many leading characters the two texts share."""
    if right.startswith(left):
        return len(left)
    shared = 0
    for a, b in zip(left, right, strict=False):
        if a != b:
            break
        shared += 1
    return shared


def _output_from_msg(msg: dict) -> NotebookNode:
    """The nbformat output of a kernel message.

    A stream message, the one a printing cell sends by the thousand, is built
    directly: ``nbformat.v4.output_from_msg`` validates each output against the
    JSON schema, which costs several times what writing it to the shared
    document does.
    """
    if msg["header"]["msg_type"] == "stream":
        content = msg["content"]
        name, text = content.get("name"), content.get("text")
        if isinstance(name, str) and isinstance(text, str):
            return nbformat.NotebookNode(output_type="stream", name=name, text=text)
    return nbformat.v4.output_from_msg(msg)


def _output_hook(
    outputs: list[NotebookNode],
    cell: CellHandle | None,
    stream_state: _StreamState,
    msg: dict,
) -> None:
    """Callback on execution request when an output is emitted.

    Args:
        outputs: A list of previously emitted outputs
        cell: The cell being executed
        stream_state: The stream being written, across the messages of one execution
        msg: The output message
    """
    msg_type = msg["header"]["msg_type"]
    if msg_type in ("display_data", "stream", "execute_result", "error"):
        # FIXME support for version
        output = _output_from_msg(msg)
        outputs.append(output)
        if cell is not None:
            last_output = cell.last_output()
            if msg_type == "stream":
                if last_output is not None and last_output.get("name") != output["name"]:
                    last_output = None

                if last_output is None:
                    stream_state.reset(output["name"])
                elif stream_state.name != output["name"]:
                    # The cell already carries this stream although this hook
                    # has not written it: a resumed execution, or the browser
                    # recovery. Continue that text instead of starting a
                    # second output beside it.
                    stream_state.reset(output["name"], _stream_text(last_output["text"]))

                prior_stream_text = stream_state.text
                stream_state.text, stream_state.cursor = _apply_terminal_controls(
                    prior_stream_text, output["text"], stream_state.cursor
                )
                expected_text = stream_state.text

                if last_output is None:
                    stream_output = dict(output)
                    stream_output["text"] = expected_text
                    cell.append_output(stream_output)
                    return

                # The browser may have written this snapshot or a longer one.
                # If the document still matches the prior stream, a backspace
                # can legitimately shorten it.
                actual_text = _stream_text(last_output["text"])
                if actual_text == expected_text or (
                    actual_text != prior_stream_text and actual_text.startswith(expected_text)
                ):
                    return

                # Only what changed: a stream that grows is appended to, and
                # one that a carriage return rewrote has its tail replaced.
                shared = _common_prefix_length(actual_text, expected_text)
                cell.append_stream_text(
                    expected_text[shared:], shared if shared < len(actual_text) else None
                )
            else:
                # Any other output ends the stream; the next one starts a new
                # output rather than writing into this one.
                stream_state.reset()
                # Pending HTTP reconciliation may have inserted this complete
                # non-stream output before the shared document update reaches
                # the server. Avoid persisting the same execute_result/error
                # twice.
                if last_output != dict(output):
                    cell.append_output(output)
    elif msg_type == "clear_output":
        # FIXME msg.content.wait - if true should clear at the next message
        outputs.clear()
        stream_state.reset()
        if cell is not None:
            cell.clear_outputs()
    elif msg_type == "update_display_data":
        # FIXME
        ...


def _stdin_hook(kernel_id: str, request_id: str, pending_input: PendingInput, msg: dict) -> None:
    """Callback on stdin message.

    It will register the pending input as temporary answer to the execution request.

    Args:
        kernel_id: The Kernel ID
        request_id: The request ID that triggers the input request
        pending_input: The pending input description.
            This object will be mutated with useful information from ``msg``.
        msg: The stdin msg
    """
    get_logger().debug(f"Execution request {kernel_id} received a input request.")
    if pending_input.is_pending():
        get_logger().error(
            f"Execution request {kernel_id} received a input request while waiting for an input."
        )
    header = msg["header"].copy()
    header["date"] = (
        header["date"] if isinstance(header["date"], str) else header["date"].isoformat()
    )
    pending_input.request_id = request_id
    pending_input.content = InputDescription(
        parent_header=header, input_request=InputRequest(**msg["content"])
    )


def _get_error(outputs):
    return "\n".join(
        f"{output['ename']}: {output['evalue']}"
        for output in outputs
        if output.get("output_type") == "error"
    )


class ExecuteReplyTimeoutError(TimeoutError):
    """The kernel went idle, but the ``execute_reply`` never reached the client."""


async def _execute_interactive(
    client: t.Any,
    snippet: str,
    output_hook: t.Callable[[dict], None],
    stdin_hook: t.Callable[[dict], None] | None,
    execute_reply_timeout: float | None,
) -> dict[str, t.Any]:
    """Run ``client.execute_interactive``, bounding the wait for its reply.

    ``execute_interactive`` drains IOPub until the kernel reports ``idle``,
    then waits for the ``execute_reply`` on the shell channel with no limit:
    its own ``timeout`` is a deadline for the whole run, which would stop long
    cells too. The kernel sends the reply before it goes idle, so from idle on
    the reply is due — the clock starts there, and a reply that has not come
    within ``execute_reply_timeout`` seconds is given up on as lost.

    ``stop_on_error`` is off: the queue decides what follows an error, and the
    kernel would otherwise abort a request it received just after one.

    Raises:
        ExecuteReplyTimeoutError: if the reply did not arrive in time.
    """
    if not execute_reply_timeout:
        return await ensure_async(
            client.execute_interactive(
                snippet, output_hook=output_hook, stdin_hook=stdin_hook, stop_on_error=False
            )
        )

    idle = asyncio.Event()

    def hook(msg: dict) -> None:
        output_hook(msg)
        if (
            msg["header"]["msg_type"] == "status"
            and msg["content"].get("execution_state") == "idle"
        ):
            idle.set()

    execution = asyncio.ensure_future(
        ensure_async(
            client.execute_interactive(
                snippet, output_hook=hook, stdin_hook=stdin_hook, stop_on_error=False
            )
        )
    )
    went_idle = asyncio.ensure_future(idle.wait())
    try:
        await asyncio.wait({execution, went_idle}, return_when=asyncio.FIRST_COMPLETED)
        if not execution.done():
            await asyncio.wait({execution}, timeout=execute_reply_timeout)
            if not execution.done():
                msg = (
                    f"No execute_reply received {execute_reply_timeout:g}s after the kernel "
                    "went idle; the reply was lost."
                )
                raise ExecuteReplyTimeoutError(msg)
        return execution.result()
    finally:
        for task in (execution, went_idle):
            task.cancel()


async def _execute_snippet(
    client: t.Any,
    resolver: DocumentResolver | None,
    snippet: str,
    metadata: dict | None,
    stdin_hook: t.Callable[[dict], None] | None,
    progress: dict[str, t.Any] | None = None,
    execute_reply_timeout: float | None = None,
    document_timeout: float | None = None,
    before_send: t.Callable[[], t.Awaitable[None]] | None = None,
) -> dict[str, t.Any]:
    """Snippet executor

    Args:
        client: Kernel client
        resolver: Finds the executing cell in the collaboration backend's documents
        snippet: The code snippet to execute
        metadata: The code snippet metadata; e.g. to define the snippet context
        stdin_hook: The stdin message callback
        progress: Mutable execution progress exposed by the request status endpoint
        execute_reply_timeout: Seconds to wait for the execute reply once the
            kernel is idle; ``None`` or ``0`` waits forever.
        document_timeout: Seconds to wait for the document of the cell
        before_send: Awaited once everything is ready, just before the cell is
            cleared and the code sent. What it raises stops the execution there.
    Returns:
        The execution status and outputs.
    Raises:
        ExecuteReplyTimeoutError: if the execute reply was lost.
    """
    cell = None
    if metadata is not None:
        cell = await _get_cell_in_time(resolver, metadata, document_timeout)
    try:
        if before_send is not None:
            await before_send()
        return await _execute_in_cell(
            client, cell, snippet, metadata, stdin_hook, progress, execute_reply_timeout
        )
    finally:
        if cell is not None:
            cell.release()


async def _execute_in_cell(
    client: t.Any,
    cell: CellHandle | None,
    snippet: str,
    metadata: dict | None,
    stdin_hook: t.Callable[[dict], None] | None,
    progress: dict[str, t.Any] | None,
    execute_reply_timeout: float | None,
) -> dict[str, t.Any]:
    """Execute a snippet, writing what it does into `cell` when there is one."""
    time_info = {}
    if cell is not None:
        execution_start_time = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        # Reset cell
        with cell.transaction():
            cell.clear_outputs()
            cell.set_execution_count(None)
            cell.set_execution_state("running")
            cell.delete_metadata("execution")
            request_id = metadata.get("request_id")
            kernel_id = metadata.get("kernel_id")
            if request_id and kernel_id:
                cell.set_metadata(
                    "jupyterlab_run_queue",
                    {
                        "requestId": request_id,
                        "kernelId": kernel_id,
                        "requestUrl": f"/api/kernels/{kernel_id}/requests/{request_id}",
                    },
                )
            if metadata.get("record_timing", False):
                time_info["shell.execute_reply.started"] = execution_start_time
                # for compatibility with jupyterlab-execute-time also set:
                time_info["iopub.execute_input"] = execution_start_time
                cell.set_metadata("execution", time_info)
        # Emit cell execution start event
        event_logger.emit(
            schema_id="https://events.jupyter.org/jupyterlab_run_queue/cell_execution/v1",
            data={
                "event_type": "execution_start",
                "cell_id": metadata["cell_id"],
                "document_id": metadata.get("document_id") or cell.document_id,
                "timestamp": execution_start_time,
            },
        )
    if progress is None:
        progress = {}
    # Keep the same list throughout execution so every output hook is
    # immediately visible to request polling without copying kernel
    # messages or waiting for the final execute reply.
    outputs = progress.setdefault("outputs", [])
    progress["document_updated"] = cell is not None
    # FIXME we don't check if the session is consistent (aka the kernel is linked to the document)
    #   - should we?
    output_hook = partial(_output_hook, outputs, cell, _StreamState())
    try:
        reply = await _execute_interactive(
            client,
            snippet,
            output_hook,
            stdin_hook if client.allow_stdin else None,
            execute_reply_timeout,
        )
    except BaseException:
        # Lost, or given up on: do not leave the cell shown as running.
        if cell is not None:
            with cell.transaction():
                cell.set_execution_state("idle")
                cell.delete_metadata("jupyterlab_run_queue")
        raise
    reply_content = reply["content"]
    if cell is not None:
        execution_end_time = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        with cell.transaction():
            cell.set_execution_count(reply_content.get("execution_count"))
            cell.set_execution_state("idle")
            cell.delete_metadata("jupyterlab_run_queue")
            if metadata and metadata.get("record_timing", False):
                if reply_content["status"] == "ok":
                    time_info["shell.execute_reply"] = execution_end_time
                else:
                    time_info["execution_failed"] = execution_end_time
                cell.set_metadata("execution", time_info)
        # Emit cell execution end event
        event_logger.emit(
            schema_id="https://events.jupyter.org/jupyterlab_run_queue/cell_execution/v1",
            data={
                "event_type": "execution_end",
                "cell_id": metadata["cell_id"],
                "document_id": metadata.get("document_id") or cell.document_id,
                "success": reply_content["status"] == "ok",
                "kernel_error": _get_error(outputs),
                "timestamp": execution_end_time,
            },
        )
    # One line per execution, always: which document received the outputs and
    # how many the kernel emitted. This is the line to look for when a cell
    # runs and shows nothing — it says on which side the outputs were lost.
    get_logger().info(
        "Executed cell %s of document %r (path %r): status=%s, outputs=%d, "
        "written to shared document=%s",
        (metadata or {}).get("cell_id"),
        (metadata or {}).get("document_id"),
        (metadata or {}).get("document_path"),
        reply_content["status"],
        len(outputs),
        cell is not None,
    )
    return {
        "status": reply_content["status"],
        "execution_count": reply_content.get("execution_count"),
        # FIXME quid for buffers
        "outputs": json.dumps(outputs),
    }
