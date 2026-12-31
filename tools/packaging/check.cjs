// Checks an installed distribution in a real browser. Disposable installations only.
//   SCENARIO=own|viewer|conflict|other|standard|frontend-only|missing-wasm PORT=n [BACKEND=yjs] node check.cjs
// own       this extension executes the cells, under a base_url
// viewer    a user who may only read contents
// conflict  the server extension of jupyter-server-nbmodel is enabled too
// other     the configuration enabled jupyterlab-cell-queue again
// standard  this extension is uninstalled or disabled
// frontend-only  the page sees the plugin before the server is restarted
// missing-wasm   a failed Loro download must not break the notebook editor
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const { SCENARIO, BACKEND = 'loro' } = process.env;
const port = Number(process.env.PORT);
// Ports where a real JupyterLab is likely to run.
assert.ok(port && ![8880, 8881, 8882, 8883, 8888].includes(port));
const base = `http://127.0.0.1:${port}/a/b`;

const code = (id, source, metadata = {}) => ({
  cell_type: 'code',
  id,
  source,
  metadata,
  execution_count: null,
  outputs: []
});
const NOTEBOOK = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {
    kernelspec: {
      name: 'python3',
      display_name: 'Python 3',
      language: 'python'
    }
  },
  cells: [
    code('one', "print('one')", {
      // What an interrupted jupyter-server-nbmodel leaves behind.
      jupyter_server_nbmodel: {
        kernelId: 'gone',
        requestId: 'gone',
        requestUrl: '/api/kernels/gone/requests/gone'
      }
    }),
    code('two', "print('two')")
  ]
};
const AUTHORIZER = `
from jupyter_server.auth import Authorizer
class Viewer(Authorizer):
    def is_authorized(self, handler, user, action, resource):
        return not (resource == "contents" and action == "write")
c.ServerApp.authorizer_class = Viewer
`;

async function until(name, check, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error('timeout: ' + name);
}

