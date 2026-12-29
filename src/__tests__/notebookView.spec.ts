/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

/*
 * The notebooks whose outputs the page writes: those that are not shared, and
 * the shared ones with the recovery setting. The models of the cells are those
 * of JupyterLab; what the kernel's server writes in a shared one is written here.
 */

import { createStandaloneCell, ISharedCodeCell } from '@jupyter/ydoc';
import type { CodeCell } from '@jupyterlab/cells';
import { Signal } from '@lumino/signaling';
import { NotebookQueue } from '../notebookQueue';
import { NotebookView } from '../notebookView';
import { setOutputRecoveryEnabled } from '../settings';
import { KernelSubmissionQueue } from '../submissionQueue';
import { clearOutputs, fakeCell, fakePanel } from './fakeNotebook';
import { FakeServer, fakeSession, Reply, settle } from './fakeServer';
import { advance } from './simulation';

const MARK = 'jupyterlab_run_queue';

let server: FakeServer;
let queue: NotebookQueue;
let view: NotebookView;
let panel: any;
let cell: CodeCell;
let shared: ISharedCodeCell;

const print = (text: string): any => ({
  output_type: 'stream',
  name: 'stdout',
  text
});
const show = (text: string): any => ({
  output_type: 'display_data',
  data: { 'text/plain': text },
  metadata: {}
});

function createCell(id: string): CodeCell {
  return fakeCell(
    createStandaloneCell({
      cell_type: 'code',
      id,
      source: `code ${id}`
    } as any) as ISharedCodeCell
  );
}

async function open(collaborative: boolean): Promise<void> {
  setOutputRecoveryEnabled(collaborative);
  cell = createCell('A');
  shared = cell.model.sharedModel as ISharedCodeCell;
  const model: any = {
    collaborative,
    sharedModel: { getState: () => 'doc-1' }
  };
  panel = fakePanel(model, [cell]);
  queue = new NotebookQueue(
    model,
    fakeSession(),
    server.settings,
    new KernelSubmissionQueue()
  );
  const edits: any = { watch: () => undefined, stateOf: () => null };
  edits.changed = new Signal(edits);
  view = new NotebookView(panel, queue, edits);
  await settle(300);
}

/** Queue the cell; the first request runs. */
async function run(times = 1): Promise<void> {
  for (let i = 0; i < times; i++) {
    queue.submit(
      [{ cell_id: 'A', code: 'code A', tags: [], record_timing: false }],
      queue.gesture()
    );
  }
  await settle(100);
  says([]);
  await settle(100);
}

/** What the server has of the running request. */
function says(outputs: any[], extra: object = {}): void {
  Object.assign(server.active[0], {
    outputs,
    ended: null,
    delivered: true,
    clears: 0,
    ...extra
  });
}

/** What the server writes in a shared notebook. */
const writes = {
  start: (id: string) => {
    server.latest.set('A', id);
    shared.transact(() => {
      shared.setOutputs([]);
      shared.execution_count = null;
      shared.executionState = 'running';
      shared.setMetadata(MARK, { requestId: id });
    });
  },
  outputs: (...outputs: any[]) => shared.setOutputs(outputs),
  /** A whole run in one change, as when the page was not connected. */
  run: (id: string, count: number, ...outputs: any[]) => {
    server.latest.set('A', id);
    shared.transact(() => {
      shared.setOutputs(outputs);
      shared.execution_count = count;
    });
  },
  end: (count: number) =>
    shared.transact(() => {
      shared.execution_count = count;
      shared.executionState = 'idle';
      shared.deleteMetadata(MARK);
    })
};

const userClears = (): void => clearOutputs(panel, cell);

/** What the cell shows, its number and its state. */
const shows = (): [string, number | null, string] => [
  shared
    .getOutputs()
    .map((output: any) => output.data?.['text/plain'] ?? output.text)
    .map(text => (Array.isArray(text) ? text.join('') : text))
    .join('|'),
  shared.execution_count,
  shared.executionState
];

/** Hold the answers to some questions until told. */
function hold(which: RegExp): () => void {
  let go = (): void => undefined;
  const held = new Promise<void>(resolve => (go = resolve));
  server.intercept = async ({ path }, next) => {
    const reply = next();
    if (which.test(path)) {
      await held;
    }
    return reply;
  };
  return () => go();
}
const RESULT = /documents\/.*\/results\/./;

