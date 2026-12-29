/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { CellChange } from '@jupyter/ydoc';
import { Cell, CodeCell, ICellModel } from '@jupyterlab/cells';
import { NotebookActions, type NotebookPanel } from '@jupyterlab/notebook';
import { JSONExt } from '@lumino/coreutils';
import type { Panel } from '@lumino/widgets';
import { cellDigest } from './digest';
import { EXECUTION_METADATA_KEY, executionOf } from './executionMetadata';
import { showInput } from './inputPrompt';
import type { ICellInQueue, NotebookQueue } from './notebookQueue';
import {
  isMixed,
  normalizeServerOutputs,
  reconcileOutputSnapshot,
  StalledOutputs,
  untilShown
} from './outputReconciliation';
import {
  IRequest,
  IResult,
  isUnreachable,
  mayReadLater
} from './requestServer';
import { EDIT_STATES, EditState, QueueEdits } from './queueEdits';
import { applyResult, showResult } from './resultDialog';
import { SharedRuns } from './sharedRuns';
import { isOutputRecoveryEnabled } from './settings';

/** Milliseconds the outputs may take to come through the shared document. */
const SHARED = 2000;
/** The same, before the user is told that they did not. */
const MISSING = 10_000;
/** Between two looks at the outputs of a running cell, in the page's own copy. */
const FOLLOW = 100;
const MAX_FOLLOW = 1000;
/** The same for a result, while the server cannot be reached. */
const MAX_WRITE = 30_000;
/** How often the server may fail to give a result before it is left there. */
const MAX_FAILURES = 10;
/** How often a page writes the outputs of one run in a shared notebook. */
const MAX_WRITES = 5;
/** How often it looks whether they are there. */
const MAX_LOOKS = 20;
/** The same for a run that it only knows to be there. */
const MAX_UNSEEN = 4;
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

/** What this page knows of a request it follows; its outputs are not kept. */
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
  /** How often a shared notebook lost them since the last look. */
  emptied: number;
  /** How often that was the code, as the server said at the last look. */
  known: number;
}

/** The outputs of the last run of a cell, as this page left them in a shared notebook. */
interface IWritten {
  result: IResult;
  followed: IFollowed;
  /** How often this page wrote them. */
  times: number;
  /** What the server had, and what the cell made of it. */
  outputs: any[];
  shown: any[];
  /** Whether they are being looked at. */
  busy: boolean;
}

