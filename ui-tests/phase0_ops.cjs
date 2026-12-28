// Real-browser characterization of standard commands and outputs. Disposable installation only.
//   MODE=ops|display|outputs|disconnected BACKEND=std|loro|yjs PORT=n node phase0_ops.cjs
// std is JupyterLab without the extension. The report is one JSON object.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const { MODE = 'ops', BACKEND = 'loro' } = process.env;
const port = Number(process.env.PORT);
// Ports where a real JupyterLab is likely to run.
assert.ok(port && ![8880, 8881, 8882, 8883, 8888].includes(port));
const base = 'http://127.0.0.1:' + port;
const mark = x => `with open('order','a') as _f: _f.write('${x}')\n`;
const gate = x =>
  mark(x) +
  `import time, pathlib
_e = time.time() + 60
while not pathlib.Path('release').exists():
    assert time.time() < _e
    time.sleep(0.02)
`;
const code = (id, source, tags) => ({
  cell_type: 'code',
  id,
  source,
  metadata: tags ? { tags } : {},
  execution_count: null,
  outputs: []
});
const md = id => ({
  cell_type: 'markdown',
  id,
  source: '# ' + id,
  metadata: {}
});

const OPS = [
  code('A', mark('A') + '1'),
  code('B', mark('B') + '2'),
  md('M'),
  code('E', ''),
  code('C', mark('C') + '3'),
  code('D', mark('D') + '4')
];
const OUTPUTS = [
  code('gate', gate('G') + "'old version'"),
  code(
    'progress',
    "for i in range(3): print(f'\\rstep {i}', end='', flush=True)"
  ),
  code(
    'streams',
    "import sys\nprint('o1', flush=True)\nprint('e1', file=sys.stderr, flush=True)\nprint('o2', flush=True)"
  ),
  code(
    'display',
    "from IPython.display import display, clear_output, update_display\n_ = display('v1', display_id='x')"
  ),
  code('update', "update_display('v2', display_id='x')"),
  code(
    'png',
    "import base64\nfrom IPython.display import Image\nImage(base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='))"
  ),
  code('wait_only', "print('kept')\nclear_output(wait=True)"),
  code('wait_then', "print('gone')\nclear_output(wait=True)\nprint('new')"),
  code('clear_now', "print('gone')\nclear_output()"),
  code('payload', "get_ipython().set_next_input('inserted', replace=False)"),
  code('pager', 'len?'),
  code('widget', 'import ipywidgets\nipywidgets.IntSlider(3)'),
  code('tagged', "raise ValueError('expected')", ['raises-exception']),
  code('after_tagged', "'ran'"),
  code('error', '1/0'),
  code('after_error', "'must not run'")
];

function outputs(cells) {
  const text = v => [v ?? ''].flat().join('');
  return Object.fromEntries(
    cells
      .filter(c => c.cell_type === 'code')
      .map(c => [
        OUTPUTS.some(x => x.id === c.id) ? c.id : 'inserted cell',
        {
          n: c.execution_count !== null && c.execution_count !== undefined,
          out: (c.outputs ?? []).map(o =>
            o.output_type === 'stream'
              ? o.name + ':' + text(o.text)
              : o.output_type === 'error'
                ? 'error:' + o.ename
                : Object.keys(o.data).sort().join('+') +
                  (o.data['text/plain'] && !o.data['image/png']
                    ? ':' + text(o.data['text/plain'])
                    : '')
          )
        }
      ])
  );
}

let stage = 'setup';
async function until(name, check, timeout = 30000, optional = false) {
  stage = name;
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) {
      if (optional) return null;
      throw new Error(name);
    }
    await delay(50);
  }
}

