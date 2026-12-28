/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { CodeCell } from '@jupyterlab/cells';
import type { NotebookPanel } from '@jupyterlab/notebook';
import { JSONExt } from '@lumino/coreutils';
import type { Panel } from '@lumino/widgets';
import { cellDigest } from './digest';
import { EXECUTION_METADATA_KEY, executionOf } from './executionMetadata';
import { showInput } from './inputPrompt';
import type { ICellInQueue, NotebookQueue } from './notebookQueue';
import {
  normalizeServerOutputs,
  reconcileOutputSnapshot,
  StalledOutputs,
  untilShown
} from './outputReconciliation';
import type { IRequest, IResult } from './requestServer';
import { EDIT_STATES, EditState, QueueEdits } from './queueEdits';
import { applyResult, showResult } from './resultDialog';
import { isOutputRecoveryEnabled } from './settings';

/** Milliseconds the outputs may take to come through the shared document. */
const SHARED = 2000;
/** The same, before the user is told that they did not. */
const MISSING = 10_000;
/** Between two looks at the outputs of a running cell, in the page's own copy. */
const FOLLOW = 100;
const MAX_FOLLOW = 1000;
/** Milliseconds a cell may be shown as running and not be, before it is reset. */
const STALE = 5000;

const CELL_CLASS = 'jp-RunQueue-cell';
const STATUS_CLASS = 'jp-RunQueue-status';
const NOTE_CLASS = 'jp-RunQueue-note';

interface IPrompt {
  inputId: string;
  panel: Panel | null;
  /** The last read before the answer, once there is one. */
  answered: number | null;
}

/**
 * Shows the run queue in the cells of a notebook.
 *
 * What it adds is in elements of its own: the prompt, the execution count and
 * the outputs stay those of the notebook. The outputs are written by the
 * server into the shared document; only a notebook that has none, or the
 * recovery setting, makes this page write them.
 */
export class NotebookView {
  constructor(
    private readonly _panel: NotebookPanel,
    private readonly _queue: NotebookQueue,
    private readonly _edits: QueueEdits
  ) {
    _edits.watch(_panel.content.node);
    _edits.changed.connect(this._update, this);
    _queue.changed.connect(this._update, this);
    _queue.ended.connect(this._onEnded, this);
    _panel.content.modelContentChanged.connect(this._update, this);
    _panel.disposed.connect(this._onDisposed, this);
    this._update();
  }

  private get _pageWrites(): boolean {
    return (
      isOutputRecoveryEnabled() || !this._panel.context.model.collaborative
    );
  }

  private _onDisposed(): void {
    clearTimeout(this._timer);
    this._edits.changed.disconnect(this._update, this);
    this._queue.changed.disconnect(this._update, this);
    this._queue.ended.disconnect(this._onEnded, this);
  }

  /** Redraw soon: many changes come together. */
  private _update(): void {
    this._timer ??= setTimeout(() => {
      this._timer = undefined;
      this._draw();
    }, 20);
  }

  private _draw(): void {
    if (this._panel.isDisposed || !this._panel.content.model) {
      return;
    }
    const states = this._queue.cells();
    for (const cell of this._panel.content.widgets) {
      if (!(cell instanceof CodeCell)) {
        continue;
      }
      if (!this._watched.has(cell)) {
        this._watched.add(cell);
        cell.model.sharedModel.changed.connect(this._update, this);
      }
      const id = cell.model.sharedModel.getId();
      const state = states.get(id);
      const edit = state ? this._edits.stateOf(cell.model.sharedModel) : null;
      this._drawStatus(cell, statusOf(cell, state, edit));
      this._drawNotes(cell, state?.active ?? null, this._queue.lastRun(id));
      this._drawInput(cell, id, state?.active ?? null);
      this._reset(cell, state?.active ?? null);
      if (state?.active && this._pageWrites) {
        void this._follow(cell, state.active);
      }
    }
  }

  // -- what is shown

  private _drawStatus(cell: CodeCell, text: string): void {
    let element = childOf(cell, STATUS_CLASS);
    if (!element && text) {
      element = document.createElement('div');
      element.className = STATUS_CLASS;
      cell.node.appendChild(element);
    }
    if (element && element.textContent !== text) {
      element.textContent = text;
    }
    cell.toggleClass(CELL_CLASS, text !== '');
  }

