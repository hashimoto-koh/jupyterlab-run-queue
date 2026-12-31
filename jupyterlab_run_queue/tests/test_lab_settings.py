# Copyright (c) 2026 JupyterLab Run Queue contributors.
# Distributed under the terms of the Modified BSD License.

"""The server resolves the same saved preference as the JupyterLab Settings Editor."""

from pathlib import Path
from types import SimpleNamespace

import pytest

from jupyterlab_run_queue.extension import RunQueueApp


@pytest.fixture
def queue(monkeypatch):
    app = RunQueueApp()
    manager = SimpleNamespace(extension_apps={})
    monkeypatch.setattr(app.serverapp, "extension_manager", manager, raising=False)
    return app


@pytest.fixture
def preference(queue, tmp_path):
    pytest.importorskip("jupyterlab_server")
    schemas = tmp_path / "schemas" / "jupyterlab-run-queue"
    schemas.mkdir(parents=True)
    schema = Path(__file__).parents[2] / "schema" / "settings.json"
    (schemas / "settings.json").write_bytes(schema.read_bytes())
    lab = SimpleNamespace(
        app_settings_dir=str(tmp_path),
        schemas_dir=str(schemas.parent),
        user_settings_dir=str(tmp_path / "user"),
        extra_labextensions_path=[],
        labextensions_path=[],
    )
    queue.serverapp.extension_manager.extension_apps["jupyterlab"] = [lab]
    folder = Path(lab.user_settings_dir) / "jupyterlab-run-queue"
    folder.mkdir(parents=True)
    return folder / "settings.jupyterlab-settings"


def test_without_lab(queue):
    queue.loro_save_mode = "manual"
    assert queue._loro_save_mode() == "manual"


@pytest.mark.parametrize("fallback", ["auto", "manual"])
def test_server_setting(queue, preference, fallback):
    queue.loro_save_mode = fallback
    assert queue._loro_save_mode() == fallback
    preference.write_text('{"saveMode": "server"}')
    assert queue._loro_save_mode() == fallback
    preference.write_text("{}")
    assert queue._loro_save_mode() == fallback


@pytest.mark.parametrize(("fallback", "choice"), [("auto", "manual"), ("manual", "auto")])
def test_editor_overrides_server(queue, preference, fallback, choice):
    queue.loro_save_mode = fallback
    preference.write_text(f'{{// Settings Editor\n "saveMode": "{choice}",}}')
    assert queue._loro_save_mode() == choice
    assert queue.loro_save_mode == fallback


def test_settings_schema_override(queue, preference, tmp_path):
    (tmp_path / "overrides.json").write_text(
        '{"jupyterlab-run-queue:settings": {"saveMode": "manual"}}'
    )
    assert queue._loro_save_mode() == "manual"


@pytest.mark.parametrize("raw", ['{"saveMode": "typo"}', '{"saveMode":'])
def test_unreadable_preference_preserves_original(queue, preference, raw):
    preference.write_text(raw)
    assert queue._loro_save_mode() == "manual"
