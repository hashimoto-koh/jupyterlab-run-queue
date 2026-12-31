# Copyright (c) 2024-2025 Datalayer, Inc.
#
# Distributed under the terms of the Modified BSD License.

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import typing as t
from pathlib import Path

from jupyter_core.paths import jupyter_data_dir
from jupyter_server.extension.application import ExtensionApp
from jupyter_server.services.kernels.handlers import _kernel_id_regex
from traitlets import Enum, Float, Int, Unicode, default

from jupyterlab_run_queue.documents import Documents
from jupyterlab_run_queue.execution_stack import ExecutionStack
from jupyterlab_run_queue.file_ids import CONTENTS_EVENTS, FileIds
from jupyterlab_run_queue.handlers import (
    ExecuteHandler,
    InputHandler,
    RequestHandler,
)
from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.queue_handlers import queue_routes
from jupyterlab_run_queue.resolver import BACKEND_LORO, BACKENDS
from jupyterlab_run_queue.result_store import ResultStore
from jupyterlab_run_queue.run_queue import MIN_OPERATIONS, Limits

RTC_EXTENSIONAPP_NAME = "jupyter_server_ydoc"

#: Server extensions that serve the same routes: with one of them enabled, a
#: request could reach either.
CONFLICTING_EXTENSIONS = ("jupyter_server_nbmodel",)

#: The JupyterLab plugins of `jupyter-collaboration` that open the notebooks in
#: its rooms; also in `src/loro/plugins.ts`, for a page made otherwise.
YJS_NOTEBOOK_PLUGINS = (
    "@jupyter/docprovider-extension:ynotebook",
    "@jupyter/collaboration-extension:userEditorCursors",
)

#: Environment variable naming the collaboration backend, `loro` or `yjs`.
BACKEND_ENV = "JUPYTERLAB_RUN_QUEUE_COLLABORATION_BACKEND"

# The worker gets up to 3 seconds, then the result writer needs its own budget.
STOP_TIMEOUT = 35
ROOM_STOP_TIMEOUT = 30

#: The events Jupyter Server emits when a kernel is started, interrupted, restarted…
KERNEL_ACTIONS = "https://events.jupyter.org/jupyter_server/kernel_actions/v1"

REQUEST_ID_REGEX = r"(?P<request_id>\w+-\w+-\w+-\w+-\w+)"


