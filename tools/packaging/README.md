# Packaging check

`check.cjs` opens an installed distribution in Chromium, under a `base_url`, and checks which
extension executes the cells, editing, undo, saving, a read-only user, and what is said when
another extension executes cells too. It starts its own server in a temporary home. Use virtual
environments made for it, with Playwright reachable through `NODE_PATH`:

| `SCENARIO` | Environment |
| --- | --- |
| `own`, `viewer` | the wheel (or the sdist); `own` also beside a disabled `jupyter_server_nbmodel`, and with `BACKEND=yjs` and the `yjs` extra |
| `conflict` | the wheel and `jupyter-server-nbmodel`, both server extensions enabled |
| `other` | the wheel and `jupyterlab-cell-queue` |
| `standard` | the wheel uninstalled, or its labextension disabled |

```bash
NODE_PATH=ui-tests/node_modules SCENARIO=own PORT=18301 node tools/packaging/check.cjs
```
