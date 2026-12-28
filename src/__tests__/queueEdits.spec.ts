/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { LoroNotebook } from '@datalayer/nbmodel/jupyter';
import { LocalEdits } from '../localEdits';
import { ChangeOutcome, NotebookQueue } from '../notebookQueue';
import { IChangeTold, QueueEdits } from '../queueEdits';
import { KernelSubmissionQueue } from '../submissionQueue';
import { FakeServer, fakeSession, settle } from './fakeServer';

let server: FakeServer;
let notebook: LoroNotebook;
let queue: NotebookQueue;
let edits: QueueEdits;
let told: IChangeTold[];

const cellOf = (id: string) => notebook.cells.find(c => c.getId() === id)!;

/** Run cells with the code they have. */
function run(...ids: string[]): void {
  queue.submit(
    ids.map(id => ({
      cell_id: id,
      code: cellOf(id).getSource(),
      tags: [],
      record_timing: false
    })),
    queue.gesture()
  );
}

beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
  server = new FakeServer();
  notebook = new LoroNotebook();
  notebook.insertCells(
    0,
    ['A', 'B', 'C'].map(id => ({ id, cell_type: 'code', source: `code ${id}` }))
  );
  notebook.setState('document_id', 'doc-1');
  notebook.clearUndoHistory();
  queue = new NotebookQueue(
    { collaborative: true, sharedModel: notebook } as any,
    fakeSession(),
    server.settings,
    new KernelSubmissionQueue()
  );
  edits = new QueueEdits(queue, notebook, new LocalEdits(notebook));
  told = [];
  edits.told.connect((_, change) => told.push(change));
  await settle(200);
  run('A', 'B', 'C');
  await settle(300);
  expect(server.waiting()).toEqual(['B: code B', 'C: code C']);
});

afterEach(() => {
  edits.dispose();
  queue.dispose();
  notebook.dispose();
  jest.useRealTimers();
});