  private _drawNotes(
    cell: CodeCell,
    active: IRequest | null,
    last: IResult | undefined
  ): void {
    const notes: string[] = [];
    const ran = active ?? last;
    const shown =
      !!last &&
      last.execution_count !== null &&
      cell.model.executionCount === last.execution_count;
    if (
      ran?.code_digest &&
      (active || shown) &&
      !cellDigest(cell.model.sharedModel).startsWith(ran.code_digest)
    ) {
      notes.push('The code was changed after this execution started.');
    }
    let kept = false;
    if (!active && last) {
      if (
        last.state === 'lost' &&
        // Not once the user cleared what it left.
        (shown ||
          this._live.has(last.request_id) ||
          cell.model.sharedModel.getOutputs().length > 0)
      ) {
        notes.push(
          `It is not known how this execution ended. ${last.detail ?? ''}`.trim()
        );
      } else if (last.outputs_incomplete && shown) {
        notes.push('Some outputs may be missing.');
      }
      kept =
        !shown &&
        !this._seen.has(last.request_id) &&
        (last.document_updated === false || this._missing.has(last.request_id));
      if (shown) {
        this._seen.add(last.request_id);
      }
      if (kept) {
        notes.push(
          'The outputs of the last execution are kept on the server, not in this notebook.'
        );
      }
    }
    const text = notes.join(' ');
    let element = childOf(cell, NOTE_CLASS);
    if (!text) {
      element?.remove();
      return;
    }
    const key = `${kept ? last!.request_id : ''} ${text}`;
    if (element?.dataset.key === key) {
      return;
    }
    element?.remove();
    element = document.createElement('div');
    element.className = NOTE_CLASS;
    element.dataset.key = key;
    element.append(document.createTextNode(text));
    if (kept) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Show';
      button.onclick = () => {
        void showResult(
          this._queue,
          last!,
          this._panel.content.rendermime,
          cell
        );
      };
      element.append(' ', button);
    }
    cell.node.appendChild(element);
  }

  // -- input

  private _drawInput(
    cell: CodeCell,
    id: string,
    active: IRequest | null
  ): void {
    const inputId = active?.state === 'waiting_input' ? active.input_id : null;
    let prompt = this._prompts.get(id);
    if (prompt && prompt.inputId !== inputId) {
      // Answered: by this page, which removes the box itself, or another.
      if (prompt.answered === null) {
        prompt.panel?.dispose();
      }
      this._prompts.delete(id);
      prompt = undefined;
    }
    if (!inputId || !active) {
      return;
    }
    if (prompt) {
      const lost =
        prompt.answered !== null && this._queue.readAt > prompt.answered;
      // The widget of a cell that is moved is another one.
      const removed = prompt.answered === null && prompt.panel?.isDisposed;
      if (!lost && !removed) {
        return;
      }
    }
    const shown: IPrompt = { inputId, panel: null, answered: null };
    this._prompts.set(id, shown);
    void this._ask(cell, active, shown).catch(() => {
      // Asked again at the next change.
      if (this._prompts.get(id) === shown) {
        this._prompts.delete(id);
      }
    });
  }

  private async _ask(
    cell: CodeCell,
    active: IRequest,
    prompt: IPrompt
  ): Promise<void> {
    const client = await this._queue.client();
    const result = await client.running(
      this._queue.kernelId!,
      active.request_id,
      'none'
    );
    const id = cell.model.sharedModel.getId();
    if (
      cell.isDisposed ||
      !result.input ||
      result.input_id !== prompt.inputId ||
      this._prompts.get(id) !== prompt
    ) {
      return;
    }
    prompt.panel = showInput(cell, result.input, async value => {
      // Until the answer to the answer, the queue says nothing of it.
      prompt.answered = Infinity;
      try {
        await this._queue.sendInput(active, value);
      } catch {
        // The value is not kept, not sent again, and not in what is logged:
        // if the kernel still waits, the user is asked again.
        console.warn('[jupyterlab-run-queue] The input was not accepted.');
      }
      prompt.answered = this._queue.reads;
    });
    prompt.panel.node.querySelector('input')?.focus();
  }

  // -- outputs

  private _onEnded(_sender: NotebookQueue, result: IResult): void {
    this._live.add(result.request_id);
    const cell = this._cell(result.cell_id);
    const last = this._queue.lastRun(result.cell_id);
    if (!cell || last?.request_id !== result.request_id) {
      return;
    }
    if (this._pageWrites && result.started !== null) {
      void this._write(cell, result);
    } else if (result.execution_count !== null) {
      setTimeout(() => {
        if (!this._seen.has(result.request_id)) {
          this._missing.add(result.request_id);
          this._update();
        }
      }, MISSING);
    }
  }

  /** Show the outputs of a running cell in a notebook this page writes. */
  private async _follow(cell: CodeCell, request: IRequest): Promise<void> {
    const id = request.request_id;
    if (this._followed.has(id)) {
      return;
    }
    this._followed.add(id);
    const { sharedModel } = cell.model;
    if (!this._panel.context.model.collaborative) {
      cell.outputArea.model.clear();
      sharedModel.execution_count = null;
      sharedModel.executionState = 'running';
    }
    const stalled = this._panel.context.model.collaborative
      ? new StalledOutputs(SHARED)
      : null;
    let previous: any[] | undefined;
    for (let delay = FOLLOW; ; delay = Math.min(delay * 2, MAX_FOLLOW)) {
      const active = this._queue.cells().get(sharedModel.getId())?.active;
      if (cell.isDisposed || active?.request_id !== id) {
        // `_write` has the last word; a cell that is moved is followed anew.
        this._followed.delete(id);
        return;
      }
      try {
        const client = await this._queue.client();
        const kernelId = this._queue.kernelId!;
        const result = await client.running(kernelId, id, 'all');
        if (!cell.isDisposed && result.ended === null) {
          const outputs = normalizeServerOutputs(result.outputs ?? []);
          if (stalled?.check(sharedModel.getOutputs(), outputs) ?? true) {
            reconcileOutputSnapshot(cell, outputs, previous);
            stalled?.wrote(sharedModel.getOutputs());
            previous = outputs;
          }
        }
      } catch {
        // The next look, or the result, makes up for it.
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  /** Give a cell what the server did not, or what did not get here. */
  private async _write(cell: CodeCell, result: IResult): Promise<void> {
    if (this._panel.context.model.collaborative) {
      await untilShown(cell, result, SHARED);
    }
    const outputs = await this._queue
      .client()
      .then(client => client.result(result.request_id, 'all'))
      .then(({ outputs }) => normalizeServerOutputs(outputs ?? []))
      .catch(() => null);
    const last = this._queue.lastRun(result.cell_id);
    const latest = last?.request_id === result.request_id;
    const active = this._queue.cells().get(result.cell_id)?.active;
    if (!outputs || cell.isDisposed || !latest || active) {
      return;
    }
    if (
      cell.model.executionCount !== result.execution_count ||
      !JSONExt.deepEqual(cell.model.sharedModel.getOutputs() as any, outputs)
    ) {
      applyResult(cell, outputs, result.execution_count);
    }
    cell.model.sharedModel.executionState = 'idle';
  }

  /**
   * Take a cell out of the "running" state it was left in.
   *
   * The server does it at the end of an execution. When it could not, or was
   * killed, the notebook keeps the mark of a request that nothing runs.
   */
  private _reset(cell: CodeCell, active: IRequest | null): void {
    const marked = executionOf(cell);
    if (!marked || !this._queue.queue || active?.request_id === marked) {
      this._stale.delete(cell);
      return;
    }
    const since = this._stale.get(cell);
    if (since?.request !== marked) {
      this._stale.set(cell, {
        request: marked,
        time: Date.now(),
        read: this._queue.reads
      });
      setTimeout(() => this._update(), STALE + 100);
      return;
    }
    if (
      Date.now() - since.time >= STALE &&
      this._queue.readAt > since.read &&
      !cell.readOnly
    ) {
      this._stale.delete(cell);
      cell.model.sharedModel.transact(() => {
        cell.model.deleteMetadata(EXECUTION_METADATA_KEY);
        cell.model.sharedModel.executionState = 'idle';
      }, false);
    }
  }

  private _cell(id: string): CodeCell | undefined {
    return this._panel.content.widgets.find(
      (cell): cell is CodeCell =>
        cell instanceof CodeCell && cell.model.sharedModel.getId() === id
    );
  }

  private _timer: ReturnType<typeof setTimeout> | undefined;
  private _watched = new WeakSet<CodeCell>();
  private _prompts = new Map<string, IPrompt>();
  private _followed = new Set<string>();
  /** Requests whose outputs were in the notebook at some time. */
  private _seen = new Set<string>();
  private _missing = new Set<string>();
  /** Requests that ended while this page was open. */
  private _live = new Set<string>();
  private _stale = new WeakMap<
    CodeCell,
    { request: string; time: number; read: number }
  >();
}

/** What the queue says of a cell, in a few words. */
export function statusOf(
  cell: CodeCell,
  state: ICellInQueue | undefined,
  edit: EditState | null = null
): string {
  if (!state) {
    return '';
  }
  if (state.active?.state === 'waiting_input') {
    return 'Waiting for input';
  }
  if (state.sending) {
    return state.sending === 'sending' ? 'Sending…' : 'Not confirmed';
  }
  if (state.queued > 0) {
    const queued = state.queued > 1 ? `Queued (${state.queued})` : 'Queued';
    return edit ? `${queued}, ${EDIT_STATES[edit]}` : queued;
  }
  // Its prompt says it, unless the page did not hear of it.
  return state.active && cell.model.executionState !== 'running'
    ? 'Running'
    : '';
}

function childOf(cell: CodeCell, name: string): HTMLElement | null {
  for (const child of Array.from(cell.node.children)) {
    if (child.classList.contains(name)) {
      return child as HTMLElement;
    }
  }
  return null;
}
