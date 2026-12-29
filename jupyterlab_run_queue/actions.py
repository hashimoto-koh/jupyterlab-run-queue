# Copyright (c) 2024-2025 Datalayer, Inc.
#
# Distributed under the terms of the Modified BSD License.

from __future__ import annotations

import asyncio
import json
import typing as t
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone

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

    from jupyterlab_run_queue.displays import ExecutionDisplays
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
    #: ``clear_output(wait=True)``: what is shown goes when the next output comes.
    clear_next: bool = False
    #: Called when the outputs of the execution are cleared.
    on_clear: t.Callable[[bool], None] | None = None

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
        if stream_state.clear_next:
            _clear_outputs(outputs, cell, stream_state)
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
        if msg["content"].get("wait", False):
            stream_state.clear_next = True
        else:
            _clear_outputs(outputs, cell, stream_state)


def _clear_outputs(
    outputs: list[NotebookNode], cell: CellHandle | None, stream_state: _StreamState
) -> None:
    outputs.clear()
    stream_state.reset()
    stream_state.clear_next = False
    emptied = cell is not None and cell.output_count() > 0
    if cell is not None:
        cell.clear_outputs()
    if stream_state.on_clear is not None:
        stream_state.on_clear(emptied)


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
    # Some kernels send more: IJulia has a `status`.
    content = msg["content"]
    asked = InputRequest(
        prompt=str(content.get("prompt", "")), password=bool(content.get("password", False))
    )
    pending_input.request_id = request_id
    pending_input.content = InputDescription(parent_header=header, input_request=asked)


def _get_error(outputs):
    """The names of the errors. Their messages may hold anything: they stay in the outputs."""
    return "\n".join(output["ename"] for output in outputs if output.get("output_type") == "error")


#: Key of the metadata of a cell that runs, naming its request.
EXECUTION_METADATA = "jupyterlab_run_queue"

#: The messages that may name what they show.
_DISPLAY_MESSAGES = ("display_data", "update_display_data", "execute_result")


class ExecuteReplyTimeoutError(TimeoutError):
    """The kernel went idle, but the ``execute_reply`` never reached the client."""


async def _execute_interactive(
    client: t.Any,
    snippet: str,
    output_hook: t.Callable[[dict], t.Awaitable[None] | None],
    stdin_hook: t.Callable[[dict], None] | None,
    execute_reply_timeout: float | None,
    on_sent: t.Callable[[], None] = lambda: None,
) -> dict[str, t.Any]:
    """Execute a snippet, and wait for both its reply and the end of its outputs.

    The ``execute_reply`` comes on the shell channel and the ``idle`` status on
    IOPub, in either order and within moments of each other, however long the
    cell ran. When one is there and the other does not follow within
    ``execute_reply_timeout`` seconds, it was lost. Without either, the cell is
    running: that has no limit.

    Every channel has one reader, and the messages of other requests are
    dropped. ``stop_on_error`` is off: the queue decides what follows an error,
    and the kernel would otherwise abort a request it received just after one.

    Returns:
        The reply. Its ``outputs_incomplete`` is true when ``idle`` did not
        come: outputs may be missing.
    Raises:
        ExecuteReplyTimeoutError: the kernel went idle, and the reply did not come.
    """
    loop = asyncio.get_running_loop()
    timeout = execute_reply_timeout or None
    message_id = client.execute(snippet, allow_stdin=stdin_hook is not None, stop_on_error=False)
    # Before anything is read of what it does.
    on_sent()
    last_output = 0.0

    async def messages(get_message: t.Callable[[], t.Any]) -> t.AsyncIterator[dict]:
        while True:
            message = await ensure_async(get_message())
            if message["parent_header"].get("msg_id") == message_id:
                yield message

    async def outputs() -> None:
        nonlocal last_output
        async for message in messages(client.get_iopub_msg):
            last_output = loop.time()
            handled = output_hook(message)
            if handled is not None:
                await handled
            if (
                message["header"]["msg_type"] == "status"
                and message["content"].get("execution_state") == "idle"
            ):
                return

    async def reply() -> dict[str, t.Any]:
        async for message in messages(client.get_shell_msg):
            return message
        raise RuntimeError  # Never: the messages do not end.

    async def inputs() -> None:
        async for message in messages(client.get_stdin_msg):
            stdin_hook(message)

    idle, replied = asyncio.ensure_future(outputs()), asyncio.ensure_future(reply())
    readers = {idle, replied}
    if stdin_hook is not None:
        readers.add(asyncio.ensure_future(inputs()))
    try:
        while not idle.done() and not replied.done():
            done, _ = await asyncio.wait(readers, return_when=asyncio.FIRST_COMPLETED)
            for reader in done:
                reader.result()  # Raises what ended it.
        if not replied.done():
            await asyncio.wait({replied}, timeout=timeout)
            if not replied.done():
                msg = (
                    f"No execute_reply received {timeout:g}s after the kernel "
                    "went idle; the reply was lost."
                )
                raise ExecuteReplyTimeoutError(msg)
        since = loop.time()
        while not idle.done():
            # From the last output: those of a long log may still be on their way.
            left = None if timeout is None else max(since, last_output) + timeout - loop.time()
            if left is not None and left <= 0:
                break
            await asyncio.wait({idle}, timeout=left)
        if idle.done():
            idle.result()
        return {**replied.result(), "outputs_incomplete": not idle.done()}
    finally:
        for reader in readers:
            reader.cancel()
        # The sockets are not used by two readers, nor closed under one.
        await asyncio.gather(*readers, return_exceptions=True)


