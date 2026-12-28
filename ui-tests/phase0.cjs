// Standalone characterization of the original API. Use a disposable installation.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const filename = 'probe.ipynb';
function notebook() {
  const sources = [
    `from pathlib import Path
import time
def record(label):
    with Path("order").open("a") as stream:
        stream.write(label)
record("A")
deadline = time.monotonic() + 120
while not Path("release").exists():
    if time.monotonic() >= deadline:
        raise TimeoutError()
    time.sleep(0.05)
41`,
    'record("B")\n42',
    'record("C")\n43'
  ];
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        name: 'python3',
        display_name: 'Python 3',
        language: 'python'
      }
    },
    cells: sources.map((source, index) => ({
      cell_type: 'code',
      id: 'ABC'[index],
      source,
      metadata: {},
      execution_count: index === 1 ? 17 : null,
      outputs:
        index === 1
          ? [
              {
                output_type: 'execute_result',
                execution_count: 17,
                data: { 'text/plain': '77' },
                metadata: {}
              }
            ]
          : []
    }))
  };
}

function observed(cells) {
  return cells.map((cell, i) => {
    const text = cell.outputs[0]?.data?.['text/plain'];
    return (
      [text].flat().join('') === ['41', '77', '43'][i] &&
      (i === 1
        ? cell.execution_count === 17
        : Number.isInteger(cell.execution_count))
    );
  });
}

let stage = 'setup';
async function until(name, check, timeout = 30000, optional = false) {
  stage = name;
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(100);
  } while (Date.now() < end);
  if (!optional) throw new Error(name);
}

// Keep the controller token separate from credentials used by the browser.
const passwordConfig = `import os
from jupyter_server.auth import passwd
if "PROBE_PASSWORD" in os.environ:
    c.PasswordIdentityProvider.hashed_password = passwd(os.environ.pop("PROBE_PASSWORD"))
`;

async function authenticate(context, base, headers, password) {
  assert.equal((await context.cookies()).length, 0);
  if (password) {
    const form = await context.request.get(base + '/login', {
      maxRedirects: 0
    });
    assert.equal(form.status(), 200);
    const xsrf = (await context.cookies()).find(
      cookie => cookie.name === '_xsrf'
    );
    assert.ok(xsrf);
    const login = await context.request.post(base + '/login', {
      form: { password, _xsrf: xsrf.value },
      maxRedirects: 0
    });
    assert.equal(login.status(), 302);
  } else {
    const login = await context.request.get(base + '/api/status', {
      headers,
      maxRedirects: 0
    });
    assert.equal(login.status(), 200);
  }
  const session = await context.request.get(base + '/api/status', {
    maxRedirects: 0
  });
  assert.equal(session.status(), 200);
}

