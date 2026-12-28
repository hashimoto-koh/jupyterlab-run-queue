// Exercise the unmodified TypeScript executor with controlled HTTP promises.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function loadExecutor(makeRequest) {
  const modules = new Map([
    // Dialogs, kernel errors and stdin widgets are outside this probe.
    ['@jupyterlab/apputils', {}],
    ['@jupyterlab/notebook', {}],
    ['@jupyterlab/translation', {}],
    ['@jupyterlab/outputarea', {}],
    ['@lumino/widgets', {}],
    ['@lumino/coreutils', require('@lumino/coreutils')],
    ['@jupyterlab/coreutils', { URLExt: { join: path.posix.join } }],
    [
      '@jupyterlab/services',
      { ServerConnection: { makeRequest, NetworkError: Error } }
    ]
  ]);
  function load(name) {
    if (modules.has(name)) return modules.get(name);
    if (!name.startsWith('./')) throw new Error('Unexpected module ' + name);
    const file = path.join(__dirname, '../../src', name + '.ts');
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022
      }
    });
    const exports = {};
    modules.set(name, exports);
    vm.runInNewContext(outputText, { require: load, exports, setTimeout });
    return exports;
  }
  return load;
}

function cell(id, events) {
  const outputs = [{ output_type: 'stream', name: 'stdout', text: 'previous' }];
  const metadata = new Map();
  return {
    id,
    model: {
      type: 'code',
      getMetadata: key => metadata.get(key),
      setMetadata: (key, value) => metadata.set(key, value),
      deleteMetadata: key => metadata.delete(key),
      sharedModel: {
        getId: () => id,
        getSource: () => id,
        getOutputs: () => outputs,
        execution_count: 17,
        changed: { connect() {}, disconnect() {} }
      }
    },
    outputArea: {
      model: {
        clear() {
          events.push('clear ' + id);
          outputs.length = 0;
        },
        add(out) {
          outputs.push(out);
        }
      }
    }
  };
}

async function scenario(recover, failFirst) {
  const events = [];
  const cells = Array.from('ABC', id => cell(id, events));
  const posted = cells.map(() => Promise.withResolvers());
  const accepted = cells.map(() => Promise.withResolvers());
  const completed = Promise.withResolvers();
  const load = loadExecutor(async (url, init) => {
    if (init.method === 'POST') {
      assert.equal(url, '/api/kernels/k/execute');
      const id = JSON.parse(init.body).metadata.cell_id;
      const i = 'ABC'.indexOf(id);
      events.push('post ' + id);
      posted[i].resolve();
      await accepted[i].promise;
      if (failFirst && i === 0) throw new Error('Synthetic response loss');
      events.push('accept ' + id);
      return Response.json(
        {
          kernel_id: 'k',
          request_id: id,
          request_url: '/api/kernels/k/requests/' + id,
          outputs: '[]'
        },
        { status: 202 }
      );
    }
    assert.equal(init.method, 'GET');
    assert.match(url, /^\/api\/kernels\/k\/requests\/[ABC]$/);
    await completed.promise;
    return Response.json({ status: 'ok', execution_count: 18, outputs: '[]' });
  });
  const { NotebookCellServerExecutor } = load('./executor');
  load('./settings').setOutputRecoveryEnabled(recover);
  const executor = new NotebookCellServerExecutor({
    serverSettings: { baseUrl: '/' }
  });
  const promises = cells.map(item =>
    executor.runCell({
      cell: item,
      notebook: { sharedModel: { getState: () => 'doc' } },
      notebookConfig: {},
      sessionContext: { session: { path: 'probe.ipynb', kernel: { id: 'k' } } },
      translator: { load: () => ({}) },
      onCellExecutionScheduled() {},
      onCellExecuted({ cell, success }) {
        events.push((success ? 'done ' : 'fail ') + cell.id);
      }
    })
  );
  const results = Promise.allSettled(promises);
  assert.deepEqual(events, ['clear A', 'clear B', 'clear C']);
  for (let i = 0; i < 3; i++) {
    await posted[i].promise;
    assert.deepEqual(
      events.filter(x => x.startsWith('post')),
      ['post A', 'post B', 'post C'].slice(0, i + 1)
    );
    accepted[i].resolve();
  }
  await new Promise(resolve => setImmediate(resolve));
  const { getServerExecutionMetadata } = load('./executionMetadata');
  assert.deepEqual(
    cells.map(c => !!getServerExecutionMetadata(c)),
    [recover && !failFirst, recover, recover]
  );
  assert.ok(!events.some(x => x.startsWith('done')));
  assert.equal(cells[1].model.sharedModel.execution_count, 17);
  completed.resolve();
  const states = (await results).map(r => r.status);
  assert.deepEqual(states, [
    failFirst ? 'rejected' : 'fulfilled',
    'fulfilled',
    'fulfilled'
  ]);
  assert.ok(cells.every(c => !getServerExecutionMetadata(c)));
  console.log(JSON.stringify({ recover, failFirst, events }));
}
(async () => {
  const deadline = setTimeout(() => {
    console.error('Stalled executor probe');
    process.exit(1);
  }, 10000);
  try {
    for (const recover of [false, true]) {
      for (const failFirst of [false, true]) await scenario(recover, failFirst);
    }
  } finally {
    clearTimeout(deadline);
  }
})();