beforeEach(() => {
  jest.useFakeTimers();
  server = new FakeServer();
});

afterEach(() => {
  panel.disposed.emit(undefined);
  queue.dispose();
  setOutputRecoveryEnabled(false);
  jest.useRealTimers();
});

describe('a shared notebook with the recovery setting', () => {
  beforeEach(() => open(true));

  it('gets what the document does not bring', async () => {
    await run();
    says([print('one ')]);
    await settle(5000);
    expect(shows()[0]).toBe('one ');
    server.end('succeeded', { outputs: [print('one '), print('two')] });
    await settle(5000);
    expect(shows()).toEqual(['one two', 1, 'idle']);
  });

  it('gets it also when an older run left its mark', async () => {
    await run();
    writes.start('r1');
    server.end('succeeded', { outputs: [] });
    await settle(1000);
    await run();
    says([print('one')]);
    await settle(5000);
    expect(shows()[0]).toBe('one');
    server.end('succeeded', { outputs: [print('one')], execution_count: 2 });
    await settle(5000);
    expect(shows()).toEqual(['one', 2, 'idle']);
  });

  it.each(['runs', 'ended'])(
    'a result that comes late does not replace a newer run that %s',
    async state => {
      await run();
      writes.start('r1');
      writes.outputs(print('A'));
      const go = hold(RESULT);
      server.end('succeeded', { outputs: [print('A'), print(' more')] });
      await settle(3000);
      // Another page runs it; this one has not read the queue since.
      writes.start('r2');
      writes.outputs(print('B'));
      if (state === 'ended') {
        writes.end(2);
      }
      const before = shows();
      go();
      await settle(100);
      expect(shows()).toEqual(before);
      await settle(5000);
      expect(shows()).toEqual(before);
    }
  );

  it.each(['held', 'asked for'])(
    'a result does not replace a newer run that the page did not see start (when it is %s)',
    async when => {
      await run();
      const go = hold(when === 'held' ? RESULT : /nothing/);
      server.end('succeeded', { outputs: [print('A')] });
      if (when === 'asked for') {
        writes.run('r2', 2, print('B'));
      }
      await settle(3000);
      if (when === 'held') {
        writes.run('r2', 2, print('B'));
      }
      go();
      await settle(20_000);
      expect(shows()).toEqual(['B', 2, 'idle']);
    }
  );

  it('a result does not replace a run of a kernel that counts from the start', async () => {
    await run();
    const go = hold(RESULT);
    server.end('succeeded', { outputs: [print('A')], execution_count: 5 });
    await settle(3000);
    writes.run('r2', 1, print('B'));
    go();
    await settle(20_000);
    expect(shows()).toEqual(['B', 1, 'idle']);
  });

  it('writes nothing when the server does not know what ran last', async () => {
    await run();
    writes.start('r1');
    writes.outputs(print('B'));
    // It was started again, and forgot what ran.
    server.latest.clear();
    server.end('succeeded', { outputs: [print('A')] });
    await settle(20_000);
    expect(shows()[0]).toBe('B');
  });

  it.each([
    ['this page', 'before'],
    ['this page', 'after'],
    ['another view', 'after'],
    ['another page', 'before'],
    ['another page', 'after']
  ])(
    'what is cleared on %s stays so, %s the news of the end of a run whose start it did not see',
    async (where, when) => {
      const clear = (): void => {
        if (where === 'this page') {
          userClears();
        } else if (where === 'another view') {
          const other = Object.create(cell);
          clearOutputs(fakePanel(panel.context.model, [other]), other);
        } else {
          shared.setOutputs([]);
        }
      };
      await run();
      // The outputs are there, and neither its mark nor its number.
      shared.setOutputs([print('A')]);
      if (when === 'before') {
        clear();
      }
      server.end('succeeded', { outputs: [print('A')] });
      await settle(1000);
      if (when === 'after') {
        clear();
      }
      await settle(20_000);
      expect(shows()[0]).toBe('');
      // The next run is not concerned.
      await run();
      server.end('succeeded', { outputs: [print('B')], execution_count: 2 });
      await settle(5000);
      expect(shows()).toEqual(['B', 2, 'idle']);
    }
  );

  it.each(['before', 'after'])(
    'a display that another cell updates %s the page looks again stays so',
    async when => {
      await run();
      writes.start('r1');
      writes.end(1);
      server.end('succeeded', { outputs: [show('old')] });
      await settle(200);
      expect(shows()[0]).toBe('old');
      await settle(when === 'before' ? 500 : 15_000);
      server.ended[0].outputs = [show('updated')];
      writes.outputs(show('updated'));
      await settle(20_000);
      expect(shows()).toEqual(['updated', 1, 'idle']);
    }
  );

  it('a display that changes while its result is asked for is up to date', async () => {
    await run();
    writes.start('r1');
    const go = hold(RESULT);
    server.end('succeeded', { outputs: [show('old'), show('more')] });
    await settle(3000);
    // The answer on its way is older than that.
    server.ended[0].outputs = [show('updated'), show('more')];
    writes.outputs(show('updated'));
    go();
    await settle(20_000);
    expect(shows()).toEqual(['updated|more', 1, 'idle']);
  });

  it('what another page wrote too is there once, however late it comes', async () => {
    await run();
    writes.start('r1');
    server.end('succeeded', { outputs: [show('1'), print('2\n')] });
    await settle(60_000);
    expect(shows()[0]).toBe('1|2\n');
    writes.outputs(show('1'), print('2\n'), show('1'), print('2\n'));
    await settle(10_000);
    expect(shows()).toEqual(['1|2\n', 1, 'idle']);
    writes.outputs(show('1'), print('2\n2\n'));
    await settle(10_000);
    expect(shows()).toEqual(['1|2\n', 1, 'idle']);
  });

  it('what another page wrote of an older run goes, however late it comes', async () => {
    await run();
    server.end('succeeded', { outputs: [show('A')] });
    await settle(1000);
    await run();
    writes.start('r2');
    server.end('succeeded', { outputs: [show('B')], execution_count: 2 });
    await settle(60_000);
    expect(shows()).toEqual(['B', 2, 'idle']);
    // It was not connected when it wrote.
    writes.outputs(show('A'), show('B'));
    await settle(10_000);
    expect(shows()).toEqual(['B', 2, 'idle']);
    for (const count of [1, null]) {
      shared.execution_count = count;
      await settle(10_000);
      expect(shows()).toEqual(['B', 2, 'idle']);
    }
  });

  it('what another page wrote goes also after a run that this one did not see', async () => {
    await run();
    writes.start('r1');
    server.end('succeeded', { outputs: [show('A')] });
    await settle(20_000);
    expect(shows()).toEqual(['A', 1, 'idle']);
    // It began and ended between two looks at the queue.
    const [first] = server.ended;
    server.ended.push({
      ...first,
      request_id: 'r2',
      seq: first.seq + 1,
      started: first.started! + 1000,
      ended: first.ended! + 1000,
      execution_count: 2,
      outputs: [show('B')]
    });
    writes.run('r2', 2, show('A'), show('B'));
    await settle(20_000);
    expect(shows()).toEqual(['B', 2, 'idle']);
  });

  it('what another page wrote goes from a cell that this one left empty', async () => {
    await run();
    writes.start('r1');
    writes.outputs(show('A'));
    writes.end(1);
    server.end('succeeded', { outputs: [show('A')] });
    await settle(20_000);
    await run();
    // The document does not bring this run, which prints nothing.
    server.latest.set('A', 'r2');
    server.end('succeeded', { outputs: [], execution_count: 2 });
    await settle(60_000);
    expect(shows()).toEqual(['', 2, 'idle']);
    // That it is empty is not news, whatever else changes.
    shared.setMetadata('note', 1);
    await settle(10_000);
    writes.outputs(show('A'));
    await settle(10_000);
    expect(shows()).toEqual(['', 2, 'idle']);
  });

  it('a page that takes out what is there twice clears nothing', async () => {
    await run();
    writes.start('r1');
    server.end('succeeded', { outputs: [show('1'), show('2')] });
    await settle(3000);
    const twice = [show('1'), show('2'), show('1'), show('2')];
    writes.outputs(...twice);
    await settle(500);
    writes.outputs(show('1'), show('2'));
    await settle(20_000);
    // That page wrote once more, and this one is the last to see it.
    writes.outputs(...twice);
    await settle(20_000);
    expect(shows()).toEqual(['1|2', 1, 'idle']);
    // Nothing is left of what a user clears.
    writes.outputs();
    await settle(20_000);
    expect(shows()[0]).toBe('');
  });

  it('a display that another cell updates while the page is away is up to date', async () => {
    await run();
    writes.start('r1');
    writes.end(1);
    server.end('succeeded', { outputs: [show('old')] });
    await settle(20_000);
    expect(shows()[0]).toBe('old');
    let asked = 0;
    server.intercept = ({ path }) => {
      asked += RESULT.test(path) ? 1 : 0;
      return undefined;
    };
    await settle(60_000);
    expect(asked).toBe(0);
    // The document does not have it yet: there is nothing to update.
    server.intercept = () => 'lost';
    queue.refresh();
    await settle(10_000);
    server.ended[0].outputs = [show('updated')];
    server.intercept = null;
    await settle(60_000);
    expect(shows()).toEqual(['updated', 1, 'idle']);
  });

  it('what this page wrote stays cleared, whoever clears it, and how soon', async () => {
    await run();
    writes.start('r1');
    server.end('succeeded', { outputs: [print('A')] });
    for (let i = 0; i < 200 && shows()[0] === ''; i++) {
      await settle(100);
    }
    expect(shows()[0]).toBe('A');
    // Another page does, before this one looks again.
    shared.transact(() => {
      shared.setOutputs([]);
      shared.execution_count = null;
    });
    await settle(60_000);
    expect(shows()[0]).toBe('');
  });

  it('an answer about an older run does not replace a newer one', async () => {
    await run();
    writes.start('r1');
    says([print('A'), print(' more')]);
    // The queue is not read any more: for the page, the older one still runs.
    server.intercept = ({ path }) =>
      path.endsWith('/queue') ? 'lost' : undefined;
    writes.start('r2');
    writes.outputs(print('B'));
    await settle(8000);
    expect(shows()).toEqual(['B', null, 'running']);
  });

  it('what two pages wrote at the same time is there once in the end', async () => {
    await run();
    writes.start('r1');
    server.end('succeeded', { outputs: [show('1'), show('2')] });
    await settle(3000);
    expect(shows()).toEqual(['1|2', 1, 'idle']);
    writes.outputs(show('1'), show('2'), show('1'), show('2'));
    await settle(5000);
    expect(shows()).toEqual(['1|2', 1, 'idle']);
    // It does not look for ever: what comes later is of someone else.
    await settle(10_000);
    writes.outputs(show('3'));
    await settle(10_000);
    expect(shows()[0]).toBe('3');
  });

  it('what another page wrote late of an older run does not stay', async () => {
    await run();
    writes.start('r1');
    server.end('succeeded', { outputs: [show('A')], execution_count: 1 });
    await settle(5000);
    await run();
    writes.start('r2');
    await settle(500);
    shared.setOutputs([show('A')]);
    shared.execution_count = 1;
    server.end('succeeded', { outputs: [show('B')], execution_count: 2 });
    await settle(5000);
    expect(shows()).toEqual(['B', 2, 'idle']);
  });

  it('is not concerned by a copy of the notebook that is cleared', async () => {
    await run();
    writes.start('r1');
    says([print('1')]);
    await settle(1000);
    const copy = createCell('A');
    clearOutputs(fakePanel(panel.context.model, [copy]), copy);
    await settle(5000);
    expect(shows()[0]).toBe('1');
    server.end('succeeded', { outputs: [print('1'), print('2')] });
    await settle(5000);
    expect(shows()).toEqual(['12', 1, 'idle']);
  });

  it.each(['this page', 'another page'])(
    'what is cleared on %s stays so, whatever the server had told',
    async where => {
      await run();
      writes.start('r1');
      writes.outputs(print('1'));
      says([print('1')]);
      await settle(3000);
      // The document is ahead of what the page asked.
      const go = hold(/kernels\/.*\/results/);
      await settle(1500);
      writes.outputs(print('12'));
      if (where === 'this page') {
        userClears();
      } else {
        cell.model.clearExecution();
      }
      says([print('1'), print('2')]);
      go();
      await settle(1500);
      says([print('1'), print('2'), print('3')]);
      writes.outputs(print('3'));
      await settle(8000);
      expect(shows()[0]).toBe('3');
      server.end('succeeded', {
        outputs: [print('1'), print('2'), print('3')]
      });
      await settle(8000);
      expect(shows()[0]).toBe('3');
    }
  );

  it('what is cleared between the end and its news stays so', async () => {
    await run();
    writes.start('r1');
    writes.outputs(print('1'));
    says([print('1')]);
    await settle(3000);
    server.intercept = ({ path }) =>
      path.endsWith('/queue') ? 'lost' : undefined;
    server.end('succeeded', { outputs: [print('1')] });
    writes.end(1);
    cell.model.clearExecution();
    server.intercept = null;
    await settle(40_000);
    expect(shows().slice(0, 2)).toEqual(['', null]);
  });

  it('what the code clears is no reason to give up', async () => {
    await run();
    writes.start('r1');
    for (let i = 1; i < 4; i++) {
      writes.outputs(print('same'));
      says([print('same')], { emptied: i - 1 });
      await settle(1500);
      writes.outputs();
      says([], { emptied: i });
    }
    // Then the document brings nothing more.
    says([print('last')], { emptied: 3 });
    await settle(8000);
    expect(shows()[0]).toBe('last');
  });

  it.each(['runs', 'is over'])(
    'what is cleared on another page as the next output comes stays so, while it %s',
    async when => {
      await run();
      writes.start('r1');
      writes.outputs(show('1'), show('2'));
      says([show('1'), show('2')]);
      await settle(1500);
      if (when === 'is over') {
        writes.outputs(show('1'), show('2'), show('3'));
        writes.end(1);
      }
      // Never empty here: what the server adds at the same time is left.
      writes.outputs(show('3'));
      server.end('succeeded', { outputs: [show('1'), show('2'), show('3')] });
      await settle(20_000);
      expect(shows()[0]).toBe('3');
    }
  );

  it('what a user clears is not what the code did, which cleared nothing', async () => {
    await run();
    writes.start('r1');
    says([], { clears: 1, emptied: 0 });
    await settle(1500);
    writes.outputs(print('A'));
    says([print('A')], { clears: 1, emptied: 0 });
    // On another page, while this one follows the run.
    shared.setOutputs([]);
    await settle(8000);
    server.end('succeeded', { outputs: [print('A')], clears: 1, emptied: 0 });
    await settle(20_000);
    expect(shows()[0]).toBe('');
  });
});

