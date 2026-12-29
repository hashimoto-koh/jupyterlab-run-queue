/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type {
  CellChange,
  ISharedCell,
  ISharedCodeCell,
  ISharedNotebook
} from '@jupyter/ydoc';

type Delta = { insert?: unknown; delete?: number; retain?: number }[];

/**
 * Tell that outputs were removed before telling of those in their place.
 *
 * JupyterLab (as of 4.7) follows the changes of the outputs in the order it is
 * given. Yjs and Loro name what is new first: a stream is then added to the one
 * of the same name that is about to go. The page shows neither of them, and
 * writes the text a second time in the notebook, for everyone. It takes one
 * change that does both, as when a page is connected again after a cell ran.
 */
export function tellRemovedFirst(change: Partial<CellChange>): void {
  const outputs = change as { outputsChange?: Delta };
  if (!outputs.outputsChange) {
    return;
  }
  const ordered: Delta = [];
  // Where what is removed goes: before all that is added at the same place.
  let place = 0;
  for (const part of outputs.outputsChange) {
    if (part.delete !== undefined) {
      ordered.splice(place++, 0, part);
    } else {
      ordered.push(part);
      if (part.retain !== undefined) {
        place = ordered.length;
      }
    }
  }
  outputs.outputsChange = ordered;
}

/**
 * Tell of a change before other outputs as if all from there on were new.
 *
 * JupyterLab (as of 4.7) puts an output that it is told of last, wherever it
 * is, and adds to the last one what a stream gets. It then shows the outputs in
 * another order than the notebook, takes the wrong one away when one goes, or
 * throws and shows none of the change. It takes two that write in a cell at the
 * same time, as with the recovery setting.
 *
 * @param count How many outputs the cell has now
 * @param outputs What they are; to ask for that takes long when they are long
 * @param streams The places among them of the streams that got more
 */
export function tellInPlace(
  change: Partial<CellChange>,
  count: number,
  outputs: () => unknown[],
  streams: number[] = []
): void {
  const parts = (change as { outputsChange?: Delta }).outputsChange ?? [];
  let place = 0;
  let first = Infinity;
  let added = 0;
  let removed = 0;
  // Where the last one that is new ends.
  let end = Infinity;
  for (const part of parts) {
    if (part.retain !== undefined) {
      place += part.retain;
      continue;
    }
    first = Math.min(first, place);
    removed += part.delete ?? 0;
    if (part.insert) {
      const { length } = part.insert as unknown[];
      added += length;
      // Two that are apart have one between them.
      end = end === Infinity || end === place ? place + length : -1;
      place += length;
    }
  }
  if (end === Infinity && streams.length === 0) {
    return;
  }
  const isLast = streams.length === 1 && streams[0] === count - 1;
  if (parts.length === 0 ? isLast : end >= count && !streams.length) {
    return;
  }
  // From the one before it: JupyterLab adds a stream to the last output, of
  // whatever kind, if the one that it was told of last had the same name.
  first = Math.max(Math.min(first, ...streams) - 1, 0);
  delete change.streamOutputChange;
  change.outputsChange = [
    { retain: first },
    { delete: count - added + removed - first },
    { insert: outputs().slice(first) }
  ] as any;
}

/** An event of Yjs; only one about a map has keys that changed. */
interface IYEvent {
  readonly path: (string | number)[];
  readonly keysChanged?: Set<string | null>;
  changes: { keys: Map<string, unknown> };
}

interface IYCell {
  ymodel?: { get: (key: string) => { length: number } | undefined };
  getChanges?: (events: IYEvent[]) => Partial<CellChange>;
}

/** The keys that `@jupyter/ydoc` looks up in the changes without being sure. */
const ASSUMED = ['execution_count', 'execution_state'];

/**
 * The event without the number and the state of a cell that are as they were.
 *
 * When a page and the server set one at the same time, the page is told of the
 * one that is not kept. `@jupyter/ydoc` (as of 4.2) throws then, and nobody is
 * told of the outputs either. Others get the same event: it stays as it is.
 */
function withoutUnchanged(event: IYEvent): IYEvent {
  const { keysChanged } = event;
  const unchanged = ASSUMED.filter(
    key => keysChanged?.has(key) && !event.changes.keys.has(key)
  );
  if (unchanged.length === 0) {
    return event;
  }
  const left = new Set(keysChanged);
  unchanged.forEach(key => left.delete(key));
  return Object.create(event, { keysChanged: { value: left } });
}

const known = new WeakSet<object>();

/**
 * Tell JupyterLab of all the changes of the cells of a Yjs notebook, in an
 * order that it can follow. The cells of Loro have no such method.
 */
export function correctCellChanges(notebook: ISharedNotebook): void {
  const follow = (shared: ISharedCell): void => {
    const cell = shared as unknown as IYCell;
    const { getChanges } = cell;
    if (!getChanges || known.has(cell)) {
      return;
    }
    known.add(cell);
    // JupyterLab listens to the cell already: this is before it is told.
    cell.getChanges = events => {
      const change = getChanges.call(cell, events.map(withoutUnchanged));
      tellRemovedFirst(change);
      const streams = events
        .filter(({ path }) => path[0] === 'outputs' && path[2] === 'text')
        .map(({ path }) => path[1] as number);
      const count = cell.ymodel?.get('outputs')?.length ?? 0;
      const outputs = (): unknown[] => (shared as ISharedCodeCell).getOutputs();
      tellInPlace(change, count, outputs, streams);
      return change;
    };
  };
  notebook.cells.forEach(follow);
  notebook.changed.connect((_, { cellsChange }) => {
    for (const { insert } of cellsChange ?? []) {
      insert?.forEach(follow);
    }
  });
}