/** The views of a notebook in a page have the same models. */
const runs = new SharedRuns();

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
    _queue.forgotten.connect(this._onForgotten, this);
    _panel.content.modelContentChanged.connect(this._update, this);
    _panel.disposed.connect(this._onDisposed, this);
    NotebookActions.outputCleared.connect(this._onCleared, this);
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
    this._queue.forgotten.disconnect(this._onForgotten, this);
    NotebookActions.outputCleared.disconnect(this._onCleared, this);
    // The cells of a notebook outlive one of its views.
    [...this._watched.values()].forEach(unwatch => unwatch());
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
    const { queue, readAt, returns } = this._queue;
    const isBack = returns !== this._returns;
    this._returns = returns;
    for (const cell of this._panel.content.widgets) {
      if (!(cell instanceof CodeCell)) {
        continue;
      }
      this._watch(cell);
      if (queue) {
        runs.settle(cell.model, readAt, queue.time);
      }
      const written = this._written.get(cell.model);
      if (isBack && written?.outputs.some(isDisplay)) {
        // Another cell may have updated it before the document had it.
        this._lookAgain(cell, written);
      }
      const id = cell.model.sharedModel.getId();
      const state = states.get(id);
      const edit = state ? this._edits.stateOf(cell.model.sharedModel) : null;
      this._drawStatus(cell, statusOf(cell, state, edit));
      this._drawNotes(cell, id, state?.active ?? null);
      this._drawInput(cell, id, state?.active ?? null);
      this._reset(cell, state?.active ?? null);
      // Until the kernel has it, the cell keeps what it shows.
      const delivered = this._delivered(id);
      if (delivered && this._pageWrites) {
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
    };
    this._watched.set(cell, unwatch);
    sharedModel.changed.connect(look);
    cell.disposed.connect(unwatch);
    this._look(cell);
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
      const { request_id } = output;
      kept =
        !shown &&
        this._seen.get(id) !== request_id &&
        (output.document_updated === false ||
          this._missing.get(id) === request_id);
      if (shown) {
        this._seen.set(id, request_id);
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

  private get _isShared(): boolean {
    return !!this._panel.context.model.collaborative;
  }

  /** Keep what the document did to a cell, for the outputs this page writes. */
  private _look(cell: CodeCell): void {
    const { model } = cell;
    if (!this._isShared || this._panel.isDisposed || runs.isWriting(model)) {
      return;
    }
    const outputs = model.sharedModel.getOutputs();
    const running = executionOf(cell);
    const written = this._written.get(model);
    // Once the run is over, a page that takes out what is there twice leaves
    // the rest; a user leaves nothing.
    const isKept =
      outputs.length > 0 && !!written && !this._isOver(cell, written.result);
    runs.look(model, running, outputs.length, this._queue.reads, isKept);
    const count = model.sharedModel.execution_count;
    if (
      written &&
      (isMixed(outputs, written.outputs) ||
        // A cell that is cleared, or starts, has neither outputs nor a number.
        (count === null
          ? outputs.length > 0 && !running
          : count !== written.result.execution_count))
    ) {
      // Another page wrote too, them or those of an earlier run, and that comes
      // only now. One of the pages is the first to see it.
      this._lookAgain(cell, written);
    }
  }

  /** Compare soon what this page left in a cell with the result. */
  private _lookAgain(cell: CodeCell, written: IWritten): void {
    if (written.busy) {
      return;
    }
    written.busy = true;
    setTimeout(
      () => {
        // Unless a later run took its place.
        if (this._written.get(cell.model) === written) {
          void this._recover(cell, written.result, written.followed);
        }
      },
      SHARED * (1 + Math.random())
    );
  }

  private _onCleared(_sender: unknown, { cell }: { cell: Cell }): void {
    // It is told of every notebook, and a copy has the same cell ids. Another
    // view of this one has other widgets, of the same models.
    const { widgets } = this._panel.content;
    if (!widgets.some(({ model }) => model === cell.model)) {
      return;
    }
    this._userClears.set(cell.model, this._userClearsOf(cell) + 1);
    if (this._isShared) {
      // The document may be ahead of what the server told this page: nobody
      // knows how much was cleared. It brings what comes next.
      runs.clear(cell.model, this._queue.reads);
      if (this._pageWrites) {
        // What starts after this read is not concerned.
        this._queue.refresh();
      }
    }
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
      known: 0,
      hidden: 0,
      userClears: this._userClearsOf(cell),
      emptied: 0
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

  /** Give up on a request whose outputs went, if its code did not clear them. */
  private _judge(cell: CodeCell, followed: IFollowed, result: IResult): void {
    const { request_id, emptied = 0 } = result;
    if (followed.emptied > 0 && followed.emptied > emptied - followed.known) {
      runs.leave(cell.model, request_id);
    }
    Object.assign(followed, { emptied: 0, known: emptied });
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
    if (this._pageWrites) {
      if (this._queue.lastDelivered(cell_id)?.request_id === id) {
        if (!this._isShared) {
          void this._write(cell, result, followed);
        } else if (this._recovered.get(cell.model) !== id) {
          void this._recover(cell, result, followed);
        }
      }
    } else if (
      this._queue.lastRun(cell_id)?.request_id === id &&
      result.execution_count !== null
    ) {
      setTimeout(() => this._miss(result), MISSING);
    }
  }

  /** Tell that the outputs of a run did not come, if that is so. */
  private _miss({ cell_id, request_id }: IResult): void {
    if (
      this._queue.lastDelivered(cell_id)?.request_id === request_id &&
      this._seen.get(cell_id) !== request_id
    ) {
      this._missing.set(cell_id, request_id);
      this._update();
    }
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
    const { model } = cell;
    const { sharedModel } = model;
    const followed: IFollowed = {
      ...this._newFollowed(cell),
      // Of a cell that was moved, what was cleared before stays so.
      ...this._outputs.get(id),
      userClears: this._userClearsOf(cell)
    };
    this._outputs.set(id, followed);
    if (!this._isShared) {
      this._newest.set(followed.cellId, {
        generation: this._queue.queue?.generation,
        seq: request.seq
      });
      cell.outputArea.model.clear();
      sharedModel.execution_count = null;
      sharedModel.executionState = 'running';
    }
    // Not the same in all the pages: one of them writes, and the others see it.
    const stalled = this._isShared
      ? new StalledOutputs(SHARED * (1 + Math.random()))
      : null;
    let previous: any[] | undefined;
    for (let delay = FOLLOW; ; delay = Math.min(delay * 2, MAX_FOLLOW)) {
      if (!this._isFollowed(cell, id)) {
        // `_write` has the last word; a cell that is moved is followed anew.
        this._followed.delete(id);
        return;
      }
      // Asked after that: the answer knows of what the code cleared by then.
      followed.emptied += runs.takeEmptied(model, id);
      const changes = runs.changes(model);
      try {
        const client = await this._queue.client();
        const kernelId = this._queue.kernelId!;
        const result = await client.running(kernelId, id, 'all');
        let isOurs = true;
        if (this._isShared) {
          this._judge(cell, followed, result);
          const whole = runs.isWhole(model, id, result.started);
          if (whole === false) {
            // The document brings what comes next, or the server keeps it.
            return;
          }
          isOurs =
            whole === true &&
            result.is_latest === true &&
            changes === runs.changes(model);
        }
        // The answer may come when the cell runs again, or is over.
        if (isOurs && this._isFollowed(cell, id) && result.ended === null) {
          const outputs = this._wanted(cell, followed, result);
          if (stalled?.check(sharedModel.getOutputs(), outputs) ?? true) {
            runs.write(model, () => {
              reconcileOutputSnapshot(cell, outputs, previous);
              return sharedModel.getOutputs().length;
            });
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

  /** Whether a cell runs this request, and this page may write its outputs. */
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

  /** The outputs of a run; null if they are of no use, or cannot be had. */
  private async _result(
    cell: CodeCell,
    result: IResult
  ): Promise<IResult | null> {
    let failures = 0;
    for (let delay = FOLLOW; ; delay = Math.min(delay * 2, MAX_WRITE)) {
      try {
        const client = await this._queue.client();
        return await client.result(result.request_id, 'all');
      } catch (error) {
        if (!isUnreachable(error)) {
          failures += 1;
        }
        // It is not kept any more, or it cannot be read.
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
    const isOpen = (): boolean =>
      !this._isOver(cell, result) && !this._isPast(result);
    // What was cleared while it ran; from here on, a clear is about all of it.
    if (followed.userClears !== this._userClearsOf(cell)) {
      followed.hidden = followed.count;
      followed.userClears = this._userClearsOf(cell);
    }
    const full = await this._result(cell, result);
    if (!isOpen()) {
      return;
    }
    cell.model.sharedModel.executionState = 'idle';
    if (!full) {
      this._miss(result);
      return;
    }
    // The user has the last word. The result is still on the server.
    if (followed.userClears === this._userClearsOf(cell)) {
      const outputs = this._wanted(cell, followed, full);
      if (!this._shows(cell, outputs, full)) {
        applyResult(cell, outputs, full.execution_count);
      }
    }
  }

  /**
   * Give a cell of a shared notebook the outputs of its last run, if neither
   * the server nor another page does. See `SharedRuns` for when that is safe.
   */
  private async _recover(
    cell: CodeCell,
    result: IResult,
    followed = this._newFollowed(cell)
  ): Promise<void> {
    const { model } = cell;
    const { request_id: id, started } = result;
    this._recovered.set(model, id);
    let written: Omit<IWritten, 'busy'> | undefined = this._written.get(model);
    if (written?.result.request_id !== id) {
      this._written.delete(model);
      written = undefined;
      await untilShown(cell, result, SHARED);
    }
    let isPast = false;
    for (let looks = 0; looks < MAX_LOOKS; looks++) {
      if (
        this._isOver(cell, result) ||
        runs.isWhole(model, id, started) === false
      ) {
        break;
      }
      // All that is known of the cell is from before the question.
      followed.emptied += runs.takeEmptied(model, id);
      const changes = runs.changes(model);
      const full = await this._result(cell, result);
      if (!full) {
        this._miss(result);
      }
      if (!full?.is_latest || this._isOver(cell, result)) {
        isPast = full?.is_latest === false;
        break;
      }
      this._judge(cell, followed, full);
      if (runs.isWhole(model, id, started) && changes === runs.changes(model)) {
        const outputs = normalizeServerOutputs(full.outputs ?? []);
        if (this._shows(cell, outputs, full, written)) {
          model.sharedModel.executionState = 'idle';
          written ??= { result, followed, times: 0, outputs, shown: outputs };
          this._written.set(model, { ...written, busy: false });
          return;
        }
        const times = (written?.times ?? 0) + 1;
        if (times > MAX_WRITES) {
          break;
        }
        runs.write(model, () => {
          applyResult(cell, outputs, full.execution_count);
          return model.sharedModel.getOutputs().length;
        });
        const shown = model.sharedModel.getOutputs();
        written = { result, followed, times, outputs, shown };
        this._written.set(model, { ...written, busy: true });
      }
      // Another page may have written the same at the same time, or the server
      // after all: the outputs are there twice. One page is the first to see.
      // If they did so at the same time again, they take more different times.
      const spread = 2 ** Math.min(written?.times ?? 0, 3);
      await new Promise(resolve =>
        setTimeout(resolve, SHARED * (1 + Math.random() * spread))
      );
    }
    if (this._written.get(model)?.result.request_id === id) {
      this._written.delete(model);
    }
    void this._recoverNext(cell, result, isPast);
  }

  /**
   * Go on with a later run of a cell than one this page may have written.
   *
   * It may know nothing of it, if it began and ended between two looks at the
   * queue. One that is in the queue comes here once it ends.
   *
   * @param isSure Whether there is one
   */
  private async _recoverNext(
    cell: CodeCell,
    { cell_id, request_id }: IResult,
    isSure: boolean
  ): Promise<void> {
    if (isSure) {
      this._queue.refresh();
    }
    for (let looks = 0; looks < (isSure ? MAX_UNSEEN : 1); looks++) {
      if (cell.isDisposed || this._panel.isDisposed) {
        return;
      }
      const last = this._queue.lastDelivered(cell_id);
      if (this._delivered(cell_id)) {
        return;
      }
      if (last && last.request_id !== request_id) {
        if (this._recovered.get(cell.model) !== last.request_id) {
          await this._recover(cell, last);
        }
        return;
      }
      if (isSure) {
        await this._queue.review().catch(() => undefined);
        await new Promise(resolve => setTimeout(resolve, SHARED));
      }
    }
  }

  /** Whether a cell shows a run as it is on the server. */
  private _shows(
    cell: CodeCell,
    outputs: any[],
    { execution_count }: IResult,
    written?: Pick<IWritten, 'outputs' | 'shown'>
  ): boolean {
    const shown = cell.model.sharedModel.getOutputs();
    return (
      cell.model.sharedModel.execution_count === execution_count &&
      (JSONExt.deepEqual(shown, outputs) ||
        // As the model of the cell made it.
        (!!written &&
          JSONExt.deepEqual(outputs, written.outputs) &&
          JSONExt.deepEqual(shown, written.shown)))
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
  private _returns = 0;
  /** The cells whose changes are followed, and how to stop. */
  private _watched = new Map<CodeCell, () => void>();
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
  private _written = new WeakMap<ICellModel, IWritten>();
  /** The last request that `_recover` was asked for, by cell. */
  private _recovered = new WeakMap<ICellModel, string>();
  /** By cell, the last request whose outputs were in the notebook at some time. */
  private _seen = new Map<string, string>();
  /** The last one whose outputs did not come. */
  private _missing = new Map<string, string>();
  /** The last one that ended while this page was open. */
  private _live = new Map<string, string>();
  private _stale = new WeakMap<
    CodeCell,
    { request: string; time: number; read: number }
  >();
}

/** Whether another cell may update an output. */
function isDisplay({ output_type }: any): boolean {
  return output_type === 'display_data' || output_type === 'execute_result';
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