describe('an edit of a cell that waits', () => {
  it('is sent once, when the typing stops', async () => {
    for (const source of ['n', 'ne', 'new']) {
      cellOf('B').setSource(source);
      await settle(300);
      expect(edits.stateOf(cellOf('B'))).toBe('typing');
    }
    expect(edits.pending).toBe(true);
    expect(server.changes()).toEqual([]);
    await settle(1000);

    expect(server.changes()).toEqual(['PATCH queued']);
    expect(server.waiting()).toEqual(['B: new', 'C: code C']);
    expect(edits.stateOf(cellOf('B'))).toBeNull();
    expect(edits.pending).toBe(false);
  });

  it('is sent at once when the editor loses the focus', async () => {
    const node = document.createElement('div');
    node.innerHTML = '<div class="cm-editor"><i></i><b></b></div><u></u>';
    const [inside, sibling, outside] = ['i', 'b', 'u'].map(
      tag => node.querySelector(tag)!
    );
    const leave = (relatedTarget: Element) =>
      inside.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget })
      );
    edits.watch(node);
    cellOf('B').setSource('new');
    await settle(0);
    leave(sibling);
    await settle(100);
    expect(server.changes()).toEqual([]);
    leave(outside);
    await settle(100);
    expect(server.waiting()).toContain('B: new');
  });

  it('is not finished while an input method composes', async () => {
    const node = document.createElement('div');
    edits.watch(node);
    node.dispatchEvent(new Event('compositionstart'));
    cellOf('B').setSource('x = "に"');
    await settle(3000);
    expect(server.changes()).toEqual([]);
    cellOf('B').setSource('x = "日本"');
    node.dispatchEvent(new Event('compositionend'));
    await settle(1000);
    expect(server.changes()).toEqual(['PATCH queued']);
    expect(server.waiting()).toContain('B: x = "日本"');
  });

  it('is not sent for a cell that runs, or does not wait', async () => {
    cellOf('A').setSource('other');
    await settle(2000);
    expect(server.changes()).toEqual([]);
    expect(edits.stateOf(cellOf('A'))).toBeNull();
    expect(edits.pending).toBe(false);
  });

  it('is not sent when the code is again the one that waits', async () => {
    cellOf('B').setSource('new');
    cellOf('B').setSource('code B');
    await settle(2000);
    expect(server.changes()).toEqual([]);
  });

  it('goes to every request of the cell, also those asked for next', async () => {
    cellOf('B').setSource('new');
    await settle(0);
    // Before the pause is over.
    run('B');
    await settle(1000);
    expect(server.waiting()).toEqual(['B: new', 'C: code C', 'B: new']);
    expect(server.changes()).toEqual(['PATCH queued']);
    const order = server.calls
      .map(({ method }) => method)
      .filter(m => m !== 'GET');
    expect(order).toEqual(['POST', 'PATCH', 'POST']);
  });

  it('finds a cell that another page queued a moment ago', async () => {
    server.end('succeeded');
    server.end('succeeded');
    server.end('succeeded');
    // At rest, the queue is read every few seconds.
    await settle(20_000);
    await queue.client().then(client =>
      client.submit('k1', 'g1', 'e1.other-page', [
        { cell_id: 'C', code: 'c', tags: [], record_timing: false },
        { cell_id: 'B', code: 'code B', tags: [], record_timing: false }
      ])
    );
    cellOf('B').setSource('new');
    await settle(900);
    expect(server.waiting()).toEqual(['B: new']);
  });

  it('runs as it was when the kernel takes the cell first', async () => {
    server.intercept = ({ method }) => {
      if (method === 'PATCH') {
        server.intercept = null;
        server.end('succeeded');
      }
      return undefined;
    };
    cellOf('B').setSource('new');
    await settle(2000);
    expect(server.active[0]).toMatchObject({
      state: 'running',
      excerpt: 'code B'
    });
    expect(server.changes()).toEqual(['PATCH queued']);
    expect(edits.stateOf(cellOf('B'))).toBeNull();
    expect(told.map(({ outcome }) => outcome)).toEqual([{ requests: [] }]);
  });

  it('is made anew when another page changed the queue', async () => {
    server.intercept = ({ method }) => {
      if (method === 'PATCH') {
        server.intercept = null;
        server.edit('B', 'theirs');
      }
      return undefined;
    };
    cellOf('B').setSource('new');
    await settle(2000);
    expect(server.changes()).toEqual(['PATCH queued', 'PATCH queued']);
    expect(server.waiting()).toContain('B: new');
  });

  it('is not made when the cell is left empty', async () => {
    cellOf('B').setSource('');
    await settle(2000);
    expect(server.waiting()).toContain('B: code B');
    expect(edits.stateOf(cellOf('B'))).toBe('refused');
    cellOf('B').setSource('rewritten');
    await settle(2000);
    expect(server.waiting()).toContain('B: rewritten');
    expect(edits.stateOf(cellOf('B'))).toBeNull();
  });

  it('that is refused is said, and can be tried again', async () => {
    server.intercept = ({ method }) =>
      method === 'PATCH'
        ? { status: 429, body: { reason: 'queue_full', retry_after: 5 } }
        : undefined;
    cellOf('B').setSource('new');
    await settle(2000);
    expect(edits.stateOf(cellOf('B'))).toBe('refused');
    expect(told[0].outcome).toMatchObject({
      reason: 'limit',
      error: { retryAfter: 5 }
    });
    server.intercept = null;
    edits.apply(['B']);
    expect(edits.stateOf(cellOf('B'))).toBe('applying');
    await settle(1000);
    expect(server.waiting()).toContain('B: new');
    expect(edits.stateOf(cellOf('B'))).toBeNull();
  });

  it('of another page is not sent, but shown when it does not come', async () => {
    const other = new LoroNotebook();
    other.doc.import(notebook.doc.export({ mode: 'snapshot' }));
    const from = other.doc.version();
    other.cells.find(c => c.getId() === 'B')!.setSource('theirs');
    notebook.doc.import(other.doc.export({ mode: 'update', from }));
    await settle(1000);
    expect(cellOf('B').getSource()).toBe('theirs');
    expect(edits.stateOf(cellOf('B'))).toBeNull();
    await settle(2000);
    expect(edits.stateOf(cellOf('B'))).toBe('differs');
    expect(edits.pending).toBe(false);
    expect(server.changes()).toEqual([]);
    edits.apply(['B']);
    await settle(1000);
    expect(server.waiting()).toContain('B: theirs');
  });
});

