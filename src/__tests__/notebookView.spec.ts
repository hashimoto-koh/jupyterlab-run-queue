/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

/*
 * The page writes the outputs of a notebook that is not shared. In a shared one
 * it writes nothing, and tells when the server's do not come. The models of the
 * cells are those of JupyterLab; what the server writes is written here.
 */

import { ISharedCodeCell, YNotebook } from '@jupyter/ydoc';
import type { CodeCell } from '@jupyterlab/cells';
import { Signal } from '@lumino/signaling';
import { setLastRun } from '../executionMetadata';
import { NotebookQueue } from '../notebookQueue';
import { NotebookView } from '../notebookView';
import { correctCellChanges } from '../outputChanges';
import { KernelSubmissionQueue } from '../submissionQueue';
import { clearOutputs, fakeCell, fakeModel, fakePanel } from './fakeNotebook';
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
  const notebook = new YNotebook();
  // As the pages do.
  correctCellChanges(notebook);
  return fakeCell(
    notebook.insertCell(0, {
      cell_type: 'code',
      id,
      source: `code ${id}`
    }) as unknown as ISharedCodeCell
  );
}

async function open(
  collaborative: boolean,
  /** What the notebook has when it is opened. */
  before: { outputs: any[]; count: number } | null = null
): Promise<void> {
  cell = createCell('A');
  shared = cell.model.sharedModel as ISharedCodeCell;
  if (before) {
    shared.setOutputs(before.outputs);
    shared.execution_count = before.count;
  }
  const model = fakeModel(collaborative);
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
    shared.transact(() => {
      shared.setOutputs([]);
      shared.execution_count = null;
      shared.executionState = 'running';
      shared.setMetadata(MARK, { requestId: id });
    });
  },
  outputs: (...outputs: any[]) => shared.setOutputs(outputs),
  /** The end of a run; what says that all of it came is in the same change. */
  end: (id: string, count: number) => {
    shared.transact(() => {
      shared.execution_count = count;
      shared.executionState = 'idle';
      shared.deleteMetadata(MARK);
    });
    writes.mark(id);
  },
  mark: (id: string) =>
    panel.context.model.sharedModel.setState(`${MARK}:A`, id),
  /** A whole run in one change, as when the page was not connected. */
  run: (id: string, count: number, ...outputs: any[]) => {
    shared.transact(() => {
      shared.setOutputs(outputs);
      shared.execution_count = count;
    });
    writes.mark(id);
  }
};

/** What is said under the cell. */
const note = (): string =>
  cell.node.querySelector('.jp-RunQueue-note')?.textContent ?? '';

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
const KEPT =
  'The outputs of the last execution are kept on the server, not in this notebook. Show';
const RESULT = /documents\/.*\/results\/./;

beforeEach(() => {
  jest.useFakeTimers();
  server = new FakeServer();
});

afterEach(() => {
  panel.disposed.emit(undefined);
  queue.dispose();
  jest.useRealTimers();
});

describe('waiting prompts', () => {
  beforeEach(() => open(true, { outputs: [print('previous')], count: 7 }));

  it('shows a star without changing the model, then restores the live count', async () => {
    const state = { queued: 2, active: null, sending: null };
    jest.spyOn(queue, 'cells').mockReturnValue(new Map([['A', state]]));
    const draw = async () => {
      panel.content.modelContentChanged.emit();
      await settle(40);
    };
    await draw();
    const prompt = cell.inputArea!.promptNode;
    const status = cell.node.querySelector('.jp-RunQueue-status')!;
    expect(prompt.textContent).toBe('[*]:');
    expect(status.textContent).toBe('Queued (2)');
    expect(status.classList.contains('jp-mod-queued')).toBe(true);
    expect(shows()).toEqual(['previous', 7, 'idle']);
    shared.execution_count = 8;
    cell.inputArea!.setPrompt('8');
    state.queued = 1;
    await draw();
    expect(prompt.textContent).toBe('[*]:');
    state.queued = 0;
    await draw();
    expect(prompt.textContent).toBe('[8]:');
    expect(status.classList.contains('jp-mod-queued')).toBe(false);
    expect(shows()).toEqual(['previous', 8, 'idle']);
  });

  it('waits for the editor of an offscreen cell and keeps a real run starred', async () => {
    const area = cell.inputArea!;
    let ready!: () => void;
    Object.defineProperty(cell, 'ready', {
      value: new Promise<void>(resolve => (ready = resolve))
    });
    Object.defineProperty(cell, 'inputArea', {
      value: null,
      configurable: true
    });
    const state = { queued: 1, active: null, sending: null };
    jest.spyOn(queue, 'cells').mockReturnValue(new Map([['A', state]]));
    panel.content.modelContentChanged.emit();
    await settle(40);
    Object.defineProperty(cell, 'inputArea', { value: area });
    ready();
    await settle(40);
    expect(area.promptNode.textContent).toBe('[*]:');
    state.queued = 0;
    shared.executionState = 'running';
    await settle(40);
    expect(area.promptNode.textContent).toBe('[*]:');
  });
});

