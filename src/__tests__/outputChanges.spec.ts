/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

/*
 * What JupyterLab makes of the changes of a shared notebook, with its own model
 * of a cell: a page that was not connected gets all it missed as one change.
 */

import { LoroNotebook } from '@datalayer/nbmodel/jupyter';
import { ISharedCodeCell, YNotebook } from '@jupyter/ydoc';
import * as Y from 'yjs';
import { correctLoroChanges } from '../loro/cellChanges';
import { followOutputUpdates } from '../loro/outputUpdates';
import { correctCellChanges, tellRemovedFirst } from '../outputChanges';
import { fakeCell } from './fakeNotebook';

const stream = (text: string, name = 'stdout'): any => ({
  output_type: 'stream',
  name,
  text
});
const display = (text: string): any => ({
  output_type: 'display_data',
  data: { 'text/plain': text },
  metadata: {}
});
const CODE: any = {
  id: 'A',
  cell_type: 'code',
  source: 'x',
  metadata: {},
  outputs: []
};

interface IPair {
  server: ISharedCodeCell;
  page: ISharedCodeCell;
  /** Give the page all that the server did since, as one change. */
  sync: () => Promise<void>;
}

const later = (): Promise<void> => new Promise(done => setTimeout(done, 1));

function yjs(): IPair {
  const server = new YNotebook({ disableDocumentWideUndoRedo: true });
  const page = new YNotebook({ disableDocumentWideUndoRedo: true });
  correctCellChanges(page);
  server.insertCells(0, [CODE]);
  const sync = async (): Promise<void> => {
    const known = Y.encodeStateVector(page.ydoc);
    Y.applyUpdate(page.ydoc, Y.encodeStateAsUpdate(server.ydoc, known));
  };
  void sync();
  return {
    server: server.cells[0] as ISharedCodeCell,
    page: page.cells[0] as ISharedCodeCell,
    sync
  };
}

function loro(): IPair {
  const server = new LoroNotebook();
  const page = new LoroNotebook();
  followOutputUpdates(page);
  correctLoroChanges(page);
  server.insertCells(0, [CODE]);
  const sync = async (): Promise<void> => {
    server.doc.commit();
    const from = page.doc.version();
    page.doc.import(server.doc.export({ mode: 'update', from }));
    await later();
  };
  void sync();
  return {
    server: server.cells[0] as unknown as ISharedCodeCell,
    page: page.cells[0] as unknown as ISharedCodeCell,
    sync
  };
}

const CASES: [string, any[], any[]][] = [
  ['a stream by another', [stream('one\n')], [stream('two\n')]],
  ['a stream by the same', [stream('one\n')], [stream('one\n')]],
  ['all by a stream', [display('a'), stream('one\n')], [stream('two\n')]],
  [
    'a stream by a stream and more',
    [stream('one\n')],
    [stream('two\n'), display('a')]
  ],
  [
    'a stream by more and a stream',
    [stream('one\n')],
    [display('a'), stream('two\n')]
  ],
  [
    'a stream by one of another name',
    [stream('one\n', 'stderr')],
    [stream('two\n')]
  ],
  ['a display by another', [display('a')], [display('b')]],
  ['a stream by nothing', [stream('one\n')], []]
];

