"""Server configuration for integration tests.

!! Never use this configuration in production because it
opens the server to the world and provide access to JupyterLab
JavaScript objects through the global window variable.
"""

import os

from jupyterlab.galata import configure_jupyter_server

configure_jupyter_server(c)

# Not 8888: a JupyterLab in use may listen there. Fail rather than move on.
c.ServerApp.port = int(os.environ.get("JUPYTER_UI_TEST_PORT", "18888"))
c.ServerApp.port_retries = 0

# Uncomment to set server log level to debug level
# c.ServerApp.log_level = "DEBUG"
