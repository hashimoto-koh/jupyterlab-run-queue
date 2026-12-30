/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { NotebookQueue } from '../notebookQueue';
import {
  expiredOf,
  ICells,
  keptOf,
  notesOf,
  preview,
  rowsOf,
  summaryOf
} from '../panelRows';
import type { EditState } from '../queueEdits';

jest.mock('../resultDialog', () => ({ REMOVED: { too_old: 'too old' } }));

const request = (cell_id: string, state: string, excerpt = cell_id) => ({
  request_id: `r-${cell_id}`,
  cell_id,
  state,
  excerpt
});

const queueWith = (requests: object[], more: object = {}, queue: object = {}) =>
  ({
    unsent: 0,
    changing: 0,
    troubled: false,
    sending: [],
    lastRuns: [],
    expired: [],
    isMissed: () => false,
    queue: { other_execution_active: false, requests, ...queue },
    ...more
  }) as unknown as NotebookQueue;

const cellsWith = (
  ids: string[],
  edits: { [id: string]: EditState } = {},
  counts: { [id: string]: number } = {}
): ICells => ({
  indexOf: id => ids.indexOf(id),
  editState: id => edits[id] ?? null,
  executionCount: id => counts[id] ?? null
});

describe('the preview of a code', () => {
  it.each([
    ['\n  x = 1  \ny = 2', 'x = 1'],
    ['', '(empty cell)'],
    ['  \n\t', '(empty cell)'],
    ['<b>a</b>', '<b>a</b>'],
    ['é'.repeat(60), 'é'.repeat(60)],
    ['𝒳'.repeat(61), `${'𝒳'.repeat(59)}…`]
  ])('of %j', (source, text) => {
    expect(preview(source)).toBe(text);
  });
});

describe('the lines of the list', () => {
  it('say where each cell is now, what it does and its code', () => {
    const queue = queueWith(
      [
        request('A', 'waiting_input', 'input()'),
        request('B', 'queued'),
        request('gone', 'queued')
      ],
      { sending: [{ cell_id: 'C', code: 'c = 1' }] }
    );
    const rows = rowsOf(queue, cellsWith(['B', 'A', 'C'], { B: 'typing' }));
    expect(rows.map(r => `${r.where}, ${r.what}: ${r.code}`)).toEqual([
      'Cell 2, waits for your input: input()',
      'Cell 1, queued, edit not sent yet: B',
      'A cell that was deleted, queued: gone',
      'Cell 3, being sent: c = 1'
    ]);
    expect(rows.map(r => r.removable)).toEqual([null, 'r-B', 'r-gone', null]);
    expect(summaryOf(rows)).toBe(
      '1 waiting for input, 2 queued, 1 not accepted yet.'
    );
  });

  it('offer the code of the cell when what waits has another', () => {
    const queue = queueWith(
      ['A', 'B', 'C', 'D'].map(id => request(id, 'queued'))
    );
    const rows = rowsOf(
      queue,
      cellsWith(['A', 'B', 'C', 'D'], {
        A: 'applying',
        B: 'refused',
        C: 'differs'
      })
    );
    expect(rows.map(r => r.outdated)).toEqual([false, true, true, false]);
  });

  it('are none', () => {
    expect(summaryOf(rowsOf(queueWith([]), cellsWith([])))).toBe(
      'No cell is queued.'
    );
    const none = { queue: null, sending: [] } as unknown as NotebookQueue;
    expect(rowsOf(none, cellsWith([]))).toEqual([]);
  });
});

describe('the notes', () => {
  const running = [request('A', 'running')];
  it.each([
    [{ unsent: 1 }, false],
    [{ changing: 1 }, false],
    [{}, true]
  ])('ask to keep the page open: %j, %s', (more, pending) => {
    const [first] = notesOf(queueWith(running, more), pending);
    expect(first).toMatch(/^Keep this page open/);
  });

  it('say when the page can be closed, and what ends the cells', () => {
    const notes = notesOf(queueWith(running), false);
    expect(notes[0]).toMatch(/can be closed/);
    expect(notes[1]).toMatch(/^Restarting, changing or shutting down/);
    expect(notes).toHaveLength(2);
    expect(notesOf(queueWith([]), false)).toEqual([]);
  });

  it('say no more of another notebook than that something runs', () => {
    const notes = notesOf(
      queueWith([], {}, { other_execution_active: true }),
      false
    );
    expect(notes).toEqual(['The same kernel runs something else now.']);
  });

  it.each([
    [
      { seconds: 3600, busy: false, connected: false },
      'after 60 minutes without activity and without a page open. Its'
    ],
    [
      { seconds: 90, busy: true, connected: true },
      'after 90 s without activity, even while a cell runs. Its'
    ]
  ])('warn of a server that stops kernels: %j', (idle_shutdown, text) => {
    const [note] = notesOf(queueWith([], {}, { idle_shutdown }), false);
    expect(note).toContain(text);
  });
});

describe('the results', () => {
  const run = (cell_id: string, more: object) => ({
    ...request(cell_id, 'succeeded'),
    execution_count: 5,
    document_updated: true,
    save_problem: null,
    ...more
  });

  it('are listed when they are not in the notebook, or may be lost', () => {
    const queue = queueWith([], {
      lastRuns: [
        run('A', {}),
        run('B', { document_updated: false }),
        run('C', { document_updated: false }),
        // The number of that one is the same, and its outputs are not there.
        run('F', { document_updated: false }),
        run('gone', { document_updated: false }),
        run('D', { save_problem: 'low_space' }),
        run('E', { save_problem: 'write_failed' })
      ],
      expired: [
        {
          request_id: 'x',
          cell_id: 'A',
          reason: 'too_old',
          document_updated: false
        },
        { reason: 'too_old', document_updated: true },
        { reason: 'too_old', document_updated: null }
      ],
      isMissed: ({ cell_id }: any) => cell_id === 'F'
    });
    const cells = cellsWith(['A', 'B', 'C', 'D', 'E', 'F'], {}, { C: 5, F: 5 });
    const kept = keptOf(queue, cells);
    expect(kept.map(({ text }) => text)).toEqual([
      'Cell 2 has outputs that are not in the notebook.',
      'Cell 6 has outputs that are not in the notebook.',
      'A cell that was deleted has outputs that are not in the notebook.',
      'Cell 4 has a result that is lost when the server stops: the disk of the server is almost full.',
      'Cell 5 has a result that is lost when the server stops: it could not be written.',
      'Cell 1 had outputs that are gone: they were not in the notebook, and too old.'
    ]);
    expect(kept.map(({ result }) => result !== null)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false
    ]);
    expect(expiredOf(queue)).toEqual([
      '2 older results are not kept on the server any more: too old.'
    ]);
  });
});