describe('a shared notebook', () => {
  beforeEach(() => open(true));

  /** What the document brings of a whole run, one change after the other. */
  const brings = (id: string, count: number, ...outputs: any[]): void => {
    writes.start(id);
    writes.outputs(...outputs);
    writes.end(id, count);
  };
  const asked = (): number =>
    server.calls.filter(({ path }) => RESULT.test(path)).length;

  it('is written by the server only, and says when nothing came', async () => {
    const changed = jest.fn();
    shared.changed.connect(changed);
    await run();
    says([print('one ')]);
    await settle(5000);
    server.end('succeeded', { outputs: [print('one two')] });
    await settle(5000);
    expect(note()).toBe('');
    await settle(10_000);
    expect(shows()).toEqual(['', null, 'idle']);
    expect(changed).not.toHaveBeenCalled();
    expect(note()).toMatch(/did not come to this page.*Show$/);

    // They come after all.
    brings('r1', 1, print('one two'));
    await settle(100);
    expect(note()).toBe('');
    expect(asked()).toBe(0);
  });

  it('says it when only the start came', async () => {
    await run();
    writes.start('r1');
    writes.outputs(print('one '));
    server.end('succeeded', { outputs: [print('one two')] });
    await settle(15_000);
    expect(shows()[0]).toBe('one ');
    expect(note()).toMatch(/did not come to this page/);
  });

  describe('when a cell gets the number that it had before', () => {
    beforeEach(async () => {
      await run();
      brings('r1', 1, print('old'));
      server.end('succeeded', { outputs: [print('old')] });
      await settle(15_000);
      expect(note()).toBe('');
      server.restart();
      queue.refresh();
      await settle(1000);
      await run();
    });

    it('says that its outputs are older', async () => {
      server.end('succeeded', { outputs: [print('new')] });
      await settle(15_000);
      expect(shows()).toEqual(['old', 1, 'idle']);
      expect(note()).toMatch(/did not come to this page/);
      // Whatever else changes there.
      shared.setMetadata('note', 1);
      shared.setOutputs([print('still old')]);
      await settle(5000);
      expect(note()).toMatch(/did not come to this page/);
      writes.run('r2', 1, print('new'));
      await settle(100);
      expect(note()).toBe('');
    });

    it.each(['step by step', 'at once', 'and are the same'])(
      'says nothing when the new ones come %s',
      async how => {
        const text = how === 'and are the same' ? 'old' : 'new';
        (how === 'step by step' ? brings : writes.run)('r2', 1, print(text));
        server.end('succeeded', { outputs: [print(text)] });
        await settle(15_000);
        expect(shows()).toEqual([text, 1, 'idle']);
        expect(note()).toBe('');
      }
    );

    it('says that the result is not kept either', async () => {
      server.end('succeeded', { outputs: [print('new')] });
      await settle(2000);
      server.forget('r2');
      await settle(15_000);
      expect(note()).toMatch(/did not come.*does not keep them any more\.$/);
    });
  });

  it('tells of a run that did not come, whatever came before', async () => {
    await run();
    brings('r1', 1, print('old'));
    server.end('succeeded', { outputs: [print('old')] });
    await settle(15_000);
    // The page gets nothing of the next two, and the number is used again.
    await run();
    server.end('succeeded', { outputs: [print('second')], execution_count: 2 });
    await settle(15_000);
    expect(note()).toMatch(/did not come to this page/);
    server.restart();
    queue.refresh();
    await settle(1000);
    await run();
    server.end('succeeded', { outputs: [print('new')] });
    await settle(20_000);
    expect(shows()).toEqual(['old', 1, 'idle']);
    expect(note()).toMatch(/did not come to this page/);
  });

  // The document gives a page all or nothing of what came before the mark. As
  // long as it is not there, nothing else is taken for it.
  const part = (text: string): any[] => [print(text)];
  it.each([
    ['its number', () => undefined, { outputs: part('A') }],
    [
      'the last of what came after the code cleared',
      () => {
        writes.outputs(show('1'));
        writes.outputs();
        writes.outputs(show('3'));
      },
      { outputs: [show('2'), show('3')], clears: 1 }
    ],
    [
      'a part of what came after the user cleared',
      () => {
        writes.outputs(show('1'));
        userClears();
        writes.outputs(print('part'));
      },
      { outputs: [show('1'), print('partial')] }
    ],
    [
      'nothing after the code and the user cleared at the same time',
      () => {
        writes.outputs(show('1'));
        writes.outputs();
        userClears();
      },
      { outputs: [show('2')], clears: 1 }
    ]
  ] as [string, () => void, object][])(
    'says it when all that came of a run is %s',
    async (_, some, result) => {
      await run();
      writes.start('r1');
      some();
      shared.transact(() => {
        shared.execution_count = 1;
        shared.deleteMetadata(MARK);
      });
      server.end('succeeded', result);
      await settle(23_000);
      expect(note()).toMatch(/did not come to this page. Reload.*Show$/);
      writes.mark('r1');
      await settle(100);
      expect(note()).toBe('');
    }
  );

  it('says it when a run lost its mark and has no number', async () => {
    await run();
    writes.start('r1');
    writes.outputs(print('part'));
    shared.deleteMetadata(MARK);
    server.end('succeeded', { outputs: [print('partial')] });
    await settle(23_000);
    expect(note()).toMatch(/did not come to this page/);
  });

  it.each([
    ['this page', 'while it runs', 0],
    ['this page', 'while it runs', 1],
    ['another page', 'while it runs', 0],
    ['another page', 'while it runs', 1],
    ['this page', 'at its end', 0],
    ['another page', 'at its end', 0],
    ['another page', 'while this one is not connected', 0]
  ])(
    'says nothing of what %s cleared %s (the code did %s times)',
    async (who, when, clears) => {
      const clear = (): void =>
        who === 'this page' ? userClears() : cell.model.clearExecution();
      await run();
      if (when === 'while this one is not connected') {
        writes.run('r1', 1);
        shared.execution_count = null;
      } else {
        writes.start('r1');
        if (clears) {
          writes.outputs(show('0'));
          writes.outputs();
        }
        writes.outputs(show('1'));
        if (when === 'while it runs') {
          clear();
          writes.outputs(show('2'));
        }
        writes.end('r1', 1);
        if (when === 'at its end') {
          clear();
        }
      }
      server.end('succeeded', { outputs: [show('1'), show('2')], clears });
      await settle(15_000);
      expect(note()).toBe('');
      expect(asked()).toBe(0);

      // That was about this run only.
      await run();
      server.end('succeeded', { outputs: [print('B')], execution_count: 2 });
      await settle(20_000);
      expect(note()).toMatch(/did not come to this page/);
    }
  );

  it('says nothing of what was cleared before the queue tells of a restart', async () => {
    await run();
    brings('r1', 1, print('old'));
    server.end('succeeded', { outputs: [print('old')] });
    await settle(15_000);
    server.restart();
    server.add([{ cell_id: 'A', code: 'code A' }]);
    server.end('succeeded', { outputs: [print('new')] });
    writes.run('r2', 1, print('new'));
    userClears();
    await settle(35_000);
    expect(queue.lastDelivered('A')?.request_id).toBe('r2');
    expect(note()).toBe('');
  });

  it('every page is told that a user put them in the cell', async () => {
    await run();
    server.end('succeeded', {
      outputs: [print('A')],
      document_updated: false
    });
    await settle(1000);
    expect(note()).toMatch(/kept on the server/);
    const { sharedModel } = panel.context.model;
    const last = queue.lastDelivered('A')!;
    expect(queue.isMissed(last)).toBe(true);
    setLastRun(sharedModel, 'A', 'r1');
    await settle(100);
    expect(note()).toBe('');
    expect(queue.isMissed(last)).toBe(false);
  });

  describe('tells where the outputs are', () => {
    const shown = async (...waits: number[]): Promise<string[]> => {
      const notes: string[] = [];
      for (const wait of waits) {
        await settle(wait);
        notes.push(note());
      }
      return notes;
    };

    it('on the server, when it could not write them', async () => {
      await run();
      server.end('succeeded', {
        outputs: [print('A')],
        document_updated: false
      });
      const notes = await shown(2000, 15_000);
      expect(notes).toEqual([notes[0], notes[0]]);
      expect(notes[0]).toMatch(/kept on the server, not in this.*Show$/);
    });

    it('nowhere, when they are not kept any more', async () => {
      await run();
      server.end('succeeded', { outputs: [print('A')] });
      await settle(2000);
      server.forget('r1');
      const notes = await shown(15_000);
      expect(notes[0]).toMatch(/did not come.*does not keep them any more\.$/);
    });

    it('it is not known, when the server does not say', async () => {
      await run();
      server.end('succeeded', {
        outputs: [print('A')],
        document_updated: null
      });
      const [text] = await shown(15_000);
      expect(text).toMatch(/did not come to this page.*Show$/);
      expect(text).not.toMatch(/Reload/);
    });
  });

  it('looks for a run although the queue still tells that it runs', async () => {
    await run();
    writes.start('r1');
    server.end('succeeded', { outputs: [print('A')] });
    // The queue cannot be had for long, and the results can.
    server.intercept = ({ path }) =>
      path.endsWith('/queue') ? 'lost' : undefined;
    await queue.review();
    await settle(20_000);
    expect(queue.lastDelivered('A')?.request_id).toBe('r1');
    server.intercept = null;
    await settle(45_000);
    expect(note()).toMatch(/did not come to this page/);
  });

  describe('of a run that another page asked for', () => {
    const elsewhere = (): void => {
      server.add([{ cell_id: 'A', code: 'code A' }]);
      server.end('succeeded', { outputs: [print('A')] });
    };

    it('says that it did not come, whatever the clock of the server does', async () => {
      server.setClockBack(3600);
      elsewhere();
      await settle(25_000);
      expect(queue.lastDelivered('A')?.request_id).toBe('r1');
      expect(note()).toMatch(/did not come to this page/);
    });

    it.each([false, null])(
      'says nothing when the server does not have it either (%s)',
      async has => {
        server.inDocument = () => has;
        elsewhere();
        await settle(40_000);
        expect(queue.lastDelivered('A')?.request_id).toBe('r1');
        expect(note()).toBe('');
      }
    );

    it('says it once the server can be asked', async () => {
      elsewhere();
      await settle(1000);
      await queue.review();
      server.intercept = ({ path }) =>
        path.endsWith('/results') ? 'lost' : undefined;
      await settle(20_000);
      expect(note()).toBe('');
      server.intercept = null;
      await settle(15_000);
      expect(note()).toMatch(/did not come to this page/);
    });

    it.each([
      ['once the server knows that it has it', null],
      ['once the document of the server has it', false]
    ])('says it %s', async (_, has) => {
      server.inDocument = () => has;
      elsewhere();
      await settle(22_000);
      expect(note()).toBe('');
      server.inDocument = () => true;
      await queue.review();
      await settle(30_000);
      expect(queue.isInDocument(queue.lastDelivered('A')!)).toBe(true);
      expect(note()).toMatch(/did not come to this page/);

      // Reloading the page does not help any more.
      server.inDocument = () => false;
      await queue.review();
      await settle(100);
      expect(note()).toBe('');
      expect(queue.isMissed(queue.lastDelivered('A')!)).toBe(false);
      server.inDocument = () => true;
      await queue.review();
      await settle(15_000);
      expect(note()).toMatch(/did not come to this page/);
    });

    it.each([
      ['has it no more', false, false, ''],
      ['is not open any more', null, false, ''],
      ['cannot be read', null, true, 'did not come to this page']
    ])(
      'follows when the document of the server %s',
      async (_, has, isUnread, expected) => {
        elsewhere();
        await settle(25_000);
        expect(note()).toMatch(/did not come to this page/);
        server.inDocument = () => has;
        server.isUnread = isUnread;
        await queue.review();
        await settle(100);
        expect(note() === '').toBe(expected === '');
        expect(note()).toContain(expected);
        await settle(22_000);
        expect(note()).toContain(expected);
        expect(queue.isMissed(queue.lastDelivered('A')!)).toBe(expected !== '');
        // It may be opened again.
        server.inDocument = () => true;
        server.isUnread = false;
        await queue.review();
        await settle(15_000);
        expect(note()).toMatch(/did not come to this page/);
      }
    );

    it('asks again when the server could not read its document', async () => {
      server.isUnread = true;
      elsewhere();
      await settle(40_000);
      expect(note()).toBe('');
      server.isUnread = false;
      await settle(30_000);
      expect(note()).toMatch(/did not come to this page/);
    });

    it('does not ask all the time when nobody can tell', async () => {
      server.inDocument = () => null;
      elsewhere();
      await settle(40_000);
      server.calls = [];
      await settle(120_000);
      const asked = server.calls.filter(({ path }) => /results$/.test(path));
      expect(asked).toEqual([]);
    });

    it('says nothing of one before the page was opened, however late it hears of it', async () => {
      panel.disposed.emit(undefined);
      queue.dispose();
      elsewhere();
      server.inDocument = () => false;
      await settle(2000);
      const go = hold(/results$/);
      await open(true);
      await settle(9000);
      go();
      await settle(30_000);
      expect(queue.lastDelivered('A')?.request_id).toBe('r1');
      expect(note()).toBe('');
    });
  });

  it('hears of a run that began and ended between two looks at the queue', async () => {
    await settle(5000);
    const [{ request_id }] = server.add([{ cell_id: 'A', code: 'code A' }]);
    server.end('succeeded', { outputs: [print('A')] });
    await settle(25_000);
    expect(note()).toMatch(/did not come to this page/);
    brings(request_id, 1, print('A'));
    await settle(100);
    expect(note()).toBe('');
  });

  it('does not copy the outputs each time that one is added', async () => {
    await run();
    writes.start('r1');
    const copies = jest.spyOn(shared, 'getOutputs');
    for (let i = 0; i < 100; i++) {
      shared.updateOutputs(i, i, [
        {
          output_type: 'display_data',
          data: { 'text/plain': `${i}` },
          metadata: {}
        }
      ]);
    }
    await settle(2000);
    expect(copies).not.toHaveBeenCalled();
    copies.mockRestore();
    expect(shared.getOutputs()).toHaveLength(100);
  });
});