async function main() {
  const { chromium } = require('@playwright/test');
  const home = fs.mkdtempSync(join(tmpdir(), 'run-queue-check-'));
  const root = join(home, 'nb');
  const file = join(root, 'probe.ipynb');
  fs.mkdirSync(root);
  const missingWasm = SCENARIO === 'missing-wasm';
  const standardExecution = missingWasm || SCENARIO === 'frontend-only';
  if (standardExecution) NOTEBOOK.cells[0].source = '1 + 1';
  fs.writeFileSync(file, JSON.stringify(NOTEBOOK));
  fs.mkdirSync(join(home, 'config/labconfig'), { recursive: true });
  if (SCENARIO === 'viewer')
    fs.writeFileSync(join(home, 'config/jupyter_server_config.py'), AUTHORIZER);
  if (SCENARIO === 'other')
    fs.writeFileSync(
      join(home, 'config/labconfig/page_config.json'),
      JSON.stringify({ disabledExtensions: { 'jupyterlab-cell-queue': false } })
    );
  const token = randomBytes(24).toString('hex');
  const log = fs.openSync(join(home, 'log'), 'w');
  const server = spawn(
    'jupyter',
    [
      'lab',
      '--no-browser',
      '--expose-app-in-browser',
      '--ServerApp.ip=127.0.0.1',
      '--ServerApp.port=' + port,
      '--ServerApp.port_retries=0',
      ...(SCENARIO === 'frontend-only'
        ? ['--ServerApp.jpserver_extensions=jupyterlab_run_queue=False']
        : []),
      '--ServerApp.base_url=/a/b/'
    ],
    {
      cwd: root,
      stdio: ['ignore', log, log],
      env: {
        PATH: process.env.PATH,
        HOME: home,
        PYTHONNOUSERSITE: '1',
        JUPYTER_TOKEN: token,
        JUPYTERLAB_RUN_QUEUE_COLLABORATION_BACKEND: BACKEND,
        IPYTHONDIR: join(home, 'ipython'),
        JUPYTER_CONFIG_DIR: join(home, 'config'),
        JUPYTER_DATA_DIR: join(home, 'data'),
        JUPYTER_RUNTIME_DIR: join(home, 'runtime')
      }
    }
  );
  const exited = new Promise(r => server.once('close', () => r(true)));
  const headers = { Authorization: 'token ' + token };
  const saved = () => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')).cells;
    } catch {
      return null; // Jupyter writes the file in place: read halfway.
    }
  };
  const report = { scenario: SCENARIO };
  let browser;
  try {
    await until('server', async () => {
      assert.equal(server.exitCode, null);
      return fetch(base + '/api/status', { headers }).then(
        r => r.ok,
        () => false
      );
    });
    browser = await chromium.launch();
    const context = await browser.newContext();
    await context.request.get(base + '/api/status', { headers });
    const page = await context.newPage();
    let blocked = false;
    if (missingWasm) {
      await page.route(
        /\/jupyterlab-run-queue\/static\/[^/]+\.wasm(\?.*)?$/,
        route => {
          blocked = true;
          return route.fulfill({ status: 404, body: 'Missing WebAssembly' });
        }
      );
    }
    const posts = [];
    const queueRequests = [];
    // Rooms of jupyter-collaboration opened for the notebook.
    const yjsRooms = [];
    page.on('request', r => {
      const { pathname } = new URL(r.url());
      if (pathname.includes('/api/run-queue/')) queueRequests.push(pathname);
      if (
        r.method() === 'POST' &&
        /\/run-queue\/v1\/kernels\/[^/]+\/batches$/.test(pathname)
      )
        posts.push(pathname);
      if (/\/api\/collaboration\/session\/.*\.ipynb$/.test(pathname))
        yjsRooms.push(pathname);
    });
    await page.goto(base + '/lab/tree/probe.ipynb', {
      waitUntil: 'domcontentloaded'
    });
    await page.waitForFunction(() => {
      const p = window.jupyterapp?.shell.currentWidget;
      return (
        p?.content?.widgets?.length === 2 &&
        p.sessionContext?.session?.kernel?.status === 'idle'
      );
    });
    Object.assign(
      report,
      await page.evaluate(() => {
        const app = window.jupyterapp;
        const registered = app.listPlugins();
        const config = JSON.parse(
          document.getElementById('jupyter-config-data').textContent
        );
        return {
          // The console has an executor of its own, for another token.
          executors: registered.filter(
            id =>
              /cell-executor$|cell-queue:executor$/.test(id) &&
              !id.startsWith('@jupyterlab/console-extension:')
          ),
          own: registered.filter(id => id.startsWith('jupyterlab-run-queue:')),
          backend: config.runQueueCollaborationBackend ?? null,
          conflicts: config.runQueueConflicts ?? null,
          model:
            app.shell.currentWidget.content.model.sharedModel.constructor.name,
          readOnly: app.shell.currentWidget.content.widgets.map(
            c => c.editor?.getOption('readOnly') ?? c.readOnly
          )
        };
      })
    );
    const dialog = page.locator('.jp-Dialog');
    // The advice of the notification, or null without one.
    const advice = async () => {
      const toast = page
        .locator('.Toastify__toast')
        .filter({ hasText: 'Another extension' });
      if (!(await toast.count())) return null;
      await toast.getByText('How to fix').click();
      const text = await dialog.textContent();
      await dialog.locator('.jp-mod-accept').click();
      return text;
    };
    const run = id =>
      page.evaluate(x => void window.jupyterapp.commands.execute(x), id);
    const source = i =>
      page.evaluate(
        n =>
          window.jupyterapp.shell.currentWidget.content.widgets[
            n
          ].model.sharedModel.getSource(),
        i
      );
    const outputs = () =>
      page.evaluate(() =>
        window.jupyterapp.shell.currentWidget.content.widgets.map(c =>
          c.model.sharedModel
            .getOutputs()
            .map(o => [o.text ?? ''].flat().join(''))
            .join('')
        )
      );

    if (standardExecution) {
      assert.equal(blocked, missingWasm);
      assert.equal(report.backend, missingWasm ? BACKEND : null);
      assert.deepEqual(report.executors, [
        missingWasm
          ? 'jupyterlab-run-queue:standard-cell-executor'
          : 'jupyterlab-run-queue:notebook-cell-executor'
      ]);
      const warning = missingWasm
        ? /Run Queue failed to load/
        : /Run Queue is off/;
      await page.getByText(warning).first().waitFor();
      await page.locator('.jp-Cell .cm-content').first().click();
      await page.keyboard.press('Control+End');
      await page.keyboard.type('#edited');
      await until('standard editor binding', async () =>
        /#edited$/.test(await source(0))
      );
      await run('notebook:run-all-cells');
      await until('standard cell execution', async () => {
        const result = await page.evaluate(() =>
          window.jupyterapp.shell.currentWidget.content.widgets[0].model.sharedModel.getOutputs()
        );
        return (
          result.length === 1 &&
          result[0].data?.['text/plain'] === '2' &&
          (await outputs())[1] === 'two\n'
        );
      });
      assert.deepEqual(queueRequests, []);
      console.log(JSON.stringify(report));
      return;
    }
    if (SCENARIO === 'viewer') {
      assert.deepEqual(report.readOnly, [true, true]);
      const before = fs.readFileSync(file, 'utf8');
      await page.locator('.jp-Cell .cm-content').first().click();
      await page.keyboard.type('x');
      await delay(1500);
      assert.equal(await source(0), "print('one')");
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    } else {
      // Editing and undo, in the notebook's own editor.
      await page.locator('.jp-Cell .cm-content').nth(1).click();
      await page.keyboard.press('Control+End');
      await page.keyboard.type('#edited');
      await until('edit', async () => /#edited$/.test(await source(1)));
      await page.keyboard.press('Control+z');
      await until('undo', async () => !/edited/.test(await source(1)));
      await page.keyboard.type('#kept');
      await run('notebook:run-all-cells');
      if (SCENARIO === 'conflict') {
        await dialog.waitFor();
        report.dialog = await dialog.textContent();
        await dialog.locator('.jp-mod-accept').click();
        await delay(1000);
        assert.deepEqual(posts, []);
        assert.deepEqual(await outputs(), ['', '']);
      } else {
        await until(
          'outputs',
          async () => (await outputs()).join('') === 'one\ntwo\n'
        );
      }
      await run('docmanager:save');
      const wanted = SCENARIO === 'conflict' ? '' : 'one\ntwo\n';
      await until('save', () => {
        const cells = saved();
        return (
          cells &&
          /#kept$/.test([cells[1].source].flat().join('')) &&
          cells
            .flatMap(c => c.outputs)
            .map(o => [o.text].flat().join(''))
            .join('') === wanted
        );
      });
    }
    report.posts = posts;
    report.advice = await advice();
    const response = await fetch(base + '/api/loro/session/probe.ipynb', {
      method: 'PUT',
      headers,
      body: '{}'
    });
    const room = response.ok ? await response.json() : {};
    report.room = response.ok
      ? room.fileId === room.roomId
        ? 'file id'
        : 'path'
      : response.status;

    const mine = ['jupyterlab-run-queue:notebook-cell-executor'];
    if (SCENARIO === 'own' || SCENARIO === 'viewer') {
      assert.deepEqual(report.executors, mine);
      assert.equal(report.advice, null);
      assert.equal(report.backend, BACKEND);
      assert.equal(report.room, BACKEND === 'loro' ? 'file id' : 404);
      assert.ok(posts.every(x => x.startsWith('/a/b/api/run-queue/v1/')));
      assert.equal(yjsRooms.length > 0, BACKEND === 'yjs');
      // One batch for the two cells.
      assert.equal(posts.length, SCENARIO === 'own' ? 1 : 0);
    } else if (SCENARIO === 'conflict') {
      assert.deepEqual(report.executors, mine);
      assert.match(report.dialog, /server extension disable jupyter_server_nb/);
      assert.match(report.advice, /server extension disable jupyter_server_nb/);
    } else if (SCENARIO === 'other') {
      assert.match(
        report.advice,
        /labextension disable jupyterlab-cell-queue:executor/
      );
    } else {
      assert.deepEqual(report.own, []);
      assert.deepEqual(report.executors, [
        '@jupyterlab/notebook-extension:cell-executor'
      ]);
      assert.deepEqual(posts, []);
      assert.equal(report.advice, null);
    }
    console.log(JSON.stringify(report));
  } catch (error) {
    console.error(JSON.stringify(report));
    console.error(fs.readFileSync(join(home, 'log'), 'utf8').slice(-1500));
    throw error;
  } finally {
    await browser?.close().catch(() => {});
    await fetch(base + '/api/shutdown', { method: 'POST', headers }).catch(
      () => {}
    );
    if (!(await Promise.race([exited, delay(8000, false)])))
      server.kill('SIGKILL');
    await exited;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