class RunQueueApp(ExtensionApp):
    name = "jupyterlab_run_queue"

    collaboration_backend = Enum(
        BACKENDS,
        config=True,
        help=(
            "The CRDT the shared notebooks are held in. `loro` (the default): this "
            "extension hosts the notebook rooms itself, at /api/loro. `yjs`: the rooms "
            "are those of jupyter-collaboration (jupyter_server_ydoc), which must be "
            "installed. On the command line: --RunQueueApp.collaboration_backend=yjs. "
            f"Defaults to the {BACKEND_ENV} environment variable."
        ),
    )

    @default("collaboration_backend")
    def _default_collaboration_backend(self) -> str:
        backend = os.environ.get(BACKEND_ENV, BACKEND_LORO)
        if backend not in BACKENDS:
            msg = f"{BACKEND_ENV} must be one of {BACKENDS}, not {backend!r}"
            raise ValueError(msg)
        return backend

    loro_snapshot_dir = Unicode(
        "",
        config=True,
        help=(
            "Directory of the Loro snapshots of the notebook rooms. By default a "
            "directory of Jupyter's data directory, one per server root: the "
            "snapshots are not in the notebooks' folder."
        ),
    )

    loro_save_mode = Enum(
        ["auto", "manual"],
        default_value="auto",
        config=True,
        help=(
            "Default Loro save policy when JupyterLab uses the server setting. "
            "'auto' writes notebooks automatically. "
            "'manual' saves recovery drafts and writes .ipynb only on explicit Save."
        ),
    )

    loro_save_delay = Float(
        1.0,
        config=True,
        help="Seconds of quiet after a change before a Loro notebook or recovery draft is saved.",
    )

    loro_file_poll_interval = Float(
        1.0,
        config=True,
        help=(
            "Seconds between two checks of an open notebook's file for changes made "
            "outside its room, which are merged into the room. 0 only checks when "
            "the room is saved, and just after."
        ),
    )

    loro_output_flush_interval = Float(
        0.016,
        config=True,
        help=(
            "The least time, in seconds, between two updates carrying the outputs of "
            "a running cell: what the kernel emits meanwhile travels as one update. "
            "0 sends one update per turn of the event loop."
        ),
    )

    loro_room_idle_timeout = Float(
        60.0,
        config=True,
        help="Seconds a Loro room nobody is connected to stays in memory.",
    )

    execute_reply_timeout = Float(
        10,
        config=True,
        help=(
            "Seconds the reply of a cell and the end of its outputs may come apart. A kernel "
            "sends both when the cell ends: one still missing then was lost, and the queue "
            "carries on with a new client. Long-running cells are unaffected. 0 waits forever."
        ),
    )

    document_timeout = Float(
        2,
        config=True,
        help=(
            "Seconds a queued cell waits for its shared document to open. Past them it runs "
            "all the same, and its outputs are kept with its result only."
        ),
    )

    epoch_lifetime = Float(
        600,
        config=True,
        help=(
            "Seconds an operation on the queue can be sent again and be answered as it was "
            "the first time, instead of being done twice."
        ),
    )

    max_queued_requests = Int(
        1000, config=True, help="Cells that may wait for one kernel, the running one included."
    )

    max_queued_bytes = Int(
        16 * 1024 * 1024, config=True, help="Bytes of code that may wait for one kernel."
    )

    max_operations = Int(
        100_000,
        min=MIN_OPERATIONS,
        config=True,
        help=(
            "Operations remembered for each kernel during `epoch_lifetime`. More are refused "
            "until the first ones are not remembered any more. A tenth is kept for taking "
            "cells out, and at least one: 2 is the least."
        ),
    )

    max_operation_bytes = Int(
        32 * 1024 * 1024, config=True, help="Bytes those operations may take, for each kernel."
    )

    results_dir = Unicode(
        "",
        config=True,
        help=(
            "Directory of the results of the executions, readable by its owner only. By "
            "default a directory of Jupyter's data directory, one per server root."
        ),
    )

    result_lifetime = Float(
        7 * 24 * 3600, config=True, help="Seconds the results of the executions are kept."
    )

    max_result_bytes = Int(
        1_000_000_000,
        config=True,
        help=(
            "Bytes of results kept for each kernel. The oldest ones are forgotten first; the "
            "notebooks keep their outputs."
        ),
    )

    max_total_result_bytes = Int(
        5_000_000_000, config=True, help="Bytes of results kept for all the kernels."
    )

    min_free_bytes = Int(
        2_000_000_000,
        config=True,
        help=(
            "Bytes to leave free on the disk of the results. A result that would leave less is "
            "kept in memory only, and says so."
        ),
    )

    loro_history_limit = Int(
        32 * 1024 * 1024,
        config=True,
        help=(
            "Bytes of a Loro room above which its history is cut, when most of it is history: "
            "outputs that were replaced stay in it. 0 never cuts it."
        ),
    )

    loro_history_lag = Float(
        60.0,
        config=True,
        help=(
            "Seconds of history a notebook keeps for the pages connected to it when its "
            "history is cut: a page further behind catches up from the files."
        ),
    )

    loro_history_max_bytes = Int(
        512 * 1024 * 1024,
        config=True,
        help=(
            "Bytes of history kept for each Loro room once it was cut, for the pages that were "
            "disconnected meanwhile. It is kept for `result_lifetime` at most."
        ),
    )

    def _data_dir(self) -> Path:
        """Where this extension keeps files, for this server root."""
        root_dir = os.path.abspath(self.serverapp.root_dir)
        name = hashlib.sha256(root_dir.encode("utf-8")).hexdigest()[:16]
        return Path(jupyter_data_dir()) / "jupyterlab_run_queue" / name

    def _yjs_resolver(self):
        from jupyterlab_run_queue.resolver import YjsDocumentResolver

        rtc_extensions = self.serverapp.extension_manager.extension_apps.get(
            RTC_EXTENSIONAPP_NAME, set()
        )
        n_extensions = len(rtc_extensions)
        if not n_extensions:
            return None
        if n_extensions > 1:
            get_logger().warning("%i collaboration extensions found.", n_extensions)
        return YjsDocumentResolver(next(iter(rtc_extensions)))

    def _loro_save_mode(self) -> str:
        """Resolve the Settings Editor choice once, before opening any rooms."""
        apps = self.serverapp.extension_manager.extension_apps.get("jupyterlab")
        if not apps:
            return self.loro_save_mode

        from jupyterlab_server.settings_utils import get_settings

        lab = next(iter(apps))
        try:
            plugin, warnings = get_settings(
                app_settings_dir=lab.app_settings_dir,
                schemas_dir=lab.schemas_dir,
                settings_dir=lab.user_settings_dir,
                schema_name="jupyterlab-run-queue:settings",
                labextensions_path=lab.extra_labextensions_path + lab.labextensions_path,
            )
            default_mode = plugin["schema"]["properties"]["saveMode"]["default"]
            mode = plugin["settings"].get("saveMode", default_mode)
            if not any(warnings):
                if mode == "server":
                    return self.loro_save_mode
                if mode in ("manual", "auto"):
                    return mode
            reason = "invalid setting"
        except Exception as error:
            # Parse errors may contain private settings. Never log their text.
            reason = type(error).__name__

        # A broken preference must not silently start overwriting original files.
        get_logger().warning("Cannot read Run Queue save settings (%s). Using manual save.", reason)
        return "manual"

    def _loro_service(self, file_ids: FileIds):
        from jupyterlab_run_queue.loro_service import LoroRoomService

        snapshot_dir = self.loro_snapshot_dir or str(self._data_dir())
        return LoroRoomService(
            self.serverapp.contents_manager,
            file_ids,
            snapshot_dir,
            save_delay=self.loro_save_delay,
            save_mode=self._loro_save_mode(),
            file_poll_interval=self.loro_file_poll_interval,
            output_flush_interval=self.loro_output_flush_interval,
            idle_timeout=self.loro_room_idle_timeout,
            history_limit=self.loro_history_limit,
            history_max_bytes=self.loro_history_max_bytes,
            history_lag=self.loro_history_lag,
            history_max_age=self.result_lifetime,
        )

    def _conflicting_extensions(self) -> list[str]:
        extensions = self.serverapp.extension_manager.extensions
        return [
            name
            for name in CONFLICTING_EXTENSIONS
            if name in extensions and extensions[name].enabled
        ]

    def initialize_handlers(self):
        self.loro_service = None
        conflicts = self._conflicting_extensions()
        if conflicts:
            for name in conflicts:
                get_logger().error(
                    "%s is enabled and serves the same routes: jupyterlab_run_queue stays "
                    "inactive. Run `jupyter server extension disable %s`, then restart the "
                    "server.",
                    name,
                    name,
                )
            # The JupyterLab extension refuses to run cells, and says why.
            self.serverapp.web_app.settings.setdefault("page_config_data", {})[
                "runQueueConflicts"
            ] = json.dumps(conflicts)
            return

        def file_ids():
            # Looked up at each use: the file id extension may load after this one.
            return self.serverapp.web_app.settings.get("file_id_manager")

        if self.collaboration_backend == BACKEND_LORO:
            from jupyterlab_run_queue.loro_handlers import (
                LoroSessionHandler,
                room_websocket_handler,
            )

            file_ids = FileIds(file_ids, self._data_dir() / "file_ids.db")
            self._follow_files = file_ids.follow
            self.serverapp.event_logger.add_modifier(
                schema_id=CONTENTS_EVENTS, modifier=self._follow_files
            )
            self.loro_service = self._loro_service(file_ids)
            resolver = self.loro_service.resolver
            self._disable_yjs_notebooks()
            self.handlers.extend(
                [
                    (
                        r"/api/loro/ws/([^/]+)/([^/]+)",
                        room_websocket_handler(self.loro_service),
                    ),
                    (
                        r"/api/loro/session/(.*)",
                        LoroSessionHandler,
                        {"service": self.loro_service},
                    ),
                ]
            )
        else:
            resolver = self._yjs_resolver()
        get_logger().info("Collaboration backend: %s", self.collaboration_backend)
        # For the other extensions of this server.
        web_settings = self.serverapp.web_app.settings
        web_settings["run_queue_collaboration_backend"] = self.collaboration_backend
        web_settings["run_queue_loro_service"] = self.loro_service
        # For the JupyterLab extension: which shared model a notebook opens with.
        page_config = web_settings.setdefault("page_config_data", {})
        page_config["runQueueCollaborationBackend"] = self.collaboration_backend
        if self.loro_service is not None:
            page_config["runQueueLoroSaveMode"] = self.loro_service.save_mode
            page_config["runQueueLoroDefaultSaveMode"] = self.loro_save_mode
        documents = Documents(
            file_ids,
            lambda: self.serverapp.session_manager,
        )
        self._execution_stack = ExecutionStack(
            manager=self.settings["kernel_manager"],
            resolver=resolver,
            execute_reply_timeout=self.execute_reply_timeout,
            document_timeout=self.document_timeout,
            epoch_lifetime=self.epoch_lifetime,
            limits=Limits(
                requests=self.max_queued_requests,
                code_bytes=self.max_queued_bytes,
                operations=self.max_operations,
                operation_bytes=self.max_operation_bytes,
            ),
            store=ResultStore(
                Path(self.results_dir) if self.results_dir else self._data_dir() / "results",
                max_age=self.result_lifetime,
                max_kernel_bytes=self.max_result_bytes,
                max_total_bytes=self.max_total_result_bytes,
                min_free_bytes=self.min_free_bytes,
            ),
            moved=documents.moved,
        )
        if self.loro_service is not None:
            self.loro_service.is_active = self._execution_stack.is_active
            self.loro_service.document_busy = self._execution_stack.document_busy
        self.serverapp.event_logger.add_listener(
            schema_id=KERNEL_ACTIONS, listener=self._on_kernel_action
        )
        options = {"execution_stack": self._execution_stack, "documents": documents}
        self.handlers.extend(queue_routes(options, _kernel_id_regex))
        self.handlers.extend(
            [
                (
                    f"/api/kernels/{_kernel_id_regex}/execute",
                    ExecuteHandler,
                    options,
                ),
                (
                    f"/api/kernels/{_kernel_id_regex}/input",
                    InputHandler,
                    options,
                ),
                (
                    f"/api/kernels/{_kernel_id_regex}/requests/{REQUEST_ID_REGEX}",
                    RequestHandler,
                    options,
                ),
            ]
        )

    def _disable_yjs_notebooks(self) -> None:
        """Keep `jupyter-collaboration` from opening the notebooks in rooms of its own.

        The page would edit one document, and the cells write into another.
        """
        settings = self.serverapp.web_app.settings
        previous = settings.get("page_config_hook")

        def hook(handler: t.Any, page_config: dict[str, t.Any]) -> dict[str, t.Any]:
            if previous is not None:
                page_config = previous(handler, page_config)
            disabled = list(page_config.get("disabledExtensions", ()))
            disabled += [name for name in YJS_NOTEBOOK_PLUGINS if name not in disabled]
            page_config["disabledExtensions"] = disabled
            return page_config

        settings["page_config_hook"] = hook

    async def _on_kernel_action(self, logger, schema_id: str, data: dict) -> None:
        """Jupyter Server interrupted a kernel, for whoever asked it to."""
        if data.get("action") == "interrupt" and data.get("status") != "error":
            self._execution_stack.interrupted(data.get("kernel_id", ""))

    async def stop_extension(self):
        if getattr(self, "_execution_stack", None) is not None:
            get_logger().info("Disposing the execution stack…")
            self.serverapp.event_logger.remove_listener(
                schema_id=KERNEL_ACTIONS, listener=self._on_kernel_action
            )
            try:
                await asyncio.wait_for(self._execution_stack.dispose(), timeout=STOP_TIMEOUT)
            except asyncio.TimeoutError:
                get_logger().warning("Timed out stopping the queue. Some results may be unsaved.")
            except Exception as error:
                get_logger().error("Cannot finish stopping the queue: %s", type(error).__name__)
        if getattr(self, "loro_service", None) is not None:
            get_logger().info("Saving the Loro notebook rooms…")
            try:
                await asyncio.wait_for(self.loro_service.stop(), timeout=ROOM_STOP_TIMEOUT)
            except asyncio.TimeoutError:
                get_logger().warning("Timed out saving the notebook rooms.")
            except Exception as error:
                get_logger().error("Cannot save the notebook rooms: %s", type(error).__name__)
            finally:
                self.serverapp.event_logger.remove_modifier(
                    schema_id=CONTENTS_EVENTS, modifier=self._follow_files
                )