describe('a notebook that is not shared', () => {
  beforeEach(() => open(false));

  it('compares the run of another page, whatever the clock of the server does', async () => {
    panel.disposed.emit(undefined);
    queue.dispose();
    await open(false, { outputs: [print('old')], count: 1 });
    server.setClockBack(3600);
    server.add([{ cell_id: 'A', code: 'code A' }]);
    server.end('succeeded', { outputs: [print('new')] });
    await settle(25_000);
    expect(shows()[0]).toBe('old');
    expect(note()).toMatch(/kept on the server/);
  });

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

  it('offers the outputs that were cleared while the result came', async () => {
    await run();
    const go = hold(RESULT);
    server.end('succeeded', {
      outputs: [print('A')],
      document_updated: false
    });
    await settle(1000);
    userClears();
    go();
    await settle(2000);
    expect(shows()).toEqual(['', null, 'idle']);
    expect(note()).toMatch(/kept on the server.*Show$/);
  });

  it('does not offer a run that it wrote after it found it', async () => {
    const [{ request_id }] = server.add([{ cell_id: 'A', code: 'code A' }]);
    queue.refresh();
    await settle(500);
    says([print('A')]);
    await settle(1000);
    server.end('succeeded', {
      outputs: [print('A')],
      document_updated: false
    });
    // The page finds it among the last results, looks at them again, and hears
    // only then that it ended.
    const lists: (() => void)[] = [];
    const ends: (() => void)[] = [];
    server.intercept = async (call: any, next) => {
      const reply = next();
      if (call.path.endsWith('/results')) {
        const held = call.query.length === 0 ? lists : ends;
        await new Promise<void>(resolve => held.push(resolve));
      }
      return reply;
    };
    const go = (held: (() => void)[]): void => held.splice(0).forEach(f => f());
    queue.refresh();
    await settle(100);
    expect(ends).toHaveLength(1);
    void queue.review();
    await settle(100);
    go(lists);
    await settle(100);
    expect(lists).toHaveLength(1);
    go(ends);
    await settle(500);
    expect(shows()).toEqual(['A', 1, 'idle']);
    userClears();
    server.intercept = null;
    go(lists);
    await settle(20_000);
    expect(queue.lastDelivered('A')?.request_id).toBe(request_id);
    expect(shows()).toEqual(['', null, 'idle']);
    expect(note()).toBe('');
  });

  it('a cell does not run any more when a later run of it is known', async () => {
    server.add([{ cell_id: 'A', code: 'code A' }]);
    queue.refresh();
    await settle(500);
    says([print('A')]);
    await settle(1000);
    expect(shows()[2]).toBe('running');
    // It ended, and another came and went, before the queue is looked at.
    const ended = { document_updated: false, outputs: [print('A')] };
    server.end('succeeded', ended);
    server.add([{ cell_id: 'A', code: 'code A' }]);
    server.end('succeeded', { ...ended, execution_count: 2 });
    await queue.review();
    await settle(20_000);
    expect(shows()[2]).toBe('idle');
    expect(note()).toBe(KEPT);
  });

  it('offers a run of another page that has the number of the one it shows', async () => {
    await run();
    server.end('succeeded', {
      outputs: [print('old')],
      document_updated: false
    });
    await settle(5000);
    expect(shows()).toEqual(['old', 1, 'idle']);
    expect(note()).toBe('');
    server.restart();
    await settle(15_000);
    server.add([{ cell_id: 'A', code: 'code A' }]);
    server.end('succeeded', {
      outputs: [print('new')],
      document_updated: false
    });
    await settle(35_000);
    const last = queue.lastDelivered('A')!;
    expect(last.request_id).toBe('r2');
    expect(shows()).toEqual(['old', 1, 'idle']);
    expect(note()).toBe(KEPT);
    // The panel lists it too.
    expect(queue.isMissed(last)).toBe(true);
    // The user puts it in the cell.
    shared.setOutputs([print('new')]);
    await settle(2000);
    expect(note()).toBe('');
    expect(queue.isMissed(last)).toBe(false);
  });

  it('says nothing of a lost run whose outputs it wrote', async () => {
    await run();
    server.end('lost', {
      outputs: [print('part')],
      execution_count: null,
      document_updated: false
    });
    await settle(2000);
    expect(shows()).toEqual(['part', null, 'idle']);
    expect(note()).not.toMatch(/kept on the server/);
  });

  it('says when its result is not kept, or cannot be read', async () => {
    let status = 410;
    server.intercept = ({ path }) =>
      RESULT.test(path)
        ? { status, body: { reason: 'any', message: '' } }
        : undefined;
    await run();
    server.end('succeeded', { outputs: [print('A')] });
    await settle(1000);
    // Nothing to show.
    expect(note()).toMatch(/does not keep them any more\.$/);

    status = 503;
    await run();
    server.end('succeeded', { outputs: [print('B')], execution_count: 2 });
    await settle(1000);
    expect(note()).toBe('');
    await settle(300_000);
    expect(note()).toMatch(/kept on the server.*Show$/);
    expect(shows()).toEqual(['', null, 'idle']);
  });

  it('a queue of before a restart does not clear what ran since', async () => {
    await run();
    // The page asks twice. The server answers the second one first, and that
    // answer comes last; it does not hear that another page restarts the kernel.
    const held: (() => void)[] = [];
    server.intercept = async ({ path }, next) => {
      if (!path.endsWith('/queue') || held.length === 2) {
        return next();
      }
      const isFirst = held.length === 0;
      const reply = isFirst ? null : next();
      await new Promise<void>(resolve => held.push(resolve));
      return reply ?? next();
    };
    const first = queue['_read']();
    const second = queue['_read']();
    await settle(0);
    expect(held).toHaveLength(2);
    server.restart();
    held[0]();
    await first;
    await run();
    server.end('succeeded', { outputs: [print('new')] });
    await settle(2000);
    expect(shows()).toEqual(['new', 1, 'idle']);
    const seen: string[] = [];
    shared.changed.connect(() => seen.push(shows().join()));
    held[1]();
    expect((await second).generation).toBe('g2');
    await settle(5000);
    expect(queue.queue!.generation).toBe('g2');
    expect(seen).toEqual([]);
  });

  it('an old answer that comes last changes nothing in the cells', async () => {
    await run();
    await settle(1000);
    const polls = jest.spyOn(queue as any, '_poll').mockResolvedValue(null);
    await settle(1000);
    // As above, and nothing else asks for the queue meanwhile.
    const held: (() => void)[] = [];
    server.intercept = async ({ path }, next) => {
      if (!path.endsWith('/queue')) {
        return next();
      }
      const reply = held.length === 0 ? null : next();
      await new Promise<void>(resolve => held.push(resolve));
      return reply ?? next();
    };
    const first = queue['_read']();
    const second = queue['_read']();
    await settle(0);
    server.restart();
    held[0]();
    expect((await first).generation).toBe('g2');
    await settle(1000);
    writes.run('r2', 1, print('new'));
    shared.executionState = 'idle';
    const changed = jest.fn();
    shared.changed.connect(changed);
    server.intercept = null;
    held[1]();
    await second;
    await settle(5000);
    expect(changed).not.toHaveBeenCalled();
    expect(shows()).toEqual(['new', 1, 'idle']);
    expect(queue.queue!.generation).toBe('g2');
    polls.mockRestore();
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

describe('when it is opened', () => {
  /** End what runs as the page looks at the last results, or before. */
  const endAt = (which: RegExp, extra: object, isAfter: boolean): void => {
    let isDone = false;
    server.intercept = ({ path }, next) => {
      const isIt = !isDone && which.test(path);
      const reply = isIt && isAfter ? next() : undefined;
      if (isIt) {
        isDone = true;
        if (server.active.length === 0) {
          server.add([{ cell_id: 'A', code: 'code A' }]);
        }
        server.end('succeeded', extra);
      }
      return reply ?? next();
    };
  };

  it.each([
    ['ran at the first look', true],
    ['came after the first look', false]
  ])(
    'a shared notebook says when a run did not come that %s',
    async (_, isListed) => {
      if (isListed) {
        server.add([{ cell_id: 'A', code: 'code A' }]);
      }
      endAt(/queue$/, { outputs: [print('A')] }, true);
      await open(true);
      await settle(35_000);
      expect(queue.lastDelivered('A')?.request_id).toBe('r1');
      expect(note()).toMatch(/did not come to this page. Reload.*Show$/);
      writes.start('r1');
      writes.outputs(print('A'));
      writes.end('r1', 1);
      await settle(100);
      expect(note()).toBe('');
    }
  );

  it.each([
    ['told of another kernel', false],
    ['was lost', true]
  ])(
    'a shared notebook says when a run did not come that ended after a restart (the first look %s)',
    async (_, isLost) => {
      let isDone = false;
      server.intercept = ({ path }, next) => {
        const reply = path.endsWith('/queue') && !isDone ? next() : undefined;
        if (reply) {
          // Before the page looks at the results for the first time.
          isDone = true;
          server.restart();
          server.add([{ cell_id: 'A', code: 'code A' }]);
          server.end('succeeded', { outputs: [print('A')] });
        }
        return isLost && reply ? 'lost' : reply;
      };
      await open(true);
      await settle(45_000);
      expect(queue.lastDelivered('A')?.request_id).toBe('r1');
      expect(note()).toMatch(/did not come to this page. Reload.*Show$/);
      writes.run('r1', 1, print('A'));
      await settle(100);
      expect(note()).toBe('');
    }
  );

  it('a shared notebook says nothing of what was cleared before', async () => {
    // Its room was made again from the file, which does not tell of the runs.
    server.inDocument = () => false;
    server.add([{ cell_id: 'A', code: 'code A' }]);
    server.end('succeeded', { outputs: [print('A')] });
    await settle(5000);
    await open(true);
    await settle(35_000);
    expect(queue.lastDelivered('A')?.request_id).toBe('r1');
    expect(note()).toBe('');
  });

  it.each([
    ['nothing when it has the outputs', 'new', ''],
    ['that they are kept when it has others', 'before', KEPT]
  ])('one that is not shared says %s', async (_, text, expected) => {
    server.add([{ cell_id: 'A', code: 'code A' }]);
    server.end('succeeded', {
      outputs: [print('new')],
      document_updated: false
    });
    await open(false, { outputs: [print(text)], count: 1 });
    await settle(5000);
    expect(shows()).toEqual([text, 1, 'idle']);
    expect(note()).toBe(expected);
  });
});
