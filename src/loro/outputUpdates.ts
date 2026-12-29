/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { LoroNotebook } from '@datalayer/nbmodel/jupyter';
import type { CellChange } from '@jupyter/ydoc';
import type { Signal } from '@lumino/signaling';
import type { LoroList } from 'loro-crdt';

/**
 * Show the outputs that the server changes in place, as `update_display` does,
 * and those that come before others where they are.
 *
 * `@datalayer/nbmodel` (as of 2.1.1) tells JupyterLab of the outputs that are
 * added or removed, and of a stream that grows: a display that is updated was
 * right in the notebook, and old on the page until it was loaded again.
 *
 * JupyterLab always puts an output at the end, so that what follows the one
 * that changed is told again too. See `tellInPlace` for when some come before.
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

  const tellAgain = (treeId: string, index: number): void => {
    if (updated.size === 0) {
      // Once the notebook has told the rest of the batch.
      queueMicrotask(tell);
    }
    // From the one before it, for the same reason as `tellInPlace`.
    const first = Math.max(index - 1, 0);
    updated.set(treeId, Math.min(first, updated.get(treeId) ?? first));
  };

  const unsubscribe = notebook.doc.subscribe(batch => {
    if (batch.by === 'local') {
      return;
    }
    // Those that are new are told with what they hold.
    const added = new Map<unknown, Set<number>>();
    const countOf = (target: any): number =>
      (notebook.doc.getContainerById(target) as LoroList | undefined)?.length ??
      0;
    for (const { target, path, diff } of batch.events) {
      if (path[2] === 'outputs' && path.length === 3 && diff.type === 'list') {
        const places = new Set<number>();
        let position = 0;
        for (const { insert, retain } of diff.diff as any[]) {
          insert?.forEach((_: unknown, i: number) => places.add(position + i));
          position += insert?.length ?? retain ?? 0;
        }
        added.set(path[1], places);
        const first = Math.min(...places);
        if (first + places.size < countOf(target)) {
          tellAgain(path[1] as string, first);
        }
      }
    }
    for (const { target, path, diff } of batch.events) {
      const [, treeId, field, index] = path as [string, string, string, number];
      if (field !== 'outputs' || added.get(treeId)?.has(index)) {
        continue;
      }
      if (path.length === 4 && diff.type === 'map') {
        tellAgain(treeId, index);
      } else if (path.length === 5 && diff.type === 'text') {
        // JupyterLab adds what a stream gets to the last output. This one is
        // the last if nothing follows it: the usual case, told already.
        const stream = notebook.doc.getContainerById(target)?.parent();
        const outputs = stream?.parent() as LoroList | undefined;
        if (added.has(treeId) || index + 1 < (outputs?.length ?? 0)) {
          tellAgain(treeId, index);
        }
      }
    }
  });
  notebook.disposed.connect(unsubscribe);
}