describe.each([
  ['Yjs', yjs],
  ['Loro', loro]
])('with %s', (_name, open) => {
  let warned: jest.SpyInstance;
  beforeEach(() => {
    warned = jest.spyOn(console, 'warn').mockReturnValue();
  });
  afterEach(() => warned.mockRestore());

  it.each(CASES)(
    'replaces %s, on the page and in the notebook',
    async (_, before, after) => {
      const { server, page, sync } = open();
      await later();
      const { outputs } = fakeCell(page).model;
      server.setOutputs(before);
      await sync();
      expect(outputs.toJSON()).toEqual(before);

      server.setOutputs([]);
      after.forEach((output, i) => server.updateOutputs(i, i, [output]));
      await sync();

      expect(outputs.toJSON()).toEqual(after);
      // JupyterLab does not write anything there on its own.
      expect(page.getOutputs()).toEqual(after);
    }
  );

  it.each(CASES)(
    'replaces %s, when the page does it',
    async (_, before, after) => {
      const { page } = open();
      await later();
      const { outputs } = fakeCell(page).model;
      page.setOutputs(before);
      page.setOutputs(after);
      await later();
      expect(outputs.toJSON()).toEqual(after);
      expect(page.getOutputs()).toEqual(after);
    }
  );

  it.each<[string, any[], any[], [number, number, any[]][]]>([
    ['one', [display('a')], [display('0')], [[0, 0, [display('0')]]]],
    [
      'two, with one between them,',
      [display('a'), display('b')],
      [display('0'), display('a'), display('1')],
      [
        [0, 0, [display('0')]],
        [2, 2, [display('1')]]
      ]
    ],
    [
      'one in place of another',
      [display('a'), display('b'), stream('c\n')],
      [display('a'), display('0'), stream('c\n')],
      [[1, 2, [display('0')]]]
    ],
    [
      'a stream',
      [display('a'), display('b')],
      [stream('0\n'), display('a')],
      [[0, 0, [stream('0\n')]]]
    ]
  ])(
    'shows %s that comes before others there',
    async (_, before, first, updates) => {
      const { server, page, sync } = open();
      await later();
      const { outputs } = fakeCell(page).model;
      server.setOutputs(before);
      await sync();
      for (const [start, end, added] of updates) {
        server.updateOutputs(start, end, added);
      }
      await sync();
      const all = server.getOutputs();
      expect(all.slice(0, first.length)).toEqual(first);
      expect(outputs.toJSON()).toEqual(all);
      // What goes then is the right one.
      server.updateOutputs(0, 1, []);
      await sync();
      expect(outputs.toJSON()).toEqual(all.slice(1));
      expect(page.getOutputs()).toEqual(all.slice(1));
    }
  );

  it.each<[string, any[], boolean]>([
    ['last', [display('a'), stream('1\n')], false],
    ['last, as another output comes', [display('a'), stream('1\n')], true],
    ['before a display', [stream('1\n'), display('a')], false],
    [
      'before a display, as another output comes',
      [stream('1\n'), display('a')],
      true
    ],
    ['before another stream', [stream('1\n'), stream('e\n', 'stderr')], false]
  ])('shows what a stream gets that is %s', async (_, before, isMore) => {
    const { server, page, sync } = open();
    await later();
    const { outputs } = fakeCell(page).model;
    const failed = jest.spyOn(console, 'error').mockReturnValue();
    server.setOutputs(before);
    await sync();
    const place = before.findIndex(({ text }) => text);
    (server as any).appendStreamOutput(place, '2\n');
    if (isMore) {
      server.updateOutputs(2, 2, [display('b')]);
    }
    await sync();
    const all = server.getOutputs() as any[];
    expect(all[place].text).toBe('1\n2\n');
    expect(outputs.toJSON()).toEqual(all);
    expect(page.getOutputs()).toEqual(all);
    expect(failed).not.toHaveBeenCalled();
    failed.mockRestore();
  });

  it.each<[string, any[], (server: any) => void]>([
    [
      'the first goes',
      [stream('old\n'), stream('new\n')],
      server => server.updateOutputs(0, 1, [])
    ],
    [
      'the last goes',
      [stream('old\n'), stream('new\n')],
      server => server.updateOutputs(1, 2, [])
    ],
    [
      'both go, and what is around them stays',
      [display('a'), stream('1\n'), stream('2\n'), display('b')],
      server => server.updateOutputs(1, 3, [])
    ],
    [
      'one goes that comes later',
      [stream('1\n'), stream('2\n'), display('a'), display('b')],
      server => server.updateOutputs(3, 4, [])
    ],
    [
      'one is replaced that comes later',
      [stream('1\n'), stream('2\n'), display('a'), display('b')],
      server => server.updateOutputs(2, 3, [display('0')])
    ],
    [
      'the last is replaced',
      [display('a'), stream('1\n'), stream('2\n')],
      server => server.updateOutputs(2, 3, [display('0')])
    ],
    [
      'a stream gets more that comes later',
      [stream('1\n'), stream('2\n'), stream('e\n', 'stderr'), display('a')],
      server => server.appendStreamOutput(2, 'f\n')
    ],
    [
      'the first gets more',
      [stream('1\n'), stream('2\n')],
      server => server.appendStreamOutput(0, '0\n')
    ],
    [
      'another comes at the end',
      [stream('1\n'), stream('2\n'), display('a')],
      server => server.updateOutputs(3, 3, [stream('3\n')])
    ],
    [
      'the last is replaced by another of its name',
      [display('a'), stream('1\n'), display('b')],
      server => {
        server.updateOutputs(1, 3, [stream('2\n')]);
        server.updateOutputs(1, 2, []);
        server.updateOutputs(1, 1, [stream('3\n')]);
      }
    ],
    [
      'a display before the last stream changes',
      [display('a'), stream('1\n'), display('b'), stream('2\n')],
      server => server.updateOutputs(2, 3, [display('0')])
    ],
    [
      'what was between them goes',
      [stream('1\n'), display('a'), stream('2\n'), display('b')],
      server => {
        server.updateOutputs(1, 2, []);
        server.updateOutputs(2, 3, []);
      }
    ]
  ])(
    'shows two streams of one name in a row as one, also when %s',
    async (_, before, change) => {
      const { server, page, sync } = open();
      await later();
      const { outputs } = fakeCell(page).model;
      // As JupyterLab makes them one, and as few as they can be.
      const joined = (all: any[]): string[] =>
        all.reduce<string[]>((texts, { name, text, data }, i) => {
          if (name && name === all[i - 1]?.name) {
            texts.push(texts.pop() + text);
          } else {
            texts.push(name ? `${name} ${text}` : data['text/plain']);
          }
          return texts;
        }, []);
      server.setOutputs([]);
      before.forEach((output, i) => server.updateOutputs(i, i, [output]));
      await sync();
      expect(joined(outputs.toJSON())).toEqual(joined(before));
      expect(page.getOutputs()).toEqual(before);
      const failed = jest.spyOn(console, 'error').mockReturnValue();
      change(server);
      await sync();
      expect(failed).not.toHaveBeenCalled();
      failed.mockRestore();
      const all = server.getOutputs();
      expect(joined(outputs.toJSON())).toEqual(joined(all));
      expect(page.getOutputs()).toEqual(all);
    }
  );

  it('shows the outputs of a cell that the page cleared at the same time', async () => {
    // Either of them may win.
    for (let i = 0; i < 20; i++) {
      const { server, page, sync } = open();
      await later();
      const { outputs } = fakeCell(page).model;
      server.execution_count = 1;
      await sync();

      page.execution_count = null;
      server.execution_count = 2;
      server.setOutputs([stream('two\n')]);
      await sync();

      expect(outputs.toJSON()).toEqual([stream('two\n')]);
    }
  });
});

