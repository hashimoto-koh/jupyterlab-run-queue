/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { ISharedCell, ISharedNotebook } from '@jupyter/ydoc';
import type { IDisposable } from '@lumino/disposable';
import { ISignal, Signal } from '@lumino/signaling';
import { cellDigest } from './digest';
import type { LocalEdits } from './localEdits';
import { ChangeOutcome, NotebookQueue, seenCell } from './notebookQueue';
import type { IEditedCell, IQueue } from './requestServer';

/** Milliseconds without typing after which an edit is taken for finished. */
const PAUSE = 500;
/** Milliseconds a cell and what waits of it may differ, on a page that did not edit it. */
const SETTLE = 2000;

/** How the code that waits compares with the code of its cell. */
export type EditState =
  /** Being typed: not sent yet. */
  | 'typing'
  | 'applying'
  /** The server did not take it. */
  | 'refused'
  /** Edited elsewhere: in the file, or by a page that went before it was sent. */
  | 'differs';

/** What the code that waits is, when it is not the code of the cell. */
export const EDIT_STATES: { [state in EditState]: string } = {
  typing: 'edit not sent yet',
  applying: 'sending the edit',
  refused: 'with the code before the edit',
  differs: 'with other code'
};

export interface IChangeTold {
  kind: 'edit' | 'delete';
  outcome: ChangeOutcome;
}

/**
 * Keeps the code that waits the same as the code of the cells this page edits.
 *
 * Only the page where a cell is edited or deleted changes the queue. The others
 * see the change in the shared notebook, and in the queue.
 */
export class QueueEdits implements IDisposable {
  constructor(
    private readonly _queue: NotebookQueue,
    private readonly _notebook: ISharedNotebook,
    private readonly _local: LocalEdits
  ) {
    _local.changed.connect((_, { edited, removed }) => {
      removed.forEach(id => this._remove(id));
      edited.forEach(id => this._touch(id));
      this._changed.emit();
    });
    _queue.changed.connect(this._look, this);
    _queue.submitting.connect(this._onSubmitting, this);
  }

  /** Emitted when the state of a cell may have changed. */
  get changed(): ISignal<this, void> {
    return this._changed;
  }

  /** Emitted when the server answered a change made for the user. */
  get told(): ISignal<this, IChangeTold> {
    return this._told;
  }

  get isDisposed(): boolean {
    return this._disposed;
  }

  /** Whether a cell that waits was edited, and the server does not know. */
  get pending(): boolean {
    const waits = (id: string): boolean => this._waits(id);
    return (
      [...this._typing.keys()].some(waits) || [...this._due.keys()].some(waits)
    );
  }

  /** Follow the keyboard in an element that shows the notebook. */
  watch(node: HTMLElement): void {
    node.addEventListener('compositionstart', () => {
      this._composing = true;
    });
    node.addEventListener('compositionend', () => {
      this._composing = false;
      // What was composed is typed: the pause starts now.
      [...this._typing.keys()].forEach(id => this._touch(id));
    });
    node.addEventListener('focusout', event => {
      const editor = (event.target as Element).closest?.('.cm-editor');
      if (editor && !editor.contains(event.relatedTarget as Node | null)) {
        this._composing = false;
        this.confirm();
      }
    });
  }

  /** Take every edit for finished. */
  confirm(): void {
    for (const [id, timer] of [...this._typing]) {
      clearTimeout(timer);
      this._typing.delete(id);
      this._expect(id, 'edit');
    }
    this._look();
  }

  /** Make what waits of these cells run the code they have now. */
  apply(ids: string[]): void {
    this._edit(ids);
  }

  /** How what waits of a cell compares with the cell; null if it is the same. */
  stateOf(cell: ISharedCell): EditState | null {
    const id = cell.getId();
    if (!this._differs(cell)) {
      this._since.delete(id);
      this._refused.delete(id);
      return null;
    }
    if (this._typing.has(id)) {
      return 'typing';
    }
    if (this._applying.has(id) || this._due.has(id)) {
      return 'applying';
    }
    if (this._refused.has(id)) {
      return 'refused';
    }
    // The edit of another page comes through the notebook and the queue: one
    // of them is first.
    const since = this._since.get(id);
    if (since === undefined) {
      this._since.set(id, Date.now());
      setTimeout(() => this._changed.emit(), SETTLE + 50);
      return null;
    }
    return Date.now() - since >= SETTLE ? 'differs' : null;
  }

  dispose(): void {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    this._typing.forEach(timer => clearTimeout(timer));
    this._typing.clear();
    this._local.dispose();
    Signal.clearData(this);
  }

  // -- what the user does

  private _touch(id: string): void {
    clearTimeout(this._typing.get(id));
    this._refused.delete(id);
    if (this._due.get(id)?.kind === 'edit') {
      this._due.delete(id);
    }
    const timer = setTimeout(() => {
      if (this._composing) {
        this._touch(id);
        return;
      }
      this._typing.delete(id);
      this._expect(id, 'edit');
      this._look();
    }, PAUSE);
    this._typing.set(id, timer);
  }

  private _remove(id: string): void {
    clearTimeout(this._typing.get(id));
    this._typing.delete(id);
    this._expect(id, 'delete');
    this._look();
  }