async function run() {
  const { chromium } = require('@playwright/test');
  const backend = process.env.BACKEND || 'loro';
  assert.ok(['loro', 'yjs'].includes(backend));
  const recovery = process.env.RECOVERY === '1';
  const auth = process.env.AUTH || 'token';
  assert.ok(['token', 'password'].includes(auth));
  const password = auth === 'password' ? randomBytes(32).toString('hex') : null;
  const home = fs.mkdtempSync(join(tmpdir(), 'nbmodel-'));
  if (password) {
    fs.mkdirSync(join(home, 'config'), { mode: 0o700 });
    fs.writeFileSync(
      join(home, 'config', 'jupyter_server_config.py'),
      passwordConfig,
      { mode: 0o600 }
    );
  }
  const root = join(home, 'notebooks');
  fs.mkdirSync(root);
  fs.writeFileSync(join(root, filename), JSON.stringify(notebook()));
  const token = randomBytes(32).toString('hex');
  const headers = { Authorization: 'token ' + token };
  const server = spawn(
    'jupyter',
    [
      'lab',
      '--no-browser',
      '--expose-app-in-browser',
      '--ServerApp.ip=127.0.0.1',
      // Parallel runs need distinct ports: two servers can otherwise pick the same one.
      ...(process.env.PORT
        ? ['--ServerApp.port=' + process.env.PORT, '--ServerApp.port_retries=0']
        : []),
      '--Extension.collaboration_backend=' + backend
    ],
    {
      cwd: root,
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        PYTHONNOUSERSITE: '1',
        IPYTHONDIR: join(home, 'ipython'),
        JUPYTER_TOKEN: token,
        ...(password ? { PROBE_PASSWORD: password } : {}),
        JUPYTER_CONFIG_DIR: join(home, 'config'),
        JUPYTER_DATA_DIR: join(home, 'data'),
        JUPYTER_RUNTIME_DIR: join(home, 'runtime')
      }
    }
  );
  let browser,
    base,
    failed = false;
  server.on('error', () => {
    failed = true;
  });
  const exited = new Promise(resolve =>
    server.once('close', () => resolve(true))
  );
  async function api(path, method = 'GET', body) {
    const res = await fetch(base + '/api/' + path, {
      method,
      headers: body
        ? { ...headers, 'Content-Type': 'application/json' }
        : headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    });
    assert.ok(res.ok);
    return res.status === 204 ? null : res.json();
  }
  const order = () =>
    fs.existsSync(join(root, 'order'))
      ? fs.readFileSync(join(root, 'order'), 'utf8')
      : '';
  async function open() {
    const context = await browser.newContext();
    await authenticate(context, base, headers, password);
    const page = await context.newPage();
    const sockets = new Set();
    page.on('websocket', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await page.goto(base + '/lab/tree/' + filename, {
      waitUntil: 'domcontentloaded'
    });
    await page.waitForFunction(() => {
      const panel = window.jupyterapp?.shell.currentWidget;
      return (
        panel?.content?.widgets?.length === 3 &&
        panel.sessionContext?.session?.kernel?.status === 'idle'
      );
    });
    const actualBackend = await page.evaluate(() => {
      const config = JSON.parse(
        document.getElementById('jupyter-config-data').textContent
      );
      return config.nbmodelCollaborationBackend;
    });
    assert.equal(actualBackend, backend);
    const kernel = await page.evaluate(
      () =>
        window.jupyterapp.shell.currentWidget.sessionContext.session.kernel.id
    );
    return { context, page, sockets, kernel };
  }
  try {
    const info = join(home, 'runtime', 'jpserver-' + server.pid + '.json');
    const port = await until('server startup', () => {
      assert.ok(!failed && server.exitCode === null);
      if (!fs.existsSync(info)) return false;
      try {
        return JSON.parse(fs.readFileSync(info, 'utf8')).port;
      } catch {
        return false;
      }
    });
    base = 'http://127.0.0.1:' + port;
    stage = 'recovery setting';
    const setting = await api(
      'nbmodel/settings/output-recovery',
      'PUT',
      JSON.stringify({ outputRecovery: recovery })
    );
    assert.equal(setting.outputRecovery, recovery);
    const saved = await api('nbmodel/settings/output-recovery');
    assert.equal(saved.outputRecovery, recovery);
    browser = await chromium.launch();
    stage = 'first profile';
    const first = await open();
    const kernel = 'kernels/' + first.kernel;
    const pending = async () => (await api(kernel + '/execute')).requests;
    await first.page.evaluate(() => {
      void window.jupyterapp.commands.execute('notebook:run-all-cells');
    });
    const requests = await until('A running and B/C queued', async () => {
      const rows = await pending();
      return (
        order() === 'A' &&
        rows.map(x => x.cell_id + ':' + x.request_status).join() ===
          'A:running,B:queued,C:queued' &&
        rows
      );
    });
    assert.ok(first.sockets.size > 0);
    assert.equal(
      await api(kernel + '/requests/' + requests[1].request_id, 'DELETE'),
      null
    );
    await until(
      'B removed',
      async () =>
        (await pending()).map(x => x.request_id).join() ===
        [requests[0], requests[2]].map(x => x.request_id).join()
    );
    await first.page.goto('about:blank');
    await first.context.close();
    await until(
      'all clients disconnected',
      async () =>
        !browser.contexts().length &&
        !first.sockets.size &&
        (await api(kernel)).connections === 0
    );
    assert.equal(order(), 'A');
    assert.deepEqual(
      (await pending()).map(x => x.request_id),
      [requests[0].request_id, requests[2].request_id]
    );
    fs.writeFileSync(join(root, 'release'), '');
    await until(
      'queue drained',
      async () => order() === 'AC' && !(await pending()).length
    );
    let disk;
    await until(
      'save observation',
      () => {
        try {
          disk = observed(
            JSON.parse(fs.readFileSync(join(root, filename), 'utf8')).cells
          );
        } catch {
          return false;
        }
        return disk[0] && disk[2];
      },
      10000,
      true
    );
    assert.equal(disk?.length, 3);
    stage = 'second profile';
    const second = await open();
    assert.equal(second.kernel, first.kernel);
    let restored;
    await until(
      'reopen observation',
      async () => {
        restored = observed(
          await second.page.evaluate(
            () =>
              window.jupyterapp.shell.currentWidget.content.model.toJSON().cells
          )
        );
        return restored.every(Boolean);
      },
      10000,
      true
    );
    assert.equal(restored?.length, 3);
    assert.equal(order(), 'AC');
    console.log(
      JSON.stringify({
        backend,
        auth,
        recovery,
        disconnected: true,
        executed: order(),
        disk,
        restored
      })
    );
  } finally {
    await browser?.close().catch(() => {});
    if (base) await api('shutdown', 'POST').catch(() => {});
    if (!(await Promise.race([exited, delay(5000, false)])))
      server.kill('SIGTERM');
    if (!(await Promise.race([exited, delay(5000, false)])))
      server.kill('SIGKILL');
    await exited;
    fs.rmSync(home, { recursive: true, force: true });
  }
}
if (require.main === module) {
  run().catch(error => {
    console.error('Phase 0 failed during ' + stage);
    // Generated code and data only, but keep it opt-in.
    if (process.env.DEBUG_PROBE) console.error(error);
    process.exitCode = 1;
  });
}
module.exports = { notebook, observed, authenticate, passwordConfig };