def _emit(**data: t.Any) -> None:
    """Emit an event of an execution, which goes on whatever its listeners do."""
    try:
        event_logger.emit(
            schema_id="https://events.jupyter.org/jupyterlab_run_queue/cell_execution/v1", data=data
        )
    except Exception as error:
        get_logger().warning("An execution event was not emitted: %s", type(error).__name__)


class _GuardedCell:
    """The cell of an execution, for as long as the execution may write into it.

    A write that fails, or comes after a newer execution of the cell, is the
    last one: the code keeps running, and its outputs are in its result.
    """

    def __init__(self, handle: CellHandle, is_latest: t.Callable[[], bool] | None = None):
        self._handle = handle
        self._is_latest = is_latest
        self._lost = False
        self.cell_id = handle.cell_id
        self.document_id = handle.document_id

    @property
    def written(self) -> bool:
        """Whether the cell has everything that was written."""
        if not self._lost:
            self._lost = bool(self._do("gone", False))
        return not self._lost

    def _do(self, method: str, default: t.Any, *args: t.Any) -> t.Any:
        if self._lost or (self._is_latest is not None and not self._is_latest()):
            self._lost = True
            return default
        return self._attempt(getattr(self._handle, method), default, *args)

    def _attempt(self, do: t.Callable[..., t.Any], default: t.Any, *args: t.Any) -> t.Any:
        try:
            return do(*args)
        except Exception as error:
            self._lost = True
            get_logger().warning(
                "Cell %s cannot be written any more: %s", self.cell_id, type(error).__name__
            )
            return default

    @contextmanager
    def transaction(self) -> t.Iterator[None]:
        stack = ExitStack()
        self._attempt(lambda: stack.enter_context(self._handle.transaction()), None)
        try:
            yield
        finally:
            self._attempt(stack.close, None)

    def clear_outputs(self) -> None:
        self._do("clear_outputs", None)

    def last_output(self) -> dict[str, t.Any] | None:
        return self._do("last_output", None)

    def output_count(self) -> int:
        return self._do("output_count", 0)

    def get_output(self, index: int) -> dict[str, t.Any] | None:
        return self._do("get_output", None, index)

    def replace_output(self, index: int, output: dict[str, t.Any]) -> None:
        self._do("replace_output", None, index, output)

    def append_output(self, output: dict[str, t.Any]) -> None:
        self._do("append_output", None, output)

    def append_stream_text(self, text: str, position: int | None = None) -> None:
        self._do("append_stream_text", None, text, position)

    def set_execution_count(self, count: int | None) -> None:
        self._do("set_execution_count", None, count)

    def set_execution_state(self, state: str) -> None:
        self._do("set_execution_state", None, state)

    def set_metadata(self, key: str, value: t.Any) -> None:
        self._do("set_metadata", None, key, value)

    def delete_metadata(self, key: str) -> None:
        self._do("delete_metadata", None, key)

    def gone(self) -> bool:
        return self._lost

    def release(self) -> None:
        self._handle.release()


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
    on_sent: t.Callable[[], None] = lambda: None,
    is_latest: t.Callable[[], bool] | None = None,
    displays: ExecutionDisplays | None = None,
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
        before_send: Awaited once everything is ready, just before the code is
            sent. What it raises stops the execution there.
        on_sent: Called once the kernel was given the code, just before the
            cell is cleared. Until then the cell keeps what it shows.
        is_latest: Whether no newer execution of the cell has started
        displays: Where the outputs with a display id are, to update them
    Returns:
        The execution status and outputs. The status is None when the kernel
        finished and did not say how; ``reply_lost`` and ``outputs_incomplete``
        tell what was missed.
    """
    cell = None
    if metadata is not None:
        cell = await _get_cell_in_time(resolver, metadata, document_timeout)
    try:
        if before_send is not None:
            await before_send()
        return await _execute_in_cell(
            client,
            None if cell is None else _GuardedCell(cell, is_latest),
            snippet,
            metadata,
            stdin_hook,
            progress,
            execute_reply_timeout,
            on_sent,
            displays,
        )
    finally:
        if cell is not None:
            cell.release()


async def _execute_in_cell(
    client: t.Any,
    cell: _GuardedCell | None,
    snippet: str,
    metadata: dict | None,
    stdin_hook: t.Callable[[dict], None] | None,
    progress: dict[str, t.Any] | None,
    execute_reply_timeout: float | None,
    on_sent: t.Callable[[], None] = lambda: None,
    displays: ExecutionDisplays | None = None,
) -> dict[str, t.Any]:
    """Execute a snippet, writing what it does into `cell` when there is one."""
    time_info = {}
    if progress is None:
        progress = {}
    # Keep the same list throughout execution so every output hook is
    # immediately visible to request polling without copying kernel
    # messages or waiting for the final execute reply.
    outputs = progress.setdefault("outputs", [])
    state = _StreamState()

    def start() -> None:
        """The kernel has the code: what the cell showed is gone."""
        on_sent()
        progress["document_updated"] = cell is not None
        if displays is not None:
            displays.start(outputs, cell)
            state.on_clear = displays.clear
        if cell is None:
            return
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
                    EXECUTION_METADATA,
                    {
                        "requestId": request_id,
                        "kernelId": kernel_id,
                    },
                )
            if metadata.get("record_timing", False):
                time_info["shell.execute_reply.started"] = execution_start_time
                # for compatibility with jupyterlab-execute-time also set:
                time_info["iopub.execute_input"] = execution_start_time
                cell.set_metadata("execution", time_info)
        _emit(
            event_type="execution_start",
            cell_id=metadata["cell_id"],
            document_id=metadata.get("document_id") or cell.document_id,
            timestamp=execution_start_time,
        )

    # What the user typed shows as in JupyterLab, written by who writes the rest.
    progress["echo"] = lambda text: _output_hook(
        outputs,
        cell,
        state,
        {"header": {"msg_type": "stream"}, "content": {"name": "stdin", "text": text}},
    )

    def output_hook(msg: dict) -> t.Awaitable[None] | None:
        msg_type, content = msg["header"]["msg_type"], msg["content"]
        if msg_type == "execute_input":
            progress["execution_count"] = content.get("execution_count")
            return None
        display_id = None
        if displays is not None and msg_type in _DISPLAY_MESSAGES:
            display_id = (content.get("transient") or {}).get("display_id")
        if display_id is None:
            _output_hook(outputs, cell, state, msg)
            return None
        return show(display_id, msg)

    async def show(display_id: str, msg: dict) -> None:
        # As in JupyterLab, showing an id again updates where it is shown already.
        await displays.update(display_id, msg["content"])
        if msg["header"]["msg_type"] != "update_display_data":
            _output_hook(outputs, cell, state, msg)
            displays.add(display_id)

    reply_lost = None
    try:
        reply = await _execute_interactive(
            client,
            snippet,
            output_hook,
            stdin_hook if client.allow_stdin else None,
            execute_reply_timeout,
            start,
        )
    except ExecuteReplyTimeoutError as error:
        # The cell is over. Whether it failed shows in its outputs; that it
        # succeeded does not.
        reply_lost = str(error)
        failed = any(output.get("output_type") == "error" for output in outputs)
        reply = {
            "content": {
                "status": "error" if failed else None,
                "execution_count": progress.get("execution_count"),
            }
        }
    except BaseException:
        # Lost, or given up on: do not leave the cell shown as running.
        if progress.get("document_updated"):
            with cell.transaction():
                cell.set_execution_state("idle")
                cell.delete_metadata(EXECUTION_METADATA)
        raise
    reply_content = reply["content"]
    if cell is not None:
        execution_end_time = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        with cell.transaction():
            cell.set_execution_count(reply_content.get("execution_count"))
            cell.set_execution_state("idle")
            cell.delete_metadata(EXECUTION_METADATA)
            if metadata and metadata.get("record_timing", False):
                if reply_content["status"] == "ok":
                    time_info["shell.execute_reply"] = execution_end_time
                else:
                    time_info["execution_failed"] = execution_end_time
                cell.set_metadata("execution", time_info)
        progress["document_updated"] = cell.written
        _emit(
            event_type="execution_end",
            cell_id=metadata["cell_id"],
            document_id=metadata.get("document_id") or cell.document_id,
            success=reply_content["status"] == "ok",
            kernel_error=_get_error(outputs),
            timestamp=execution_end_time,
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
        progress["document_updated"],
    )
    return {
        "status": reply_content["status"],
        "execution_count": reply_content.get("execution_count"),
        # FIXME quid for buffers
        "outputs": json.dumps(outputs),
        "reply_lost": reply_lost,
        "outputs_incomplete": reply.get("outputs_incomplete", False),
    }
