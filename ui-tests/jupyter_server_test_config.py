"""Server configuration for integration tests.

!! Never use this configuration in production because it
opens the server to the world and provide access to JupyterLab
JavaScript objects through the global window variable.
"""

import os
from importlib.util import find_spec
from tempfile import mkdtemp

from jupyterlab.galata import configure_jupyter_server

configure_jupyter_server(c)
# Exercise the Settings Editor without reading or changing the developer's preferences.
c.LabApp.user_settings_dir = mkdtemp(prefix="run-queue-test-settings-")

# Not 8888: a JupyterLab in use may listen there. Fail rather than move on.
c.ServerApp.port = int(os.environ.get("JUPYTER_UI_TEST_PORT", "18888"))
c.ServerApp.port_retries = 0

# `token` or `password`: the pages log in, and XSRF is checked. The tests
# themselves reach the server with the token either way.
AUTH = os.environ.get("JUPYTER_UI_TEST_AUTH")
if AUTH:
    c.ServerApp.disable_check_xsrf = False
    c.IdentityProvider.token = "ui-test-token"  # noqa: S105
if AUTH == "password":
    from jupyter_server.auth import passwd

    c.PasswordIdentityProvider.hashed_password = passwd("ui-test-password")

# So that a few images are enough to have the history of a notebook cut.
c.RunQueueApp.loro_history_limit = 2 * 1024 * 1024
c.RunQueueApp.loro_history_lag = 1.0
if os.environ.get("JUPYTER_UI_TEST_DRAFTS"):
    c.RunQueueApp.loro_save_mode = "manual"


def _tell_the_cuts():
    """Write in a file, for the tests to read, that a history was cut."""
    from pathlib import Path

    from jupyterlab_run_queue.loro_history import RoomHistory

    cut = RoomHistory.cut

    async def cut_and_tell(self, room):
        done = await cut(self, room)
        if done:
            with open(Path(c.ServerApp.root_dir) / "history-cuts", "a") as file:
                file.write(f"{room.id}\n")
        return done

    RoomHistory.cut = cut_and_tell


# Without it, `companions.spec.ts` looks at what JupyterLab does by itself.
if find_spec("jupyterlab_run_queue"):
    _tell_the_cuts()

# Uncomment to set server log level to debug level
# c.ServerApp.log_level = "DEBUG"
