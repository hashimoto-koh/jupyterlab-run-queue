/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { LoroNotebook } from '@datalayer/nbmodel/jupyter';
import type { CellChange } from '@jupyter/ydoc';
import type { Signal } from '@lumino/signaling';

/**
 * Show the outputs that the server changes in place, as `update_display` does.
 *
 * `@datalayer/nbmodel` (as of 2.1.1) tells JupyterLab of the outputs that are
 * added or removed, and of a stream that grows: a display that is updated was
 * right in the notebook, and old on the page until it was loaded again.
 *
 * JupyterLab always puts an output at the end, so that what follows the one
 * that changed is told again too.
 */
export function followOutputUpdates(notebook: LoroNotebook): void {
  // The first output to tell again, by cell.
  const updated = new Map<string, number>();

  const tell = (): void => {
    const cells = new Map(notebook.cells.map(cell => [cell.treeId, cell]));
    for (const [treeId, index] of updated) {
      const cell = cells.get(treeId as any);
      const outputs = cell?.cell_type === 'code' ? cell.getOutputs() : [];
      if (cell && index < outputs.length) {
        (cell.changed as Signal<unknown, CellChange>).emit({
          outputsChange: [
            { retain: index },
            { delete: outputs.length - index },
            { insert: outputs.slice(index) as any }
          ]
        });
      }
    }
    updated.clear();
  };

  const unsubscribe = notebook.doc.subscribe(batch => {
    if (batch.by === 'local') {
      return;
    }
    // Those that are new are told with what they hold.
    const added = new Map<unknown, Set<number>>();
    for (const { path, diff } of batch.events) {
      if (path[2] === 'outputs' && path.length === 3 && diff.type === 'list') {
        const places = new Set<number>();
        let position = 0;
        for (const { insert, retain } of diff.diff as any[]) {
          insert?.forEach((_: unknown, i: number) => places.add(position + i));
          position += insert?.length ?? retain ?? 0;
        }
        added.set(path[1], places);
      }
    }
    for (const { path, diff } of batch.events) {
      const [, treeId, field, index] = path as [string, string, string, number];
      if (
        field === 'outputs' &&
        path.length === 4 &&
        diff.type === 'map' &&
        !added.get(treeId)?.has(index)
      ) {
        if (updated.size === 0) {
          // Once the notebook has told the rest of the batch.
          queueMicrotask(tell);
        }
        updated.set(treeId, Math.min(index, updated.get(treeId) ?? index));
      }
    }
  });
  notebook.disposed.connect(unsubscribe);
}
