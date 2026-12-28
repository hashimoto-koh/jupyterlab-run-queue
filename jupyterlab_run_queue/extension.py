# Copyright (c) 2024-2025 Datalayer, Inc.
#
# Distributed under the terms of the Modified BSD License.

from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path

from jupyter_core.paths import jupyter_data_dir
from jupyter_server.extension.application import ExtensionApp
from jupyter_server.services.kernels.handlers import _kernel_id_regex
from traitlets import Enum, Float, Int, Unicode, default

from jupyterlab_run_queue.documents import Documents
from jupyterlab_run_queue.execution_stack import ExecutionStack
from jupyterlab_run_queue.handlers import (
    ExecuteHandler,
    InputHandler,
    OutputRecoverySettingHandler,
    RequestHandler,
)
from jupyterlab_run_queue.log import get_logger
from jupyterlab_run_queue.queue_handlers import queue_routes
from jupyterlab_run_queue.resolver import BACKEND_LORO, BACKENDS

RTC_EXTENSIONAPP_NAME = "jupyter_server_ydoc"

#: Server extensions that serve the same routes: with one of them enabled, a
#: request could reach either.
CONFLICTING_EXTENSIONS = ("jupyter_server_nbmodel",)

#: Environment variable naming the collaboration backend, `loro` or `yjs`.
BACKEND_ENV = "JUPYTERLAB_RUN_QUEUE_COLLABORATION_BACKEND"

STOP_TIMEOUT = 3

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

    loro_save_delay = Float(
        1.0,
        config=True,
        help="Seconds of quiet after a change before a Loro room is saved to its notebook file.",
    )

    loro_file_poll_interval = Float(
        1.0,
        config=True,
        help=(
            "Seconds between two checks of an open notebook's file for changes made "
            "outside its room, which are merged into the room. 0 only checks when "
            "the room is saved."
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
        60,
        config=True,
        help=(
            "Seconds to wait for a cell's execute reply once the kernel has gone idle. "
            "The kernel sends the reply before going idle, so a reply still missing is "
            "lost: the request fails and the kernel's queue carries on with a new client. "
            "The clock starts at idle, so long-running cells are unaffected. 0 waits forever."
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

    max_result_bytes = Int(
        1_000_000_000,
        config=True,
        help=(
            "Bytes of results kept in memory for each kernel. The oldest ones are forgotten "
            "first; the notebooks keep their outputs."
        ),
    )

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

    def _loro_service(self):
        from jupyterlab_run_queue.loro_service import LoroRoomService

        snapshot_dir = self.loro_snapshot_dir
        if not snapshot_dir:
            root_dir = os.path.abspath(self.serverapp.root_dir)
            name = hashlib.sha256(root_dir.encode("utf-8")).hexdigest()[:16]
            snapshot_dir = str(Path(jupyter_data_dir()) / "jupyterlab_run_queue" / name)
        settings = self.serverapp.web_app.settings
        return LoroRoomService(
            self.serverapp.contents_manager,
            # Looked up at each use: the file id extension may load after this one.
            lambda: settings.get("file_id_manager"),
            snapshot_dir,
            save_delay=self.loro_save_delay,
            file_poll_interval=self.loro_file_poll_interval,
            output_flush_interval=self.loro_output_flush_interval,
            idle_timeout=self.loro_room_idle_timeout,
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
        if self.collaboration_backend == BACKEND_LORO:
            from jupyterlab_run_queue.loro_handlers import (
                LoroSessionHandler,
                room_websocket_handler,
            )

            self.loro_service = self._loro_service()
            resolver = self.loro_service.resolver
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
        web_settings.setdefault("page_config_data", {})["runQueueCollaborationBackend"] = (
            self.collaboration_backend
        )
        self._execution_stack = ExecutionStack(
            manager=self.settings["kernel_manager"],
            resolver=resolver,
            execute_reply_timeout=self.execute_reply_timeout,
            document_timeout=self.document_timeout,
            epoch_lifetime=self.epoch_lifetime,
            max_result_bytes=self.max_result_bytes,
        )
        server_settings = self.serverapp.web_app.settings
        options = {
            "execution_stack": self._execution_stack,
            # Looked up at each use: the file id extension may load after this one.
            "documents": Documents(
                lambda: server_settings.get("file_id_manager"),
                lambda: self.serverapp.session_manager,
            ),
        }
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
                (
                    "/api/run-queue/settings/output-recovery",
                    OutputRecoverySettingHandler,
                    {},
                ),
            ]
        )

    async def stop_extension(self):
        if getattr(self, "_execution_stack", None) is not None:
            get_logger().info("Disposing the execution stack…")
            await asyncio.wait_for(self._execution_stack.dispose(), timeout=STOP_TIMEOUT)
        if getattr(self, "loro_service", None) is not None:
            get_logger().info("Saving the Loro notebook rooms…")
            await self.loro_service.stop()