describe('a notebook that is not shared', () => {
  beforeEach(() => open(false));

  it('what the code clears and prints again is new', async () => {
    await run();
    says([print('x')]);
    await settle(2000);
    userClears();
    await settle(2000);
    expect(shows()[0]).toBe('');
    says([print('x')], { clears: 1 });
    await settle(2000);
    expect(shows()[0]).toBe('x');
    userClears();
    server.end('succeeded', { outputs: [print('x')], clears: 2 });
    await settle(2000);
    expect(shows()).toEqual(['x', 1, 'idle']);
  });

  it('a display that changes does not bring back what was cleared', async () => {
    await run();
    says([print('text'), show('v1')]);
    await settle(2000);
    userClears();
    says([print('text'), show('v2'), print('new')]);
    await settle(2000);
    expect(shows()[0]).toBe('new');
    server.end('succeeded', {
      outputs: [print('text'), show('v3'), print('new')],
      clears: 0
    });
    await settle(2000);
    expect(shows()).toEqual(['new', 1, 'idle']);
  });

  it.each(['before', 'after'])(
    'gets a result although the next run is being prepared (its failure is known %s)',
    async order => {
      await run(2);
      says([print('part')]);
      await settle(2000);
      expect(shows()).toEqual(['part', null, 'running']);
      const go = hold(order === 'after' ? /nothing/ : RESULT);
      server.end('succeeded', { outputs: [print('part'), print(' rest')] });
      Object.assign(server.active[0], { delivered: false, ended: null });
      if (order === 'after') {
        await settle(3000);
        expect(shows()).toEqual(['part rest', 1, 'idle']);
      } else {
        await settle(1000);
      }
      // The connection was lost while it was sent: nobody knows how far.
      server.end('lost', {
        delivered: false,
        execution_count: null,
        document_updated: null
      });
      await settle(3000);
      go();
      await settle(3000);
      expect(shows()).toEqual(['part rest', 1, 'idle']);
      // That is still told.
      expect(queue.lastRun('A')!.state).toBe('lost');
      expect(cell.node.textContent).toContain('It is not known how');
    }
  );

  it('shows what a terminal would, as it comes', async () => {
    await run();
    const outputs = [print('10%\r')];
    for (const text of ['20%\r', '30%\r', 'done\n']) {
      says([...outputs]);
      outputs.push(print(text));
      await settle(1500);
    }
    server.end('succeeded', { outputs });
    await settle(2000);
    expect(shows()).toEqual(['done\n', 1, 'idle']);
  });

  it.each([
    ['lost', 20],
    [{ status: 500 }, 5]
  ] as [Reply, number][])(
    'gets the result once the server gives it: %j',
    async (reply, times) => {
      await run();
      says([print('1')]);
      await settle(1000);
      let failures = 0;
      server.intercept = ({ path }) =>
        RESULT.test(path) && failures++ < times ? reply : undefined;
      server.end('succeeded', { outputs: [print('1'), print('2')] });
      await advance(600_000);
      expect(shows()).toEqual(['12', 1, 'idle']);
    }
  );

  it.each([500, 502, 503, 504])(
    'does not ask for ever for a result that the server cannot read: %s',
    async status => {
      await run();
      says([print('1')]);
      await settle(1000);
      let failures = 0;
      server.intercept = ({ path }) => {
        if (RESULT.test(path)) {
          failures += 1;
          return { status };
        }
        return undefined;
      };
      server.end('succeeded', { outputs: [print('12')] });
      await advance(600_000);
      expect(failures).toBe(10);
      expect(shows()).toEqual(['1', null, 'idle']);
      // The user can still get it.
      expect(cell.node.textContent).toContain('kept on the server');
    }
  );

  it('a result that comes late does not replace a later run', async () => {
    await run(2);
    says([print('old')]);
    await settle(2000);
    // How the first one ended is not told until the second is over.
    const go = hold(/documents\/[^/]*\/results$/);
    server.end('succeeded', { outputs: [print('old')] });
    says([print('new')]);
    await settle(3000);
    expect(shows()[0]).toBe('new');
    server.active = [];
    const seen = new Set<string>();
    shared.changed.connect(() => seen.add(shows()[0]));
    go();
    await settle(3000);
    expect(seen).not.toContain('old');
    expect(shows()[0]).toBe('new');
  });

  it('does not bring back what is cleared in another view of the notebook', async () => {
    await run();
    says([print('1')]);
    await settle(2000);
    // It has widgets of its own, and the same models.
    const other = Object.create(cell);
    clearOutputs(fakePanel(panel.context.model, [other]), other);
    says([print('1'), print('2')]);
    await settle(2000);
    expect(shows()[0]).toBe('2');
    server.end('succeeded', { outputs: [print('1'), print('2')] });
    await settle(2000);
    expect(shows()).toEqual(['2', 1, 'idle']);
  });

  it('a view that is closed does not follow the cells any more', async () => {
    const looks = jest.spyOn(view as any, '_look');
    const updates = jest.spyOn(view as any, '_update');
    shared.execution_count = 7;
    expect(looks).toHaveBeenCalledTimes(1);
    panel.disposed.emit(undefined);
    updates.mockClear();
    shared.execution_count = 8;
    expect(looks).toHaveBeenCalledTimes(1);
    expect(updates).not.toHaveBeenCalled();
    expect((view as any)._watched.size).toBe(0);
  });

  it('a cell that is gone is not followed any more', async () => {
    const looks = jest.spyOn(view as any, '_look');
    (cell.disposed as Signal<any, void>).emit(undefined);
    shared.execution_count = 7;
    expect(looks).not.toHaveBeenCalled();
    expect((view as any)._watched.size).toBe(0);
  });

  it('keeps no more of the runs than of the cells', async () => {
    for (let count = 1; count < 5; count++) {
      await run();
      server.end('succeeded', { execution_count: count });
      await settle(2000);
    }
    const held = Object.values(view as any).filter(
      (value): value is Map<any, any> | Set<any> =>
        value instanceof Map || value instanceof Set
    );
    expect(held.length).toBeGreaterThan(5);
    expect(Math.max(...held.map(({ size }) => size))).toBe(1);
  });

  it('forgets a request whose result is gone', async () => {
    await run();
    says([print('big')]);
    await settle(2000);
    expect((view as any)._outputs.size).toBe(1);
    server.active = [];
    await settle(30_000);
    expect((view as any)._outputs.size).toBe(0);
    // Nothing runs.
    expect(shows()).toEqual(['big', null, 'idle']);
  });
});
