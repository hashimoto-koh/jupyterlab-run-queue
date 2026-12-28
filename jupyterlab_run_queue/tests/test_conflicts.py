# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""Beside an extension that serves the same routes, this one stays inactive."""

import json
import logging

import pytest
from jupyter_server.extension.manager import ExtensionPackage
from tornado.httpclient import HTTPClientError

from jupyterlab_run_queue import extension


@pytest.fixture
def jp_server_config(jp_server_config, request, monkeypatch):
    """Stand in for the other extension with one every test server enables."""
    if getattr(request, "param", False):
        monkeypatch.setattr(extension, "CONFLICTING_EXTENSIONS", ("jupyter_server_fileid",))
    return jp_server_config


@pytest.mark.parametrize("jp_server_config", [True], indirect=True)
async def test_stays_inactive_beside_a_conflicting_extension(jp_serverapp, jp_fetch):
    settings = jp_serverapp.web_app.settings

    assert json.loads(settings["page_config_data"]["runQueueConflicts"]) == [
        "jupyter_server_fileid"
    ]
    assert "runQueueCollaborationBackend" not in settings["page_config_data"]
    assert "run_queue_loro_service" not in settings
    with pytest.raises(HTTPClientError) as error:
        await jp_fetch("api", "loro", "session", "test.ipynb", method="PUT", body="{}")
    assert error.value.code == 404


async def test_says_nothing_without_a_conflict(jp_serverapp):
    settings = jp_serverapp.web_app.settings

    assert "runQueueConflicts" not in settings["page_config_data"]
    assert settings["page_config_data"]["runQueueCollaborationBackend"] == "loro"


def test_a_disabled_extension_does_not_conflict():
    class Manager:
        extensions = {  # noqa: RUF012
            "jupyter_server_nbmodel": ExtensionPackage(name="jupyter_server_nbmodel", enabled=False)
        }

    class Server:
        extension_manager = Manager()

    app = extension.RunQueueApp()
    app.serverapp = Server()
    assert app._conflicting_extensions() == []


async def test_warns_once_without_file_ids(jp_serverapp, monkeypatch, caplog):
    service = jp_serverapp.web_app.settings["run_queue_loro_service"]
    monkeypatch.setattr(service, "_file_id_manager", lambda: None)

    with caplog.at_level(logging.WARNING):
        service.room_id_for("a.ipynb")
        service.room_id_for("b.ipynb")

    messages = [r.getMessage() for r in caplog.records if "jupyter_server_fileid" in r.getMessage()]
    assert len(messages) == 1
    assert "jupyter server extension enable jupyter_server_fileid" in messages[0]
