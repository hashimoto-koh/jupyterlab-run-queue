const fs = require('node:fs'),
  vm = require('node:vm'),
  assert = require('node:assert/strict');
// Match the published JupyterLab 4.7.0 wheel only. The names below are minified.
const { createHash } = require('node:crypto');
const s = fs.readFileSync(process.argv[2], 'utf8');
assert.equal(
  createHash('sha256').update(s).digest('hex'),
  'a8e5d747554183f4827776d1f18f0547aba840ae4bf22d850062290b7d54feb9'
);
const pos = s.indexOf('enableKernelInitNotification&&');
const start = s.lastIndexOf('function y(', pos),
  end = s.indexOf('function C(', pos);
assert.ok(start >= 0 && end > pos && end - start < 2000);
// Simulate the proposed microtask collector before the first await.
let current = [],
  batches = [],
  events = [],
  explicit,
  deferred;
const i = {
  executor: {
    runCell: async ({ cell }) => {
      events.push('call ' + cell.id);
      if (cell.id === deferred) await Promise.resolve();
      if (explicit) explicit.push(cell.id);
      else {
        if (!current.length)
          queueMicrotask(() => {
            batches.push(current);
            current = [];
            events.push('accept');
          });
        current.push(cell.id);
      }
      await Promise.resolve();
      events.push('done ' + cell.id);
      return true;
    }
  },
  selectionExecuted: {
    emit() {
      events.push('selection');
    }
  }
};
const run = vm.runInNewContext('(' + s.slice(start, end) + ')', {
  i,
  u: {
    Notification: {
      emit() {
        events.push('warning');
      }
    }
  }
});
// Run the actual bundled selection and navigation actions. Scrolling,
// focus restoration and the widget model are outside this experiment.
function action(name, next, scope, from = 0) {
  const marker = 'i.' + name + '=';
  const at = s.indexOf(marker, from);
  const until = s.indexOf(',i.' + next + '=', at);
  assert.ok(at >= 0 && until > at && until - at < 1000);
  return vm.runInNewContext(
    '(' + s.slice(at + marker.length, until) + ')',
    scope
  );
}
const o = {
  runCells: run,
  runSelected: action('runSelected', 'stripCodeCellOutputs', { y: run }, pos),
  getState: () => ({}),
  handleRunState() {}
};
const actions = {
  run: action('run', 'runCells', { o }, pos - 20500),
  advance: action('runAndAdvance', 'runAndInsert', { o }, pos - 20500),
  all: action('runAll', 'renderAllMarkdown', { o }, pos - 20500)
};
const translator = { load: () => ({ __: () => '' }) };
function invoke(name, context = session) {
  events.push(name);
  return actions[name](notebook, context, null, translator);
}
const notebook = {
  notebookConfig: { enableKernelInitNotification: true },
  widgets: Array.from('ABC', id => ({ id, model: { type: 'code' } })),
  selected: new Set(),
  get activeCell() {
    return this.widgets[this.activeCellIndex];
  },
  get activeCellIndex() {
    return this.index;
  },
  set activeCellIndex(value) {
    this.index = Math.min(value, this.widgets.length - 1);
  },
  isSelectedOrActive(cell) {
    return cell === this.activeCell || this.selected.has(cell.id);
  },
  deselectAll() {
    this.selected.clear();
  },
  model: {},
  update() {}
};
const session = { kernelDisplayStatus: 'idle' };
const command = (ids, context = session) =>
  run(
    notebook,
    Array.from(ids, id => ({ id, model: { type: 'code' } })),
    context,
    null,
    translator
  );
// Control: collect targets inside an explicit synchronous command boundary.
function grouped(ids) {
  explicit = [];
  try {
    const done = command(ids);
    if (explicit.length) {
      batches.push(explicit);
      events.push('accept');
    }
    return done;
  } finally {
    explicit = undefined;
  }
}
async function test(name, fn, expected) {
  batches = [];
  events = [];
  notebook.activeCellIndex = 0;
  notebook.deselectAll();
  deferred = undefined;
  await fn();
  assert.deepEqual(batches, expected);
  console.log(name, JSON.stringify({ batches, events }));
}
(async () => {
  await test('Run All', () => invoke('all'), [['A', 'B', 'C']]);
  await test(
    'selection',
    () => {
      notebook.selected.add('C');
      const result = invoke('run');
      assert.equal(notebook.activeCell.id, 'C');
      return result;
    },
    [['A', 'C']]
  );
  await test(
    'two turns',
    async () => {
      const first = invoke('advance');
      assert.equal(notebook.activeCell.id, 'B');
      await new Promise(resolve => setImmediate(resolve));
      await Promise.all([first, invoke('advance')]);
      assert.equal(notebook.activeCell.id, 'C');
    },
    [['A'], ['B']]
  );
  await test(
    'same turn',
    () => Promise.all([invoke('advance'), invoke('advance')]),
    [['A', 'B']]
  );
  await test(
    'async interposition',
    () => {
      deferred = 'B';
      return invoke('all');
    },
    [['A', 'C'], ['B']]
  );
  for (const name of ['run', 'advance', 'all']) {
    await test(
      'initializing ' + name,
      async () => {
        if (name === 'run') notebook.selected.add('C');
        assert.equal(
          await invoke(name, { kernelDisplayStatus: 'initializing' }),
          false
        );
        assert.equal(events.filter(e => e === 'warning').length, 1);
      },
      []
    );
  }
  await test(
    'separate',
    async () => {
      const a = command('A');
      await Promise.resolve();
      await Promise.all([a, command('B')]);
    },
    [['A'], ['B']]
  );
  await test('sync', () => Promise.all([command('A'), command('B')]), [
    ['A', 'B']
  ]);
  await test('explicit', () => Promise.all([grouped('AB'), grouped('C')]), [
    ['A', 'B'],
    ['C']
  ]);
  await test(
    'initializing',
    async () =>
      assert.equal(
        await command('ABC', { kernelDisplayStatus: 'initializing' }),
        false
      ),
    []
  );
})();
