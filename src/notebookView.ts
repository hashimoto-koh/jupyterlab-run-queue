/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { CellChange, NotebookChange } from '@jupyter/ydoc';
import { Cell, CodeCell, ICellModel } from '@jupyterlab/cells';
import { NotebookActions, type NotebookPanel } from '@jupyterlab/notebook';
import { JSONExt } from '@lumino/coreutils';
import type { Panel } from '@lumino/widgets';
import { cellDigest } from './digest';
import {
  EXECUTION_METADATA_KEY,
  executionOf,
  lastRunOf
} from './executionMetadata';
import { showInput } from './inputPrompt';
import type { ICellInQueue, NotebookQueue } from './notebookQueue';
import {
  normalizeServerOutputs,
  reconcileOutputSnapshot,
  textLength
} from './outputReconciliation';
import {
  IRequest,
  IResult,
  isUnreachable,
  mayReadLater,
  RequestError
} from './requestServer';
import { EDIT_STATES, EditState, QueueEdits } from './queueEdits';
import { applyResult, showResult } from './resultDialog';

/** Milliseconds the outputs may take, before the user is told that they did not come. */
const MISSING = 10_000;
/** Between two looks at the outputs of a running cell, in the page's own copy. */
const FOLLOW = 100;
const MAX_FOLLOW = 1000;
/** The same for a result, while the server cannot be reached. */
const MAX_WRITE = 30_000;
/** How often the server may fail to give a result before it is left there. */
const MAX_FAILURES = 10;
/** Milliseconds until a cell that changed is compared with its result again. */
const AGAIN = 1000;
/** How many results are read at once to compare them. */
const COMPARISONS = 4;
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

/** What this page knows of a request whose outputs it writes; they are not kept. */
interface IFollowed {
  cellId: string;
  /** How many outputs the server had at the last look. */
  count: number;
  /** How often the code had cleared them. */
  clears: number;
  /** How many of them the user cleared since. */
  hidden: number;
  /** How often the user had cleared the cell. */
  userClears: number;
}

/** An execution whose outputs did not come to its cell, as far as is known. */
interface IMissing {
  request: string;
  /** Whether the cell may show them: they could not be compared. */
  isUnsure: boolean;
  /** Whether the server does not keep them any more. */
  isGone: boolean;
}

