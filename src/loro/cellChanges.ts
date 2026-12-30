/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { LoroNotebook } from '@datalayer/nbmodel/jupyter';
import type { CellChange, ISharedCell, ISharedCodeCell } from '@jupyter/ydoc';
import type { Delta as TextDelta, LoroList, LoroMap } from 'loro-crdt';
import { streamName, tellInPlace, tellRemovedFirst } from '../outputChanges';
import { isAtEndOf } from './outputUpdates';

/**
 * Tell JupyterLab of the outputs, and that the number of a cell is gone, as it
 * expects it. For the outputs, see `tellRemovedFirst` and `tellInPlace`.
 *
 * `@datalayer/nbmodel` (as of 2.1.1) tells it with `undefined`. JupyterLab
 * takes everything but `null` for a number, that is, for the end of the
 * execution: a cell that ran before was not shown as running when it ran again,
 * and the page wrote that in the notebook, for all the others.
 *
 * This has to be called before JupyterLab gets the notebook: who listens first
 * is told first, and all are told with the same object.
 */
export function correctLoroChanges(notebook: LoroNotebook): void {
  const correct = (cell: ISharedCell, change: CellChange): void => {
    const count = (change as { executionCountChange?: { newValue?: unknown } })
      .executionCountChange;
    if (count && count.newValue === undefined) {
      count.newValue = null;
    }
    tellRemovedFirst(change);
    const { outputList } = cell as unknown as { outputList: LoroList };
    if (
      change.streamOutputChange &&
      (change.outputsChange ||
        !isOfLast(change.streamOutputChange as any, outputList))
    ) {
      // JupyterLab would add it to the last output, whatever that is by now.
      // `followOutputUpdates` tells of that stream in its place.
      delete change.streamOutputChange;
    }
    if (change.outputsChange) {
      tellInPlace(
        change,
        outputList.length,
        () => (cell as ISharedCodeCell).getOutputs(),
        index => streamName(outputList.get(index))
      );
    }
  };
  // Connecting twice does nothing more.
  const follow = (cell: ISharedCell): void => {
    cell.changed.connect(correct);
  };
  notebook.cells.forEach(cell => follow(cell as unknown as ISharedCell));
  notebook.changed.connect((_, { cellsChange }) => {
    for (const { insert } of cellsChange ?? []) {
      insert?.forEach(follow);
    }
  });
}

/** Whether the end of the last output is what a stream got: it is not told which one. */
function isOfLast(parts: TextDelta<string>[], outputs: LoroList): boolean {
  const last = outputs.get(outputs.length - 1);
  return streamName(last) !== null && isAtEndOf(parts, last as LoroMap);
}