  /** The queue may have more of a cell than this page knows: read it first. */
  private _expect(id: string, kind: IChangeTold['kind']): void {
    this._due.set(id, { kind, read: this._queue.reads });
    if (!this._waits(id)) {
      this._queue.refresh();
    }
  }

  private _onSubmitting(_sender: NotebookQueue, ids: string[]): void {
    // What the user did before running a cell again is about what waited then.
    for (const id of ids) {
      if (this._typing.has(id)) {
        clearTimeout(this._typing.get(id));
        this._typing.delete(id);
        if (this._waits(id)) {
          this._due.set(id, { kind: 'edit', read: 0 });
        }
      }
      const due = this._due.get(id);
      if (due) {
        this._due.delete(id);
        this._send(due.kind, [id]);
      }
    }
  }

  // -- the queue

  private _waits(id: string): boolean {
    const state = this._queue.cells().get(id);
    return !!state && (state.queued > 0 || state.sending !== null);
  }

  private _differs(cell: ISharedCell): boolean {
    const { queue } = this._queue;
    if (this._waiting.queue !== queue) {
      const digests = new Map<string, Set<string>>();
      for (const { cell_id, state, code_digest } of queue?.requests ?? []) {
        if (state === 'queued') {
          digests.set(
            cell_id,
            (digests.get(cell_id) ?? new Set()).add(code_digest)
          );
        }
      }
      this._waiting = { queue, digests };
    }
    const digests = this._waiting.digests.get(cell.getId());
    if (!digests) {
      return false;
    }
    const digest = cellDigest(cell);
    return [...digests].some(waiting => !digest.startsWith(waiting));
  }

  /** Send what is due, of the cells that wait. */
  private _look(): void {
    if (this._disposed || this._due.size === 0) {
      return;
    }
    const send = { edit: [] as string[], delete: [] as string[] };
    for (const [id, { kind, read }] of [...this._due]) {
      if (this._waits(id)) {
        send[kind].push(id);
      } else if (this._queue.kernelId && this._queue.readAt <= read) {
        continue;
      }
      this._due.delete(id);
    }
    this._send('delete', send.delete);
    this._send('edit', send.edit);
  }

  private _send(kind: IChangeTold['kind'], ids: string[]): void {
    if (ids.length === 0) {
      return;
    }
    if (kind === 'edit') {
      this._edit(ids);
    } else {
      void this._queue
        .removeCells(ids)
        .then(outcome => this._told.emit({ kind, outcome }));
    }
  }

  private _edit(ids: string[]): void {
    ids.forEach(id => {
      this._applying.set(id, (this._applying.get(id) ?? 0) + 1);
    });
    const empty: string[] = [];
    void this._queue
      .edit(queue => {
        empty.length = 0;
        return ids
          .map(id => this._edited(queue, id, empty))
          .filter((cell): cell is IEditedCell => cell !== null);
      })
      .then(outcome => {
        for (const id of ids) {
          const left = this._applying.get(id)! - 1;
          if (left > 0) {
            this._applying.set(id, left);
          } else {
            this._applying.delete(id);
          }
          if ('reason' in outcome || empty.includes(id)) {
            this._refused.add(id);
          }
        }
        this._told.emit({ kind: 'edit', outcome });
        this._changed.emit();
      });
  }

  /** What to change for a cell, null if nothing. */
  private _edited(
    queue: IQueue,
    id: string,
    empty: string[]
  ): IEditedCell | null {
    const cell = this._cell(id);
    if (!cell || this._typing.has(id)) {
      // Gone, or edited again: that comes next.
      return null;
    }
    const digest = cellDigest(cell);
    const seen = seenCell(queue, id);
    const waiting = queue.requests.filter(r =>
      seen.requests.some(({ request_id }) => request_id === r.request_id)
    );
    if (waiting.every(r => digest.startsWith(r.code_digest))) {
      return null;
    }
    const code = cell.getSource();
    if (!code.trim()) {
      // Being rewritten, it seems. Nothing would run: what waits is kept.
      empty.push(id);
      return null;
    }
    const tags = cell.getMetadata('tags');
    return {
      ...seen,
      code,
      tags: Array.isArray(tags)
        ? tags.filter((t): t is string => typeof t === 'string')
        : []
    };
  }

  private _cell(id: string): ISharedCell | undefined {
    return this._notebook.cells.find(
      cell => cell.cell_type === 'code' && cell.getId() === id
    );
  }

  private _changed = new Signal<this, void>(this);
  private _told = new Signal<this, IChangeTold>(this);
  private _disposed = false;
  private _composing = false;
  /** Edits that are not finished. */
  private _typing = new Map<string, ReturnType<typeof setTimeout>>();
  /** What to send once the queue was read after this many reads. */
  private _due = new Map<string, { kind: IChangeTold['kind']; read: number }>();
  /** How many edits of a cell are on their way. */
  private _applying = new Map<string, number>();
  private _refused = new Set<string>();
  private _since = new Map<string, number>();
  /** The digests of the code that waits, by cell, for a reading of the queue. */
  private _waiting: {
    queue: IQueue | null;
    digests: Map<string, Set<string>>;
  } = { queue: null, digests: new Map() };
}
