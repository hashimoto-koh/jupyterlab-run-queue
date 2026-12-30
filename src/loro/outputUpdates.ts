/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { LoroNotebook } from '@datalayer/nbmodel/jupyter';
import type { CellChange } from '@jupyter/ydoc';
import type { Signal } from '@lumino/signaling';
import type { Delta, LoroList, LoroMap, LoroText } from 'loro-crdt';
import { isAtEnd, placeToTell, streamName, tellFrom } from '../outputChanges';

/**
 * Show the outputs that the server changes in place, as `update_display` does.
 *
 * `@datalayer/nbmodel` (as of 2.1.1) tells JupyterLab of the outputs that are
 * added or removed, and of a stream that grows: a display that is updated was
 * right in the notebook, and old on the page until it was loaded again.
 *
 * JupyterLab always puts an output at the end, so that what follows the one
 * that changed is told again too. See `tellInPlace` for those that are new.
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
          outputsChange: tellFrom(index, outputs.length, outputs)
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
    updated.set(treeId, Math.min(index, updated.get(treeId) ?? index));
  };

  const unsubscribe = notebook.doc.subscribe(batch => {
    if (batch.by === 'local') {
      return;
    }
    // Those that are new are told with what they hold.
    const added = new Map<unknown, Set<number>>();
    const startOf = (list: LoroList, index: number): number =>
      placeToTell(index, i => streamName(list.get(i)));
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
    for (const { target, path, diff } of batch.events) {
      const [, treeId, field, index] = path as [string, string, string, number];
      if (field !== 'outputs' || added.get(treeId)?.has(index)) {
        continue;
      }
      if (path.length === 4 && diff.type === 'map') {
        const list = notebook.doc.getContainerById(target)!.parent();
        tellAgain(treeId, startOf(list as LoroList, index));
      } else if (path.length === 5 && diff.type === 'text') {
        // JupyterLab adds what a stream gets to the end of the last output. If
        // it is that, the usual case, it is told already.
        const stream = notebook.doc.getContainerById(target)?.parent();
        const outputs = stream?.parent() as LoroList | undefined;
        if (
          outputs &&
          (added.has(treeId) ||
            index + 1 < outputs.length ||
            !isAtEndOf(diff.diff, stream as LoroMap))
        ) {
          tellAgain(treeId, startOf(outputs, index));
        }
      }
    }
  });
  notebook.disposed.connect(unsubscribe);
}

/** Whether a change of the text of a stream put something at its end only. */
export function isAtEndOf(parts: Delta<string>[], stream: LoroMap): boolean {
  const text = stream.get('text') as unknown as LoroText | undefined;
  return (
    typeof text?.slice === 'function' &&
    isAtEnd(parts, text.length, (start, end) => text.slice(start, end))
  );
}
