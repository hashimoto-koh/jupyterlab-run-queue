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
import { mergeStreams } from './outputReconciliation';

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

/** The name of a stream; null for an output of another kind. */
export type StreamAt = (index: number) => string | null;

/** Read it from an output in the document, without what it holds. */
export function streamName(output: unknown): string | null {
  const get = (key: string): any =>
    typeof (output as any)?.get === 'function'
      ? (output as any).get(key)
      : (output as any)?.[key];
  return get('output_type') === 'stream' ? get('name') : null;
}

/**
 * Whether a change of a text put something at its end, and nothing elsewhere.
 *
 * @param slice Reads from the text as it is now
 */
export function isAtEnd(
  parts: { retain?: number; insert?: unknown; delete?: number }[],
  length: number,
  slice: (start: number, end: number) => string
): boolean {
  let place = 0;
  let isDone = false;
  for (const { retain, insert } of parts) {
    if (retain !== undefined) {
      if (isDone) {
        return false;
      }
      place += retain;
      continue;
    }
    isDone = true;
    if (insert !== undefined) {
      const text = String(insert);
      const end = place + text.length;
      if (end > length || slice(place, end) !== text) {
        return false;
      }
      place = end;
    }
  }
  return place === length;
}

/** The changes that tell all from some place on, as `tellFrom` makes them. */
const whole = new WeakSet<object>();

/** Say that the outputs from `first` on, up to the last, are those. */
export function tellFrom(
  first: number,
  /** How many there were, or more. */
  before: number,
  outputs: unknown[]
): NonNullable<CellChange['outputsChange']> {
  const parts: Delta = [
    { retain: first },
    { delete: Math.max(before - first, 0) },
    { insert: mergeStreams(outputs.slice(first)) }
  ];
  whole.add(parts);
  return parts as any;
}

/**
 * The output from which on JupyterLab can be told all again: this one, or one
 * before it.
 *
 * JupyterLab adds a stream to the last output, of whatever kind, if the one
 * that it was told of last had the same name. So it has to begin with one of
 * another kind, or with the first. And it makes one of two streams of a name
 * that follow each other: what comes later has another place there.
 */
export function placeToTell(index: number, streamAt: StreamAt): number {
  let start = index;
  while (start > 0 && streamAt(start) !== null) {
    start -= 1;
  }
  for (let i = 1; i < start; i++) {
    if (streamAt(i) !== null && streamAt(i) === streamAt(i - 1)) {
      return 0;
    }
  }
  return start;
}

/**
 * Where a change of the list of outputs has to be told again from; null if
 * JupyterLab follows it by itself.
 */
function placeOfChange(
  parts: Delta,
  count: number,
  streamAt: StreamAt
): number | null {
  let place = 0;
  let first = Infinity;
  let removed = 0;
  // Where the last one that is new, or was removed, ends.
  let end = 0;
  let isApart = false;
  for (const part of parts) {
    if (part.retain !== undefined) {
      place += part.retain;
      continue;
    }
    // Two changes that are apart have an output between them.
    isApart ||= first !== Infinity && place !== end;
    first = Math.min(first, place);
    removed += part.delete ?? 0;
    place += (part.insert as unknown[] | undefined)?.length ?? 0;
    end = place;
  }
  if (first === Infinity) {
    return null;
  }
  const isLast = !isApart && end >= count;
  const before = first > 0 ? streamAt(first - 1) : null;
  const now = first < count ? streamAt(first) : null;
  if (
    isLast &&
    (first === 0 || (removed === 0 && (now === null || now !== before)))
  ) {
    // All of them, or some more. One that goes on with the stream before it is
    // written there too by JupyterLab, for everyone.
    return null;
  }
  // The one before may have been one with what was removed, or came after it;
  // and JupyterLab has to know what is last now.
  const start = placeToTell(
    before !== null || first >= count ? Math.max(first - 1, 0) : first,
    streamAt
  );
  const isPlain = isLast && first < count && now === null && start === first;
  return isPlain ? null : start;
}

/**
 * Tell of a change that JupyterLab does not follow as if all from some place on
 * were new.
 *
 * JupyterLab (as of 4.7) puts an output that it is told of last, wherever it
 * is, and adds to the last one what a stream gets. It then shows the outputs in
 * another order than the notebook, takes the wrong one away when one goes, or
 * throws and shows none of the change. When it makes one of two streams, it
 * writes that in the notebook, where the text is twice then. It takes two that
 * write in a cell at the same time, as when a user clears a cell that prints.
 *
 * @param count How many outputs the cell has now
 * @param outputs What they are; to ask for that takes long when they are long
 * @param streams The places among them of the streams that got more
 */
export function tellInPlace(
  change: Partial<CellChange>,
  count: number,
  outputs: () => unknown[],
  streamAt: StreamAt,
  streams: number[] = []
): void {
  const parts = (change as { outputsChange?: Delta }).outputsChange ?? [];
  if (whole.has(parts)) {
    return;
  }
  const again = placeOfChange(parts, count, streamAt);
  // JupyterLab adds what a stream gets to the last output.
  const inside =
    streams.length === 0 ||
    (parts.length === 0 && streams.length === 1 && streams[0] === count - 1)
      ? null
      : placeToTell(Math.min(...streams), streamAt);
  if (again === null && inside === null) {
    for (const part of parts) {
      const names = ((part.insert as unknown[]) ?? []).map(streamName);
      if (names.some((name, i) => name !== null && name === names[i - 1])) {
        part.insert = mergeStreams((part.insert as any[]).map(plain));
      }
    }
    return;
  }
  const sum = (what: (part: Delta[number]) => number): number =>
    parts.reduce((total, part) => total + what(part), 0);
  delete change.streamOutputChange;
  change.outputsChange = tellFrom(
    Math.min(again ?? Infinity, inside ?? Infinity),
    count -
      sum(part => (part.insert as unknown[] | undefined)?.length ?? 0) +
      sum(part => part.delete ?? 0),
    outputs()
  );
}

const plain = (output: any): any =>
  typeof output?.toJSON === 'function' ? output.toJSON() : output;

/** An event of Yjs; only one about a map has keys that changed. */
interface IYEvent {
  readonly path: (string | number)[];
  readonly keysChanged?: Set<string | null>;
  changes: { keys: Map<string, unknown> };
}

interface IYCell {
  ymodel?: {
    get: (
      key: string
    ) => { length: number; get: (index: number) => unknown } | undefined;
  };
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
      const list = cell.ymodel?.get('outputs');
      const outputs = (): unknown[] => (shared as ISharedCodeCell).getOutputs();
      const streamAt = (index: number): string | null =>
        streamName(list?.get(index));
      tellInPlace(change, list?.length ?? 0, outputs, streamAt, streams);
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
