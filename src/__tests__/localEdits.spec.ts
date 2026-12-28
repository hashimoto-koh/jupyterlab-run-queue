/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { LoroNotebook } from '@datalayer/nbmodel/jupyter';
import type { ISharedNotebook } from '@jupyter/ydoc';
import { YNotebook } from '@jupyter/ydoc';
import * as Y from 'yjs';
import { ILocalEdit, LocalEdits } from '../localEdits';

type Pages = { mine: ISharedNotebook; other: ISharedNotebook };

/** Two pages of one notebook; what one does is in the other at once. */
const pages: { [backend: string]: () => Pages } = {
  loro: () => {
    const [mine, other] = [new LoroNotebook(), new LoroNotebook()];
    mine.doc.subscribeLocalUpdates(bytes => void other.doc.import(bytes));
    other.doc.subscribeLocalUpdates(bytes => void mine.doc.import(bytes));
    return { mine, other };
  },
  yjs: () => {
    const [mine, other] = [new YNotebook(), new YNotebook()];
    for (const [from, to] of [
      [mine, other],
      [other, mine]
    ]) {
      from.ydoc.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin !== 'sync') {
          Y.applyUpdate(to.ydoc as any, update, 'sync');
        }
      });
    }
    return { mine, other };
  }
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
};

describe.each(Object.keys(pages))('what this page changes (%s)', backend => {
  let mine: ISharedNotebook;
  let other: ISharedNotebook;
  let local: LocalEdits;
  let told: ILocalEdit[];

  const cell = (id: string) => ({ id, cell_type: 'code' as const, source: id });
  const ids = (): string[] => mine.cells.map(c => c.getId());

  /** What it was told, once `change` is made. */
  const after = async (change: () => void): Promise<ILocalEdit[]> => {
    told.length = 0;
    change();
    await settle();
    return [...told];
  };

  beforeEach(async () => {
    // Yjs says that cells are read before they are in the document.
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    ({ mine, other } = pages[backend]());
    mine.insertCells(0, [cell('A'), cell('B'), cell('C')]);
    await settle();
    mine.clearUndoHistory();
    local = new LocalEdits(mine);
    told = [];
    local.changed.connect((_, change) => told.push(change));
  });

  afterEach(() => {
    local.dispose();
    mine.dispose();
    other.dispose();
    jest.restoreAllMocks();
  });

  it('is an edit when the source of a cell changes here', async () => {
    expect(await after(() => mine.cells[1].setSource('new'))).toEqual([
      { edited: ['B'], removed: [] }
    ]);
  });

  it('is nothing when another page does it', async () => {
    const changes = await after(() => {
      other.cells[1].setSource('new');
      other.deleteCell(0);
      other.insertCell(0, cell('D'));
    });
    expect(ids()).toEqual(['D', 'B', 'C']);
    expect(mine.cells[1].getSource()).toBe('new');
    expect(changes).toEqual([]);
  });

  it('tells the change of this page from one of another at the same time', async () => {
    const changes = await after(() => {
      other.cells[2].setSource('theirs');
      mine.cells[0].setSource('mine');
    });
    expect(changes).toEqual([{ edited: ['A'], removed: [] }]);
  });

  it('is not an edit when outputs or metadata change', async () => {
    const changes = await after(() => {
      const code = mine.cells[1] as any;
      code.setOutputs([{ output_type: 'stream', name: 'stdout', text: 'x' }]);
      code.setMetadata('tags', ['a']);
      code.execution_count = 3;
    });
    expect(changes).toEqual([]);
  });

  it('is a removal when a cell is deleted', async () => {
    expect(await after(() => mine.deleteCell(1))).toEqual([
      { edited: [], removed: ['B'] }
    ]);
  });

  it('is nothing when a cell is moved', async () => {
    const changes = await after(() => mine.moveCell(0, 2));
    expect(ids()).toEqual(['B', 'C', 'A']);
    expect(changes).toEqual([]);
    // The cell that moved is still followed.
    expect(await after(() => mine.cells[2].setSource('new'))).toEqual([
      { edited: ['A'], removed: [] }
    ]);
  });

  it('is a removal when a cell is made Markdown, and not when it is code again', async () => {
    const convert = (cell_type: 'markdown' | 'code') => () =>
      mine.transact(() => {
        mine.deleteCell(1);
        mine.insertCell(1, { id: 'B', cell_type, source: 'B', metadata: {} });
      });
    expect(await after(convert('markdown'))).toEqual([
      { edited: [], removed: ['B'] }
    ]);
    expect(await after(convert('code'))).toEqual([]);
  });

  it('is a removal of the cell that is split', async () => {
    const changes = await after(() =>
      mine.transact(() => {
        mine.insertCells(1, [{ cell_type: 'code', source: 'first' }]);
        mine.cells.find(c => c.getId() === 'B')!.setSource('last');
      })
    );
    expect(ids()).toHaveLength(4);
    expect(changes).toEqual([{ edited: [], removed: ['B'] }]);
  });

  it('is a removal of the cells that are merged', async () => {
    const changes = await after(() =>
      mine.transact(() => {
        mine.deleteCell(0);
        mine.insertCell(0, { cell_type: 'code', source: 'A\nB' });
        mine.deleteCell(1);
      })
    );
    expect(changes).toEqual([{ edited: [], removed: ['A', 'B'] }]);
  });

  it('is nothing new when a deletion is undone, and one when it is redone', async () => {
    mine.deleteCell(1);
    await settle();
    expect(await after(() => mine.undo())).toEqual([]);
    expect(ids()).toContain('B');
    expect(await after(() => mine.redo())).toEqual([
      { edited: [], removed: ['B'] }
    ]);
  });

  it('stops', async () => {
    local.dispose();
    expect(await after(() => mine.deleteCell(1))).toEqual([]);
  });
});