describe('the events of Yjs', () => {
  /** A cell of which the number is set twice at once, and the other one wins. */
  function collide(): { seen: any[]; keys: (string | null)[] } {
    for (;;) {
      const server = new YNotebook({ disableDocumentWideUndoRedo: true });
      const page = new YNotebook({ disableDocumentWideUndoRedo: true });
      correctCellChanges(page);
      server.insertCells(0, [CODE]);
      Y.applyUpdate(page.ydoc, Y.encodeStateAsUpdate(server.ydoc));
      const seen: any[] = [];
      const keys: (string | null)[] = [];
      const cell = page.cells[0] as any;
      // After the cell, as another extension would.
      cell.ymodel.observeDeep((events: any[]) =>
        events.forEach(({ keysChanged }) => keys.push(...(keysChanged ?? [])))
      );
      cell.changed.connect((_: unknown, change: any) => seen.push(change));
      cell.execution_count = 7;
      seen.length = keys.length = 0;
      const other = server.cells[0] as any;
      other.execution_count = 2;
      other.setMetadata('tags', ['x']);
      other.setOutputs([display('two')]);
      Y.applyUpdate(page.ydoc, Y.encodeStateAsUpdate(server.ydoc));
      if (cell.execution_count === 7) {
        return { seen, keys };
      }
    }
  }

  it('reach the others as they were', () => {
    const { seen, keys } = collide();
    expect(keys).toContain('execution_count');
    expect(keys).toContain('tags');
    // JupyterLab is told once, of what changed.
    expect(seen).toHaveLength(1);
    expect(seen[0].outputsChange).toBeDefined();
    expect(seen[0].metadataChange).toBeDefined();
    expect(seen[0].executionCountChange).toBeUndefined();
  });

  it('are told once and in order for a cell that was deleted and is back', () => {
    const notebook = new YNotebook({ disableDocumentWideUndoRedo: false });
    // As for two views of the notebook.
    correctCellChanges(notebook);
    correctCellChanges(notebook);
    notebook.insertCells(0, [CODE, { ...CODE, id: 'B' }]);
    notebook.clearUndoHistory();
    notebook.deleteCell(0);
    notebook.undo();
    const cell = notebook.cells[0] as ISharedCodeCell;
    expect(cell.getId()).toBe('A');
    const { outputs } = fakeCell(cell).model;
    const seen: any[] = [];
    cell.changed.connect((_, change) => seen.push(change));
    cell.setOutputs([stream('one\n')]);
    cell.setOutputs([stream('two\n')]);
    expect(seen).toHaveLength(2);
    expect(outputs.toJSON()).toEqual([stream('two\n')]);
    notebook.redo();
    expect(notebook.cells.map(({ id }) => id)).toEqual(['B']);
  });
});

it('tells what is removed first at each place, and nothing else otherwise', () => {
  const change: any = {
    outputsChange: [
      { insert: ['a'] },
      { delete: 1 },
      { retain: 2 },
      { insert: ['b'] },
      { insert: ['c'] },
      { delete: 3 }
    ]
  };
  tellRemovedFirst(change);
  expect(change.outputsChange).toEqual([
    { delete: 1 },
    { insert: ['a'] },
    { retain: 2 },
    { delete: 3 },
    { insert: ['b'] },
    { insert: ['c'] }
  ]);
  const other: any = { executionCountChange: { newValue: 1 } };
  tellRemovedFirst(other);
  expect(other).toEqual({ executionCountChange: { newValue: 1 } });
});