async function main() {
  const { chromium } = require('@playwright/test');
  const home = fs.mkdtempSync(join(tmpdir(), 'nbmodel-ops-'));
  const root = join(home, 'nb');
  fs.mkdirSync(root);
  const cells =
    MODE === 'ops' ? OPS : MODE === 'display' ? displayCells() : OUTPUTS;
  const file = join(root, 'probe.ipynb');
  fs.writeFileSync(
    file,
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: {
          name: 'python3',
          display_name: 'Python 3',
          language: 'python'
        }
      },
      cells
    })
  );
  if (process.env.WINDOWING) {
    const dir = join(
      home,
      'config/lab/user-settings/@jupyterlab/notebook-extension'
    );
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      join(dir, 'tracker.jupyterlab-settings'),
      JSON.stringify({ windowingMode: process.env.WINDOWING })
    );
  }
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
      ...(BACKEND === 'std'
        ? []
        : ['--Extension.collaboration_backend=' + BACKEND]),
      // AWAY outlasts the time a room without clients is kept.
      ...(process.env.AWAY
        ? [
            '--Extension.loro_room_idle_timeout=2',
            '--YDocExtension.document_cleanup_delay=2'
          ]
        : [])
    ],
    {
      cwd: root,
      stdio: ['ignore', log, log],
      env: {
        PATH: process.env.PATH,
        HOME: home,
        PYTHONNOUSERSITE: '1',
        JUPYTER_TOKEN: token,
        IPYTHONDIR: join(home, 'ipython'),
        JUPYTER_CONFIG_DIR: join(home, 'config'),
        JUPYTER_DATA_DIR: join(home, 'data'),
        JUPYTER_RUNTIME_DIR: join(home, 'runtime')
      }
    }
  );
  const exited = new Promise(r => server.once('close', () => r(true)));
  const headers = { Authorization: 'token ' + token };
  const api = async path =>
    (await fetch(base + '/api/' + path, { headers })).json();
  const order = () =>
    fs.existsSync(join(root, 'order'))
      ? fs.readFileSync(join(root, 'order'), 'utf8')
      : '';
  let browser;
  const report = { mode: MODE, backend: BACKEND };
  try {
    await until('server', async () => {
      assert.equal(server.exitCode, null);
      return fetch(base + '/api/status', { headers }).then(
        r => r.ok,
        () => false
      );
    });
    browser = await chromium.launch();
    const open = async (ready = true) => {
      const context = await browser.newContext({
        viewport: { width: 1200, height: 900 }
      });
      await context.request.get(base + '/api/status', { headers });
      const page = await context.newPage();
      await page.goto(base + '/lab/tree/probe.ipynb', {
        waitUntil: 'domcontentloaded'
      });
      await page.waitForFunction(
        ([n, wait]) => {
          const p = window.jupyterapp?.shell.currentWidget;
          return (
            p?.content?.widgets?.length >= n &&
            (!wait || p.sessionContext?.session?.kernel?.status === 'idle')
          );
        },
        [cells.length, ready]
      );
      return { context, page };
    };
    if (MODE === 'ops') await ops(await open(false), report, order, root);
    else if (MODE === 'display') await display(await open(), report);
    else await compare(open, report, order, root, file, api);
    console.log(JSON.stringify(report, null, 1));
  } catch (error) {
    console.error(JSON.stringify(report, null, 1));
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

// D2: which runCell calls belong to one operation, seen from the executor.
async function ops({ page }, report, order, root) {
  report.kernel_at_first_key = await page.evaluate(() => {
    const app = window.jupyterapp;
    const plugins = (app.pluginRegistry ?? app)._plugins;
    let executor;
    for (const [id, p] of plugins) {
      if (/cell-executor/.test(id) && p.service?.runCell) executor = p.service;
    }
    const log = (window.probe = {
      calls: [],
      group: 0,
      open: false,
      refined: 0,
      joined: false,
      done: []
    });
    // Emitted synchronously after a command's execute function returned.
    app.commands.commandExecuted.connect(() => {
      log.joined = false;
    });
    const original = executor.runCell;
    executor.runCell = function (options) {
      // The first call of a synchronous collection closes it in a microtask.
      if (!log.open) {
        log.open = true;
        log.group += 1;
        queueMicrotask(() => {
          log.open = log.joined = false;
        });
      }
      if (!log.joined) {
        log.joined = true;
        log.refined += 1;
      }
      const id = options.cell.model.sharedModel.getId();
      log.calls.push([log.group, id, log.refined]);
      return original.call(this, options).then(
        ok => {
          log.done.push([id, ok]);
          return ok;
        },
        e => {
          log.done.push([id, 'reject']);
          throw e;
        }
      );
    };
    const p = app.shell.currentWidget;
    return p.sessionContext.session?.kernel?.status ?? 'no kernel';
  });
  const act = async (name, action, expected) => {
    stage = name;
    await page.evaluate(() => {
      window.probe.calls = [];
      window.probe.done = [];
    });
    fs.rmSync(join(root, 'order'), { force: true });
    await action();
    await until(name, () => order().length >= expected.length, 20000, true);
    await delay(300);
    const { calls, done } = await page.evaluate(() => window.probe);
    const collect = column => {
      const groups = {};
      for (const call of calls)
        (groups[call[column]] ??= []).push(
          call[1].length === 1 ? call[1] : '+'
        );
      return Object.values(groups).map(x => x.join(''));
    };
    report[name] = {
      microtask: collect(0),
      with_command_signal: collect(2),
      ran: order(),
      settled: done.length === calls.length
    };
  };
  const select = (first, last = first) =>
    page.evaluate(
      ([a, b]) => {
        const nb = window.jupyterapp.shell.currentWidget.content;
        nb.deselectAll();
        nb.activeCellIndex = a;
        if (b !== a) nb.extendContiguousSelectionTo(b);
        nb.mode = 'command';
        nb.activate();
        nb.node.focus();
      },
      [first, last]
    );
  const command = id =>
    page.evaluate(x => void window.jupyterapp.commands.execute(x), id);
  const confirm = async id => {
    await command(id);
    await page.locator('.jp-Dialog .jp-mod-accept').click();
  };
  await select(0);
  await act(
    'shift_enter_x2_at_startup',
    async () => {
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.press('Shift+Enter');
    },
    'AB'
  );
  await select(0);
  await act(
    'shift_enter_x6_fast',
    async () => {
      await Promise.all(
        [...'123456'].map(() => page.keyboard.press('Shift+Enter'))
      );
    },
    'ABCD'
  );
  await select(0, 4);
  await act(
    'selection_ctrl_enter',
    () => page.keyboard.press('Control+Enter'),
    'ABC'
  );
  await act('run_all', () => command('notebook:run-all-cells'), 'ABCD');
  await select(4);
  await act('run_all_above', () => command('notebook:run-all-above'), 'AB');
  await act('run_all_below', () => command('notebook:run-all-below'), 'CD');
  await act(
    'run_all_then_shift_enter',
    async () => {
      await select(0);
      await command('notebook:run-all-cells');
      await page.keyboard.press('Shift+Enter');
    },
    'ABCDA'
  );
  await select(0);
  // Two commands in one task, as another extension could issue them.
  await act(
    'two_commands_one_task',
    () =>
      page.evaluate(() => {
        const { commands } = window.jupyterapp;
        void commands.execute('notebook:run-cell-and-select-next');
        void commands.execute('notebook:run-cell-and-select-next');
      }),
    'AB'
  );
  await act(
    'restart_run_all',
    () => confirm('notebook:restart-run-all'),
    'ABCD'
  );
  await select(4);
  await act(
    'restart_and_run_to_selected',
    () => confirm('notebook:restart-and-run-to-selected'),
    'ABC'
  );
}

function displayCells() {
  return [
    code('A', gate('A') + '1'),
    code('B', '2'),
    ...Array.from({ length: 60 }, (_, i) => code('f' + i, String(i)))
  ];
}

// D2: a waiting mark that leaves the prompt and the shared model alone.
async function display({ page }, report) {
  const state = () =>
    page.evaluate(() => {
      const c = window.jupyterapp.shell.currentWidget.content.widgets[1];
      const badge = c.node.querySelector('.probe-badge');
      return {
        cls: c.node.classList.contains('probe-waiting'),
        badge: !!badge,
        visible:
          !!badge &&
          badge.getBoundingClientRect().height > 0 &&
          badge.isConnected,
        prompt: c.inputArea?.promptNode?.textContent ?? null
      };
    });
  await page.evaluate(() => {
    const c = window.jupyterapp.shell.currentWidget.content.widgets[1];
    c.addClass('probe-waiting');
    const badge = document.createElement('div');
    badge.className = 'probe-badge';
    badge.textContent = 'waiting (2)';
    c.node.appendChild(badge);
  });
  report.initial = await state();
  const model = f =>
    page.evaluate(
      `(() => { const nb = window.jupyterapp.shell.currentWidget.content; const c = nb.widgets[1]; ${f} })()`
    );
  await model("c.model.sharedModel.executionState = 'running'");
  report.running = await state();
  await model(
    "c.model.sharedModel.executionState = 'idle'; c.model.sharedModel.execution_count = 9"
  );
  report.count_changed = await state();
  await model(
    'nb.scrollToItem ? nb.scrollToItem(61) : nb.node.scrollTo(0, 1e6)'
  );
  await delay(700);
  report.detached = await model('return !c.node.isConnected || !c.isVisible');
  await model('nb.scrollToItem ? nb.scrollToItem(1) : nb.node.scrollTo(0, 0)');
  await delay(700);
  report.scrolled_back = await state();
  const dark = () => page.evaluate(() => document.body.dataset.jpThemeName);
  const theme = await dark();
  await page.evaluate(() =>
    window.jupyterapp.commands.execute('apputils:change-theme', {
      theme: 'JupyterLab Dark'
    })
  );
  await until('theme', async () => (await dark()) !== theme);
  report.theme_changed = await state();
  await model('nb.moveCell(1, 0)');
  await delay(300);
  const moved = await page.evaluate(() =>
    window.jupyterapp.shell.currentWidget.content.widgets
      .map((c, i) => [
        i,
        c.model.sharedModel.getId(),
        !!c.node.querySelector('.probe-badge')
      ])
      .filter(x => x[0] < 3)
  );
  report.after_move = moved;
}

// D1: the outputs of every message kind, on disk and in the page.
async function compare(open, report, order, root, file, api) {
  const first = await open();
  const disk = () => {
    try {
      return outputs(JSON.parse(fs.readFileSync(file, 'utf8')).cells);
    } catch {
      return null;
    }
  };
  const source = () => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')).cells[0].source;
    } catch {
      return null;
    }
  };
  const shown = page =>
    page.evaluate(
      () => window.jupyterapp.shell.currentWidget.content.model.toJSON().cells
    );
  await first.page.evaluate(
    () => void window.jupyterapp.commands.execute('notebook:run-all-cells')
  );
  await until('gate', () => order() === 'G');
  // Edit the running cell, then wait until the edit is on disk where a room saves by itself.
  await first.page.evaluate(() =>
    window.jupyterapp.shell.currentWidget.content.widgets[0].model.sharedModel.setSource(
      "'edited'"
    )
  );
  if (BACKEND !== 'std')
    await until(
      'edit saved',
      () => [source()].flat().join('') === "'edited'",
      15000,
      true
    );
  let page = first.page;
  if (MODE === 'disconnected') {
    assert.notEqual(BACKEND, 'std');
    const kernel = (await api('kernels'))[0].id;
    await until(
      'all queued',
      async () =>
        (await api(`kernels/${kernel}/execute`)).requests.length ===
        OUTPUTS.length
    );
    await first.page.goto('about:blank');
    await first.context.close();
    await until(
      'no client',
      async () => (await api('kernels'))[0].connections === 0
    );
    // Longer than a room is kept without clients, when asked for.
    await delay(Number(process.env.AWAY || 0) * 1000);
    fs.writeFileSync(join(root, 'release'), '');
    await until(
      'drained',
      async () => !(await api(`kernels/${kernel}/execute`)).requests.length
    );
    await delay(4000);
    report.disk = disk();
    report.edited_source_on_disk = [source()].flat().join('') === "'edited'";
    page = (await open()).page;
    await delay(2000);
  } else {
    fs.writeFileSync(join(root, 'release'), '');
    await until(
      'finished',
      async () =>
        (await shown(page)).find(c => c.id === 'error')?.outputs.length > 0,
      25000,
      true
    );
    await delay(1500);
    if (BACKEND === 'std')
      await page.evaluate(() =>
        window.jupyterapp.commands.execute('docmanager:save')
      );
    await delay(3000);
    report.disk = disk();
    report.edited_source_on_disk = [source()].flat().join('') === "'edited'";
  }
  report.page = outputs(await shown(page));
  report.pager_shown = !!(await page.$(
    '.jp-Inspector, .jp-NotebookPanel-pager, .jp-Notebook-footer ~ .jp-OutputArea'
  ));
  report.page_differs = Object.keys(report.page).filter(
    k => JSON.stringify(report.page[k]) !== JSON.stringify(report.disk?.[k])
  );
  delete report.page;
}

main().catch(error => {
  console.error('Phase 0 operations failed during ' + stage, error);
  process.exitCode = 1;
});