/**
 * Shows the run queue in the cells of a notebook.
 *
 * Waiting changes only the displayed input prompt. The execution count and
 * outputs stay those of the notebook. The outputs are written by the
 * server into the shared document, and by nobody else. Only a notebook that is
 * not shared gets them from this page.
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
    _queue.forgotten.connect(this._onForgotten, this);
    _queue.wasPut.connect(this._onPut, this);
    _panel.content.modelContentChanged.connect(this._update, this);
    _panel.context.model.sharedModel.changed.connect(this._onState, this);
    _panel.disposed.connect(this._onDisposed, this);
    NotebookActions.outputCleared.connect(this._onCleared, this);
    this._update();
  }

  /** Whether the server writes the outputs, and not this page. */
  private get _isShared(): boolean {
    return !!this._panel.context.model.collaborative;
  }

  private _onDisposed(): void {
    clearTimeout(this._timer);
    this._again.forEach(clearTimeout);
    this._edits.changed.disconnect(this._update, this);
    this._queue.changed.disconnect(this._update, this);
    this._queue.ended.disconnect(this._onEnded, this);
    this._queue.forgotten.disconnect(this._onForgotten, this);
    this._queue.wasPut.disconnect(this._onPut, this);
    NotebookActions.outputCleared.disconnect(this._onCleared, this);
    this._panel.context.model.sharedModel.changed.disconnect(
      this._onState,
      this
    );
    // The cells of a notebook outlive one of its views.
    [...this._watched.values()].forEach(unwatch => unwatch());
  }

  /** The server tells there of what it wrote. */
  private _onState(_sender: unknown, { stateChange }: NotebookChange): void {
    if (stateChange) {
      this._update();
    }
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
      this._watch(cell);
      const id = cell.model.sharedModel.getId();
      if (this._queue.loaded) {
        this._expect(id);
      }
      const state = states.get(id);
      const edit = state ? this._edits.stateOf(cell.model.sharedModel) : null;
      this._drawPrompt(cell, !!state?.queued);
      this._drawStatus(cell, statusOf(cell, state, edit));
      this._drawNotes(cell, id, state?.active ?? null);
      this._drawInput(cell, id, state?.active ?? null);
      this._reset(cell, state?.active ?? null);
      // Until the kernel has it, the cell keeps what it shows.
      const delivered = this._delivered(id);
      if (delivered && !this._isShared) {
        void this._follow(cell, delivered);
      }
    }
  }

  private _watch(cell: CodeCell): void {
    if (this._watched.has(cell)) {
      return;
    }
    const { sharedModel } = cell.model;
    const look = (_: unknown, change: CellChange): void => {
      if (Object.keys(change).some(key => key !== 'sourceChange')) {
        this._look(cell);
      }
      this._update();
    };
    const unwatch = (): void => {
      sharedModel.changed.disconnect(look);
      cell.disposed.disconnect(unwatch);
      this._watched.delete(cell);
      this._drawPrompt(cell, false);
    };
    this._watched.set(cell, unwatch);
    sharedModel.changed.connect(look);
    cell.disposed.connect(unwatch);
  }

  // -- what is shown

  // Change the display only, leaving the shared execution state alone.
  // Restore from the live model: a prior run may have finished while waiting.
  private _drawPrompt(cell: CodeCell, queued: boolean): void {
    if (cell.isDisposed) {
      return;
    }
    if (!queued) {
      if (this._queuedPrompts.delete(cell) && cell.inputArea) {
        const { executionState, executionCount } = cell.model;
        cell.inputArea.setPrompt(
          executionState === 'running' ? '*' : String(executionCount ?? '')
        );
      }
      return;
    }
    const area = cell.inputArea;
    if (!area && !this._queuedPrompts.has(cell)) {
      // A windowed notebook creates the editor only when scrolled into view.
      void cell.ready.then(() => {
        if (this._queuedPrompts.has(cell) && !cell.isDisposed) {
          this._drawPrompt(cell, true);
        }
      });
    }
    this._queuedPrompts.add(cell);
    if (area && area.promptNode.textContent !== '[*]:') {
      area.setPrompt('*');
    }
  }

  private _drawStatus(cell: CodeCell, { text, queued }: ICellStatus): void {
    let element = childOf(cell, STATUS_CLASS);
    if (!element && text) {
      element = document.createElement('div');
      element.className = STATUS_CLASS;
      cell.node.appendChild(element);
    }
    element?.classList.toggle('jp-mod-queued', !!queued);
    if (element && element.textContent !== text) {
      element.textContent = text;
    }
    cell.toggleClass(CELL_CLASS, text !== '');
  }

  private _drawNotes(
    cell: CodeCell,
    id: string,
    active: IRequest | null
  ): void {
    const notes: string[] = [];
    const last = this._queue.lastRun(id);
    // That one may have failed before the kernel had it.
    const output = this._queue.lastDelivered(id);
    const ran = active ?? output;
    const shown =
      !!output &&
      output.execution_count !== null &&
      cell.model.executionCount === output.execution_count;
    if (
      ran?.code_digest &&
      (active || shown) &&
      !cellDigest(cell.model.sharedModel).startsWith(ran.code_digest)
    ) {
      notes.push('The code was changed after this execution started.');
    }
    let kept = false;
    let where: 'elsewhere' | 'unsure' | undefined;
    if (!active && last) {
      if (
        last.state === 'lost' &&
        // Not once the user cleared what it left.
        ((shown && last === output) ||
          this._live.get(id) === last.request_id ||
          cell.model.sharedModel.getOutputs().length > 0)
      ) {
        notes.push(
          `It is not known how this execution ended. ${last.detail ?? ''}`.trim()
        );
      } else if (last.outputs_incomplete && shown && last === output) {
        notes.push('Some outputs may be missing.');
      }
    }
    if (!active && output) {
      const { request_id, document_updated } = output;
      const missing =
        this._missing.get(id)?.request === request_id
          ? this._missing.get(id)
          : undefined;
      if (
        missing ||
        (!this._isShared &&
          !shown &&
          this._seen.get(id) !== request_id &&
          document_updated === false)
      ) {
        const isGone =
          missing?.isGone ||
          this._queue.expired.some(result => result.request_id === request_id);
        const isUnsure = !!missing?.isUnsure;
        kept = !isGone;
        if (isUnsure) {
          where = 'unsure';
          notes.push(
            'It is not known whether the cell shows the outputs of the last execution.'
          );
          if (isGone) {
            notes.push('The server does not keep its outputs any more.');
          }
        } else if (isGone) {
          notes.push(
            'The outputs of the last execution did not come, and the server does not keep them any more.'
          );
        } else if (!this._isShared || document_updated === false) {
          notes.push(
            'The outputs of the last execution are kept on the server, not in this notebook.'
          );
        } else {
          where = document_updated ? 'elsewhere' : 'unsure';
          notes.push(
            'The outputs of the last execution did not come to this page.'
          );
          if (document_updated) {
            notes.push('Reload it to see them.');
          }
        }
      }
    }
    const text = notes.join(' ');
    let element = childOf(cell, NOTE_CLASS);
    if (!text) {
      element?.remove();
      return;
    }
    const key = `${kept ? output!.request_id : ''} ${text}`;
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
          output!,
          this._panel.content.rendermime,
          cell,
          where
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

  /** Whether the document has all that the server wrote of a run. */
  private _hasRun({ cell_id, request_id }: IResult): boolean {
    const { sharedModel } = this._panel.context.model;
    return lastRunOf(sharedModel, cell_id) === request_id;
  }

  /** A cell of a notebook that is not shared may have got what is missing. */
  private _look(cell: CodeCell): void {
    const id = cell.model.sharedModel.getId();
    const last = this._queue.lastDelivered(id);
    if (
      this._isShared ||
      !last ||
      this._missing.get(id)?.request !== last.request_id ||
      cell.model.sharedModel.execution_count !== last.execution_count
    ) {
      return;
    }
    clearTimeout(this._again.get(id));
    this._again.set(
      id,
      setTimeout(() => {
        this._again.delete(id);
        void this._check(last);
      }, AGAIN)
    );
  }

  /** The outputs of a run are in its cell, or were: nothing is to be told. */
  private _confirm(result: IResult): void {
    const { cell_id, request_id } = result;
    this._seen.set(cell_id, request_id);
    if (this._missing.get(cell_id)?.request === request_id) {
      this._missing.delete(cell_id);
    }
    this._queue.setMissed(result, false);
    this._update();
  }

  private _onPut(_sender: unknown, result: IResult): void {
    this._confirm(result);
  }

  private _onCleared(_sender: unknown, { cell }: { cell: Cell }): void {
    // It is told of every notebook, and a copy has the same cell ids. Another
    // view of this one has other widgets, of the same models.
    const { widgets } = this._panel.content;
    if (!widgets.some(({ model }) => model === cell.model)) {
      return;
    }
    this._userClears.set(cell.model, this._userClearsOf(cell) + 1);
  }

  /** How often the user cleared the outputs of a cell in this page. */
  private _userClearsOf(cell: Cell): number {
    return this._userClears.get(cell.model) ?? 0;
  }

  private _newFollowed(cell: CodeCell): IFollowed {
    return {
      cellId: cell.model.sharedModel.getId(),
      count: 0,
      clears: 0,
      hidden: 0,
      userClears: this._userClearsOf(cell)
    };
  }

  /**
   * What is to be shown of the outputs of a request, as the server has them.
   *
   * What the user cleared is told by its place, not by what it is: a display
   * may change, and the code may clear the outputs and print the same again.
   */
  private _wanted(cell: CodeCell, followed: IFollowed, result: IResult): any[] {
    const outputs = result.outputs ?? [];
    const { clears = 0 } = result;
    const userClears = this._userClearsOf(cell);
    if (followed.userClears !== userClears) {
      followed.hidden = followed.count;
    }
    if (followed.clears !== clears) {
      followed.hidden = 0;
    }
    Object.assign(followed, { userClears, clears, count: outputs.length });
    return normalizeServerOutputs(outputs.slice(followed.hidden));
  }

  private _onEnded(_sender: NotebookQueue, result: IResult): void {
    const { request_id: id, cell_id } = result;
    this._live.set(cell_id, id);
    const followed = this._outputs.get(id);
    this._outputs.delete(id);
    this._followed.delete(id);
    const cell = this._cell(cell_id);
    if (!cell) {
      return;
    }
    if (
      !this._isShared &&
      this._queue.lastDelivered(cell_id)?.request_id === id
    ) {
      void this._write(cell, result, followed);
    } else if (!this._isShared) {
      this._rest(cell);
    }
  }

  /** A run that this page followed is over, and nothing is written of it. */
  private _rest(cell: CodeCell): void {
    const { sharedModel } = cell.model;
    if (!cell.isDisposed && !this._delivered(sharedModel.getId())) {
      sharedModel.executionState = 'idle';
    }
  }

  /** Look whether the last run of a cell came to it, now or later. */
  private _expect(id: string): void {
    const last = this._queue.lastDelivered(id);
    if (
      !last ||
      this._seen.get(id) === last.request_id ||
      // As far as the queue tells: the results may know better.
      this._delivered(id)
    ) {
      return;
    }
    if (this._isShared) {
      this._expectShared(last);
    } else if (this._isNews(last, 'ended')) {
      if (
        last.execution_count !== null &&
        this._writes.get(id) !== last.request_id
      ) {
        this._recall(last);
      }
    }
  }

  /** Whether this was not known of the last run of its cell. */
  private _isNews({ cell_id, request_id }: IResult, what: string): boolean {
    const known = `${request_id} ${what}`;
    const isNews = this._known.get(cell_id) !== known;
    this._known.set(cell_id, known);
    return isNews;
  }

  private _expectShared(last: IResult): void {
    const { cell_id: id, request_id, document_updated } = last;
    // What the server knows of its document may change.
    const isThere = this._queue.isInDocument(last);
    const isMissing = this._missing.get(id)?.request === request_id;
    if (this._hasRun(last)) {
      this._confirm(last);
    } else if (document_updated === false) {
      if (this._isNews(last, 'not written')) {
        this._miss(last, {});
      }
    } else if (document_updated === null) {
      // Of an older one, the notebook has what it has.
      if (this._live.get(id) === request_id && this._isNews(last, 'unsure')) {
        this._awaitSoon(last);
      }
    } else if (isThere === false) {
      this._isNews(last, 'not there');
      if (isMissing) {
        // Its document has nothing to bring any more.
        this._missing.delete(id);
        this._queue.setMissed(last, false);
        this._update();
      }
    } else if (
      this._isNews(last, isThere ? 'there' : 'not known') &&
      !isMissing
    ) {
      this._awaitSoon(last);
    }
  }

  private _awaitSoon(result: IResult): void {
    const { request_id } = result;
    if (!this._awaited.has(request_id)) {
      this._awaited.add(request_id);
      setTimeout(() => {
        this._awaited.delete(request_id);
        void this._await(result);
      }, MISSING);
    }
  }

  /** Tell when the shared document did not bring a run in time. */
  private async _await(result: IResult): Promise<void> {
    const cell = this._cell(result.cell_id);
    const isOver = (): boolean =>
      !cell || this._isOver(cell, result) || this._hasRun(result);
    if (isOver()) {
      return;
    }
    try {
      // Another may have run since; or the result is not kept.
      await this._queue.review();
    } catch {
      this._awaitSoon(result);
      return;
    }
    if (
      !isOver() &&
      (result.document_updated === null || this._queue.isInDocument(result))
    ) {
      this._miss(result, {});
    }
  }

  /**
   * Look whether a notebook that is not shared has a run that this page did not
   * write. If its number is there, it may be that of a run before a restart.
   */
  private _recall(result: IResult): void {
    const cell = this._cell(result.cell_id);
    if (!cell) {
      return;
    }
    const outputs = cell.model.sharedModel.getOutputs();
    if (
      !this._queue.isNew(result) &&
      cell.model.sharedModel.execution_count === result.execution_count &&
      outputs.length === result.outputs_count &&
      textLength(outputs) === result.outputs_length
    ) {
      // It was saved with the notebook. Not all of them are read to be sure.
      this._confirm(result);
    } else {
      void this._check(result);
    }
  }

  /** Tell when a notebook that is not shared does not have a run. */
  private async _check(result: IResult): Promise<void> {
    const cell = this._cell(result.cell_id);
    if (!cell || this._isSettled(cell, result)) {
      return;
    }
    if (this._hasNumber(cell, result)) {
      // A few at a time: they may be long, and many.
      const slot = (this._compared += 1) % COMPARISONS;
      this._comparisons[slot] = Promise.resolve(this._comparisons[slot]).then(
        () => this._compare(cell, result)
      );
      return;
    }
    // It may be the number of a later run; or the result is not kept.
    await this._queue.review().catch(() => undefined);
    if (!this._isSettled(cell, result) && !this._hasNumber(cell, result)) {
      this._miss(result, {});
    }
  }

  private _hasNumber(cell: CodeCell, { execution_count }: IResult): boolean {
    return cell.model.sharedModel.execution_count === execution_count;
  }

  /** Whether it is known by now what the cell has, or it does not matter. */
  private _isSettled(cell: CodeCell, result: IResult): boolean {
    const { cell_id, request_id } = result;
    return (
      this._isOver(cell, result) ||
      this._seen.get(cell_id) === request_id ||
      // Its outputs are on their way.
      (this._writes.get(cell_id) === request_id &&
        this._missing.get(cell_id)?.request !== request_id)
    );
  }

  /** Compare what a cell shows with the outputs of its last run. */
  private async _compare(cell: CodeCell, result: IResult): Promise<void> {
    if (this._isSettled(cell, result)) {
      return;
    }
    const full = await this._result(cell, result);
    if (this._isSettled(cell, result)) {
      return;
    }
    if (full === null || full === 'gone') {
      this._miss(result, { isUnsure: true, isGone: full === 'gone' });
      return;
    }
    const [shown, outputs] = [
      cell.model.sharedModel.getOutputs(),
      full.outputs ?? []
    ].map(normalizeServerOutputs);
    if (this._hasNumber(cell, result) && JSONExt.deepEqual(shown, outputs)) {
      this._confirm(result);
    } else {
      this._miss(result, {});
    }
  }

  /** Tell that the outputs of a run did not come. */
  private _miss(
    result: IResult,
    { isUnsure = false, isGone = false }: Partial<IMissing>
  ): void {
    const { cell_id, request_id } = result;
    this._missing.set(cell_id, { request: request_id, isUnsure, isGone });
    this._queue.setMissed(result, true);
    this._update();
  }

  /** The server does not know how a request ended: nothing more comes of it. */
  private _onForgotten(_sender: NotebookQueue, id: string): void {
    const followed = this._outputs.get(id);
    this._outputs.delete(id);
    this._followed.delete(id);
    const cell = followed && this._cell(followed.cellId);
    if (cell && !this._isShared && !this._delivered(followed.cellId)) {
      cell.model.sharedModel.executionState = 'idle';
    }
  }

  /** The request that runs in a cell; one the kernel was not given does not yet. */
  private _delivered(cellId: string): IRequest | null {
    const active = this._queue.cells().get(cellId)?.active;
    return active && active.delivered !== false ? active : null;
  }

  /** Show the outputs of a running cell in a notebook this page writes. */
  private async _follow(cell: CodeCell, request: IRequest): Promise<void> {
    const id = request.request_id;
    if (this._followed.has(id) || !this._isFollowed(cell, id)) {
      return;
    }
    this._followed.add(id);
    const { sharedModel } = cell.model;
    const followed: IFollowed = {
      ...this._newFollowed(cell),
      // Of a cell that was moved, what was cleared before stays so.
      ...this._outputs.get(id),
      userClears: this._userClearsOf(cell)
    };
    this._outputs.set(id, followed);
    this._newest.set(followed.cellId, {
      generation: this._queue.queue?.generation,
      seq: request.seq
    });
    cell.outputArea.model.clear();
    sharedModel.execution_count = null;
    sharedModel.executionState = 'running';
    let previous: any[] | undefined;
    for (let delay = FOLLOW; ; delay = Math.min(delay * 2, MAX_FOLLOW)) {
      if (!this._isFollowed(cell, id)) {
        // `_write` has the last word; a cell that is moved is followed anew.
        this._followed.delete(id);
        return;
      }
      try {
        const client = await this._queue.client();
        const kernelId = this._queue.kernelId!;
        const result = await client.running(kernelId, id, 'all');
        // The answer may come when the cell runs again, or is over.
        if (this._isFollowed(cell, id) && result.ended === null) {
          const outputs = this._wanted(cell, followed, result);
          reconcileOutputSnapshot(cell, outputs, previous);
          previous = outputs;
        }
      } catch {
        // The next look, or the result, makes up for it.
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  /** Whether a cell runs this request. */
  private _isFollowed(cell: CodeCell, requestId: string): boolean {
    const id = cell.model.sharedModel.getId();
    return !cell.isDisposed && this._delivered(id)?.request_id === requestId;
  }

  /** Whether this page showed a later run in the cell: that one's result is late. */
  private _isPast({ cell_id, generation, seq }: IResult): boolean {
    const newest = this._newest.get(cell_id);
    return (
      !!newest &&
      (newest.generation === generation
        ? newest.seq > seq
        : newest.generation === this._queue.queue?.generation)
    );
  }

  /** Whether a cell runs again, or ran again, or is gone. */
  private _isOver(cell: CodeCell, { cell_id, request_id }: IResult): boolean {
    return (
      cell.isDisposed ||
      this._panel.isDisposed ||
      this._queue.lastDelivered(cell_id)?.request_id !== request_id ||
      !!this._delivered(cell_id)
    );
  }

  /**
   * The outputs of a run; `gone` if the server does not keep them any more, and
   * null if they are of no use, or cannot be had.
   */
  private async _result(
    cell: CodeCell,
    result: IResult
  ): Promise<IResult | 'gone' | null> {
    let failures = 0;
    for (let delay = FOLLOW; ; delay = Math.min(delay * 2, MAX_WRITE)) {
      try {
        const client = await this._queue.client();
        return await client.result(result.request_id, 'all');
      } catch (error) {
        if (!isUnreachable(error)) {
          failures += 1;
        }
        if (error instanceof RequestError && error.status === 410) {
          return 'gone';
        }
        if (!mayReadLater(error) || failures >= MAX_FAILURES) {
          return null;
        }
      }
      await new Promise(resolve => setTimeout(resolve, delay));
      if (this._isOver(cell, result)) {
        return null;
      }
    }
  }

  /** Give a cell of a notebook that is not shared the outputs of a run. */
  private async _write(
    cell: CodeCell,
    result: IResult,
    followed = this._newFollowed(cell)
  ): Promise<void> {
    this._writes.set(result.cell_id, result.request_id);
    const isOpen = (): boolean =>
      !this._isOver(cell, result) && !this._isPast(result);
    // What was cleared while it ran; from here on, a clear is about all of it.
    if (followed.userClears !== this._userClearsOf(cell)) {
      followed.hidden = followed.count;
      followed.userClears = this._userClearsOf(cell);
    }
    const full = await this._result(cell, result);
    if (!isOpen()) {
      this._rest(cell);
      return;
    }
    cell.model.sharedModel.executionState = 'idle';
    if (!full || full === 'gone') {
      this._miss(result, { isGone: full === 'gone' });
      return;
    }
    // The user has the last word. The result is still on the server.
    if (followed.userClears === this._userClearsOf(cell)) {
      const outputs = this._wanted(cell, followed, full);
      if (!this._shows(cell, outputs, full)) {
        applyResult(cell, outputs, full.execution_count);
      }
      this._confirm(result);
    }
  }

  /** Whether a cell shows a run as it is on the server. */
  private _shows(
    { model: { sharedModel } }: CodeCell,
    outputs: any[],
    { execution_count }: IResult
  ): boolean {
    return (
      sharedModel.execution_count === execution_count &&
      JSONExt.deepEqual(sharedModel.getOutputs(), outputs)
    );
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
  /** The cells whose changes are followed, and how to stop. */
  private _watched = new Map<CodeCell, () => void>();
  private _queuedPrompts = new WeakSet<CodeCell>();
  private _prompts = new Map<string, IPrompt>();
  private _followed = new Set<string>();
  /** By request, until it ends. */
  private _outputs = new Map<string, IFollowed>();
  /** The last run this page showed as it ran, by cell. */
  private _newest = new Map<
    string,
    { generation: string | undefined; seq: number }
  >();
  private _userClears = new WeakMap<ICellModel, number>();
  /** By cell, the last request whose outputs were in the notebook at some time. */
  private _seen = new Map<string, string>();
  /** The last one whose outputs did not come. */
  private _missing = new Map<string, IMissing>();
  /** The cells to look at again, as they changed. */
  private _again = new Map<string, ReturnType<typeof setTimeout>>();
  private _comparisons: Promise<void>[] = [];
  private _compared = 0;
  /** The last one that this page wrote, or tried to. */
  private _writes = new Map<string, string>();
  /** The last one that this page knows of, and what it knew of it. */
  private _known = new Map<string, string>();
  /** The requests that the shared document gets some time to bring. */
  private _awaited = new Set<string>();
  /** The last one that ended while this page was open. */
  private _live = new Map<string, string>();
  private _stale = new WeakMap<
    CodeCell,
    { request: string; time: number; read: number }
  >();
}

interface ICellStatus {
  text: string;
  queued?: boolean;
}

/** What the queue says of a cell, in a few words. */
export function statusOf(
  cell: CodeCell,
  state: ICellInQueue | undefined,
  edit: EditState | null = null
): ICellStatus {
  if (!state) {
    return { text: '' };
  }
  if (state.active?.state === 'waiting_input') {
    return { text: 'Waiting for input' };
  }
  if (state.sending) {
    return { text: state.sending === 'sending' ? 'Sending…' : 'Not confirmed' };
  }
  if (state.queued > 0) {
    const queued = state.queued > 1 ? `Queued (${state.queued})` : 'Queued';
    return {
      queued: true,
      text: edit ? `${queued}, ${EDIT_STATES[edit]}` : queued
    };
  }
  // Its prompt says it, unless the page did not hear of it.
  return {
    text:
      state.active && cell.model.executionState !== 'running' ? 'Running' : ''
  };
}

function childOf(cell: CodeCell, name: string): HTMLElement | null {
  for (const child of Array.from(cell.node.children)) {
    if (child.classList.contains(name)) {
      return child as HTMLElement;
    }
  }
  return null;
}
