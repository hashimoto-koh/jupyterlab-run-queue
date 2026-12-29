/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

/** What this page saw of a cell. */
interface ISeen {
  /** The last request that the document said runs in it. */
  marked: string | null;
  /** How many outputs it had. */
  outputs: number;
  /** Counts what others changed. */
  changes: number;
  /** How often outputs of a request went away while it ran. */
  emptied: { id: string; times: number } | null;
  /** A request that is not to be written any more. */
  left: string | null;
  /** The last read of the queue before it was cleared, until a later one came. */
  clearedAt: number | null;
  /** What started until then, by the clock of the server, may be what was cleared. */
  since: number;
}

/**
 * What the document did to the cells of a shared notebook, for a page that may
 * write their outputs too.
 *
 * The page asks the server for the outputs, and the document brings them, with
 * what other pages and later runs did. The two do not come at the same time,
 * and the document may skip what happened in between. So nothing is told by the
 * order of the news. A page writes the outputs of a request if
 *
 * - the server says that it is the last one that ran in the cell,
 * - nobody changed the cell since the page asked: the document has nothing of a
 *   later one either, nor anything newer than the answer; and
 * - it started after the cell was last cleared.
 *
 * Else nothing is written: the server keeps the result.
 */
export class SharedRuns {
  /**
   * The document changed a cell.
   *
   * @param running The request that the document says runs in it
   * @param outputs How many outputs it has. Fewer than before is as good as
   *   none: what a run prints at the time of a clear on another page stays.
   * @param read The last read of the queue
   * @param isKept Whether none of its outputs went that should be there
   */
  look(
    cell: object,
    running: string | null,
    outputs: number,
    read: number,
    isKept = false
  ): void {
    const seen = this._of(cell);
    const lost = !isKept && outputs < seen.outputs;
    seen.changes += 1;
    seen.outputs = outputs;
    if (lost && !running) {
      // By a user, on whatever page: no code runs that could.
      seen.clearedAt = read;
    } else if (lost && running === seen.marked) {
      const times = seen.emptied?.id === running ? seen.emptied.times : 0;
      seen.emptied = { id: running!, times: times + 1 };
    }
    seen.marked = running ?? seen.marked;
  }

  /** The user cleared a cell in this page. */
  clear(cell: object, read: number): void {
    const seen = this._of(cell);
    seen.changes += 1;
    seen.outputs = 0;
    seen.clearedAt = read;
  }

  /** The queue was read at `time`, by the clock of the server. */
  settle(cell: object, read: number, time: number): void {
    const seen = this._of(cell);
    if (seen.clearedAt !== null && read > seen.clearedAt) {
      seen.clearedAt = null;
      seen.since = time;
    }
  }

  /**
   * Change a cell for this page: that is no news of the document.
   *
   * @param act Does it, and tells how many outputs the cell has then
   */
  write(cell: object, act: () => number): void {
    this._writing = cell;
    try {
      // What others do next is seen by what this left.
      this._of(cell).outputs = act();
    } finally {
      this._writing = null;
    }
  }

  isWriting(cell: object): boolean {
    return this._writing === cell;
  }

  /** How often a cell was changed by others. */
  changes(cell: object): number {
    return this._of(cell).changes;
  }

  /** How often the outputs of a request that runs went away since the last call. */
  takeEmptied(cell: object, requestId: string): number {
    const seen = this._of(cell);
    if (seen.emptied?.id !== requestId) {
      return 0;
    }
    const { times } = seen.emptied;
    seen.emptied = null;
    return times;
  }

  /** Write nothing of a request any more: it is not known what was cleared of it. */
  leave(cell: object, requestId: string): void {
    this._of(cell).left = requestId;
  }

  /**
   * Whether nothing was cleared of a request; null when that is not known yet.
   *
   * @param started When it did, by the clock of the server
   */
  isWhole(
    cell: object,
    requestId: string,
    started: number | null
  ): boolean | null {
    const { left, clearedAt, since } = this._of(cell);
    if (left === requestId || started === null || started <= since) {
      return false;
    }
    return clearedAt === null ? true : null;
  }

  private _of(cell: object): ISeen {
    let seen = this._seen.get(cell);
    if (!seen) {
      seen = {
        marked: null,
        outputs: 0,
        changes: 0,
        emptied: null,
        left: null,
        clearedAt: null,
        since: -Infinity
      };
      this._seen.set(cell, seen);
    }
    return seen;
  }

  private _writing: object | null = null;
  private _seen = new WeakMap<object, ISeen>();
}
