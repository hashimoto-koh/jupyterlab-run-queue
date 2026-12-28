/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { LoroNotebook } from '@datalayer/nbmodel/jupyter';
import type { ISharedNotebook } from '@jupyter/ydoc';
import type { IDisposable } from '@lumino/disposable';
import { ISignal, Signal } from '@lumino/signaling';

/** What this page did to the cells of a notebook, by their ids. */
export interface ILocalEdit {
  /** Code cells whose source it changed. */
  edited: string[];
  /** Cells it deleted, merged, split, or made something else than code. */
  removed: string[];
}

/** What is used of a Yjs notebook, whichever copy of Yjs made it. */
interface IYNotebook extends ISharedNotebook {
  ydoc: {
    on(name: 'afterTransaction', listener: (change: IYChange) => void): void;
    off(name: 'afterTransaction', listener: (change: IYChange) => void): void;
    getArray(name: string): unknown;
  };
}

interface IYChange {
  /** False for what came from the server. */
  local: boolean;
  /** The types that were there before, and changed. */
  changed: Map<unknown, unknown>;
}

/**
 * Tells what this page changes in a shared notebook, and nothing of what the
 * other pages, the server or the file change.
 *
 * Only the document knows who made a change: the signals of the models do not
 * say. Of a notebook that is neither Loro nor Yjs nothing is told.
 */
export class LocalEdits implements IDisposable {
  constructor(private readonly _notebook: ISharedNotebook) {
    this._cells = this._read();
    _notebook.changed.connect(this._onChanged, this);
    if (_notebook instanceof LoroNotebook) {
      const { doc } = _notebook;
      this._stop = doc.subscribe(batch => {
        if (batch.by !== 'local') {
          return;
        }
        const sources = new Set<unknown>();
        const created = new Set<unknown>();
        let structure = false;
        for (const { path, diff } of batch.events) {
          if (path.length === 1 && diff.type === 'tree') {
            structure = true;
            for (const { action, target } of diff.diff) {
              if (action === 'create') {
                created.add(target);
              }
            }
          } else if (path.length === 3 && path[2] === 'source') {
            sources.add(path[1]);
          }
        }
        // What a new cell holds is not an edit.
        created.forEach(cell => sources.delete(cell));
        this._changedHere(structure, cell => sources.has((cell as any).treeId));
      });
    } else if ('ydoc' in _notebook) {
      const { ydoc } = _notebook as IYNotebook;
      const cells = ydoc.getArray('cells');
      const listener = ({ local, changed }: IYChange): void => {
        if (local) {
          this._changedHere(changed.has(cells), cell =>
            changed.has((cell as any).ysource)
          );
        }
      };
      ydoc.on('afterTransaction', listener);
      this._stop = () => ydoc.off('afterTransaction', listener);
    }
  }

  get changed(): ISignal<this, ILocalEdit> {
    return this._changed;
  }

  get isDisposed(): boolean {
    return this._disposed;
  }

  dispose(): void {
    if (!this._disposed) {
      this._disposed = true;
      this._stop?.();
      this._notebook.changed.disconnect(this._onChanged, this);
      Signal.clearData(this);
    }
  }

  private _changedHere(
    structure: boolean,
    isEdited: (cell: unknown) => boolean
  ): void {
    if (this._disposed) {
      return;
    }
    const edited = this._notebook.cells
      .filter(isEdited)
      .map(cell => cell.getId());
    if (structure || edited.length > 0) {
      this._changes.push({ structure, edited });
      this._settleSoon();
    }
  }

  private _onChanged(
    _sender: unknown,
    change: { cellsChange?: unknown }
  ): void {
    if (change.cellsChange) {
      this._settleSoon();
    }
  }

  /** Look at the cells once the change is made in the models too. */
  private _settleSoon(): void {
    if (!this._settling) {
      this._settling = true;
      queueMicrotask(() => {
        this._settling = false;
        if (!this._disposed) {
          this._settle();
        }
      });
    }
  }

  private _settle(): void {
    const before = this._cells;
    const now = (this._cells = this._read());
    const changes = this._changes.splice(0);
    const edited = new Set<string>();
    const removed = new Set<string>();
    if (changes.some(({ structure }) => structure)) {
      before.forEach((type, id) => {
        if (type === 'code' && now.get(id) !== 'code') {
          removed.add(id);
        }
      });
    }
    const inserted = [...now.keys()].some(id => !before.has(id));
    for (const change of changes) {
      // A split inserts cells, and leaves the end of the code in this one.
      const split = change.structure && inserted;
      change.edited.forEach(id => (split ? removed : edited).add(id));
    }
    const isCode = (id: string): boolean => now.get(id) === 'code';
    const change = {
      edited: [...edited].filter(id => isCode(id) && !removed.has(id)),
      removed: [...removed]
    };
    if (change.edited.length + change.removed.length > 0) {
      this._changed.emit(change);
    }
  }

  private _read(): Map<string, string> {
    return new Map(
      this._notebook.cells.map(cell => [cell.getId(), cell.cell_type])
    );
  }

  private _changed = new Signal<this, ILocalEdit>(this);
  private _disposed = false;
  private _stop: (() => void) | undefined;
  /** The type of each cell, as last looked at. */
  private _cells: Map<string, string>;
  private _changes: { structure: boolean; edited: string[] }[] = [];
  private _settling = false;
}