describe('a cell that goes', () => {
  it('is taken out of the queue, and does not come back with an undo', async () => {
    run('B');
    await settle(300);
    notebook.deleteCell(1);
    await settle(1000);
    expect(server.waiting()).toEqual(['C: code C']);
    expect(server.changes()).toEqual(['POST remove']);
    expect((told[0].outcome as any).requests).toHaveLength(2);
    notebook.undo();
    await settle(3000);
    expect(cellOf('B')).toBeDefined();
    expect(server.waiting()).toEqual(['C: code C']);
    expect(server.changes()).toHaveLength(1);
  });

  it('does not take out what is asked for once it is back', async () => {
    notebook.deleteCell(1);
    await settle(0);
    notebook.undo();
    run('B');
    await settle(1000);
    expect(server.waiting()).toEqual(['C: code C', 'B: code B']);
  });

  it('stays in the queue when it only moves', async () => {
    notebook.moveCell(1, 0);
    await settle(3000);
    expect(server.waiting()).toEqual(['B: code B', 'C: code C']);
    expect(server.changes()).toEqual([]);
  });

  it('is taken out once when the answer is lost', async () => {
    let lost = 0;
    server.intercept = ({ path }, next) => {
      if (path.endsWith('/remove') && lost++ < 1) {
        next();
        return 'lost';
      }
      return undefined;
    };
    notebook.deleteCell(1);
    await settle(200);
    expect(queue.changing).toBe(1);
    expect(queue.troubled).toBe(true);
    await settle(3000);
    const sent = server.calls.filter(({ path }) => path.endsWith('/remove'));
    expect(sent.map(({ body }) => body.operation_id)).toEqual([
      sent[0].body.operation_id,
      sent[0].body.operation_id
    ]);
    expect(told).toHaveLength(1);
    expect((told[0].outcome as any).requests).toHaveLength(1);
    expect(queue.troubled).toBe(false);
  });
});

describe('a change the user asks for', () => {
  const outcomeOf = async (
    change: Promise<ChangeOutcome>
  ): Promise<ChangeOutcome | undefined> => {
    let outcome: ChangeOutcome | undefined;
    void change.then(value => (outcome = value));
    await settle(3000);
    return outcome;
  };

  it('a stop takes out what waits, and leaves what runs and comes next', async () => {
    const stop = outcomeOf(queue.stopAfterCurrent());
    run('B');
    expect(await stop).toEqual({ requests: ['r2', 'r3'] });
    expect(server.active.map(r => [r.cell_id, r.state])).toEqual([
      ['A', 'running'],
      ['B', 'queued']
    ]);
  });

  it('a stop is made after the cells it was asked after, and once', async () => {
    let posts = 0;
    server.intercept = ({ path }, next) => {
      if (/batches$|current$/.test(path) && posts++ % 2 === 0) {
        next();
        return 'lost';
      }
      return undefined;
    };
    run('B');
    expect(await outcomeOf(queue.stopAfterCurrent())).toEqual({
      requests: ['r2', 'r3', 'r4']
    });
    expect(server.waiting()).toEqual([]);
  });

  it('a stop is made even if the cells before it were refused', async () => {
    server.intercept = ({ path }) =>
      path.endsWith('/batches')
        ? { status: 429, body: { reason: 'queue_full', retry_after: 5 } }
        : undefined;
    run('B');
    const stop = queue.stopAfterCurrent();
    run('C');
    expect(await outcomeOf(stop)).toEqual({ requests: ['r2', 'r3'] });
    expect(server.active).toHaveLength(1);
  });

  it('one that started is not taken out', async () => {
    expect(await outcomeOf(queue.remove('r1'))).toEqual({ reason: 'started' });
    expect(await outcomeOf(queue.remove('r2'))).toEqual({ requests: ['r2'] });
    expect(server.active[0].state).toBe('running');
    expect(server.waiting()).toEqual(['C: code C']);
  });

  it('is not made on a kernel that was restarted', async () => {
    server.restart();
    expect(await outcomeOf(queue.stopAfterCurrent())).toEqual({
      reason: 'restarted'
    });
    expect(server.changes()).toEqual([]);
  });

  it('is given up when nobody can tell if it was made', async () => {
    server.intercept = ({ path }) =>
      path.endsWith('current') ? 'lost' : undefined;
    const stop = outcomeOf(queue.stopAfterCurrent());
    await settle(200);
    server.epoch = 'e2';
    server.intercept = null;
    expect(await stop).toMatchObject({ reason: 'unconfirmed' });
    expect(server.waiting()).toHaveLength(2);
  });
});

it('soon sees that what else the kernel ran is over', async () => {
  server.end('succeeded');
  server.end('succeeded');
  server.end('succeeded');
  server.otherActive = true;
  await settle(10_000);
  expect(queue.queue?.other_execution_active).toBe(true);
  server.otherActive = false;
  await settle(1500);
  expect(queue.queue?.other_execution_active).toBe(false);
});
