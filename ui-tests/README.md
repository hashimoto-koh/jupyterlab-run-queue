# Integration Testing

This folder contains the integration tests of the extension.

They are defined using [Playwright](https://playwright.dev/docs/intro) test runner
and [Galata](https://github.com/jupyterlab/jupyterlab/tree/main/galata) helper.

The Playwright configuration is defined in [playwright.config.js](./playwright.config.js).

The JupyterLab server configuration to use for the integration test is defined
in [jupyter_server_test_config.py](./jupyter_server_test_config.py).

No video, screenshot or trace is kept: they would show the code and the outputs.

`tests/helpers.ts` opens notebooks as separate devices, each a browser context of its own, holds a
cell until a file is there, and cuts the network of one device. What ran is read from a file the
cells write.

> There is a UI mode that you may like; see the
> [Playwright UI mode documentation](https://playwright.dev/docs/test-ui-mode).

## Manual save tests

Run `JUPYTER_UI_TEST_DRAFTS=1 jlpm playwright test drafts.spec.ts` from this
directory to check the manual Loro policy on a separate test server. Other
suites expect the default automatic file saves.

## Run the tests

> All commands are assumed to be executed from the root directory

To run the tests, you need to:

1. Compile the extension:

```sh
jlpm install
jlpm build:prod
```

> Check the extension is installed in JupyterLab.

2. Install test dependencies (needed only once):

```sh
cd ./ui-tests
jlpm install
jlpm playwright install
cd ..
```

3. Execute the [Playwright](https://playwright.dev/docs/intro) tests:

```sh
cd ./ui-tests
jlpm playwright test
```

The server asks for no login. To have each page log in, with a token or a password:

```sh
JUPYTER_UI_TEST_AUTH=password jlpm playwright test panel
```

Some tests run only when a variable says that what they need is there:

| Variable | |
| --- | --- |
| `JUPYTER_UI_TEST_JULIA=julia-1.11` | `julia`: the name of an IJulia kernel |
| `JUPYTER_UI_TEST_COMPANIONS=yes` | `companions`: `ipywidgets`, `tqdm`, `jupyterlab-execute-time`, `jupyterlab-cell-flash`, `jupyterlab-freeze` and `jupyterlab-unfold` are installed. `standard` checks the same of JupyterLab's own executor, in an environment without this extension |
| `JUPYTER_UI_TEST_NOT_SHARED=1` | `page_writes`: notebooks are not shared. Set `JUPYTERLAB_RUN_QUEUE_COLLABORATION_BACKEND=yjs` too, in an environment without `jupyter-collaboration` |

With `JUPYTERLAB_RUN_QUEUE_COLLABORATION_BACKEND=yjs` and `jupyter-collaboration`, every other test
runs on Yjs, but those on the history of a Loro room.

Test results will be shown in the terminal. In case of any test failures, the test report
will be opened in your browser at the end of the tests execution; see
[Playwright documentation](https://playwright.dev/docs/test-reporters#html-reporter)
for configuring that behavior.

## Update the tests snapshots

> All commands are assumed to be executed from the root directory

If you are comparing snapshots to validate your tests, you may need to update
the reference snapshots stored in the repository. To do that, you need to:

1. Compile the extension:

```sh
jlpm install
jlpm build:prod
```

> Check the extension is installed in JupyterLab.

2. Install test dependencies (needed only once):

```sh
cd ./ui-tests
jlpm install
jlpm playwright install
cd ..
```

3. Execute the [Playwright](https://playwright.dev/docs/intro) command:

```sh
cd ./ui-tests
jlpm playwright test -u
```

> Some discrepancy may occurs between the snapshots generated on your computer and
> the one generated on the CI. To ease updating the snapshots on a PR, you can
> type `please update playwright snapshots` to trigger the update by a bot on the CI.
> Once the bot has computed new snapshots, it will commit them to the PR branch.

## Create tests

> All commands are assumed to be executed from the root directory

To create tests, the easiest way is to use the code generator tool of playwright:

1. Compile the extension:

```sh
jlpm install
jlpm build:prod
```

> Check the extension is installed in JupyterLab.

2. Install test dependencies (needed only once):

```sh
cd ./ui-tests
jlpm install
jlpm playwright install
cd ..
```

3. Start the server:

```sh
cd ./ui-tests
jlpm start
```

4. Execute the [Playwright code generator](https://playwright.dev/docs/codegen) in **another terminal**:

```sh
cd ./ui-tests
jlpm playwright codegen localhost:8888
```

## Debug tests

> All commands are assumed to be executed from the root directory

To debug tests, a good way is to use the inspector tool of playwright:

1. Compile the extension:

```sh
jlpm install
jlpm build:prod
```

> Check the extension is installed in JupyterLab.

2. Install test dependencies (needed only once):

```sh
cd ./ui-tests
jlpm install
jlpm playwright install
cd ..
```

3. Execute the Playwright tests in [debug mode](https://playwright.dev/docs/debug):

```sh
cd ./ui-tests
jlpm playwright test --debug
```

## Upgrade Playwright and the browsers

To update the web browser versions, you must update the package `@playwright/test`:

```sh
cd ./ui-tests
jlpm up "@playwright/test"
jlpm playwright install
```
