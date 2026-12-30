/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { ISessionContext } from '@jupyterlab/apputils';
import type { INotebookModel } from '@jupyterlab/notebook';
import type { ServerConnection } from '@jupyterlab/services';
import { PromiseDelegate, UUID } from '@lumino/coreutils';
import type { IDisposable } from '@lumino/disposable';
import { ISignal, Signal } from '@lumino/signaling';
import {
  IAccepted,
  ICellToRun,
  IEditedCell,
  IExpired,
  IQueue,
  IRequest,
  IResult,
  ISeenCell,
  isLostAnswer,
  isUnreachable,
  mayReadLater,
  MAX_BATCH,
  QueueClient,
  RequestError
} from './requestServer';
import { codeDigest } from './digest';
import type { KernelSubmissionQueue } from './submissionQueue';

/** Milliseconds between two reads of the queue: while it moves, and at rest. */
const FAST = 100;
const SLOW = 1000;
const IDLE = 5000;
/** Milliseconds added for each request listed: a long list is read less often. */
const PER_REQUEST = 2;
/** The same after errors: the first, and at most. */
const RETRY = 500;
const MAX_RETRY = 30_000;
/** How long a restart is waited for. */
const RESTART = 30_000;
/** Ended requests asked for at once: they are named in the URL. */
const MAX_NAMED = 50;
/** How often the result of a request that is gone is asked for. */
const MAX_MISSES = 10;
/** How often a change is made anew when the queue changed meanwhile. */
const MAX_CHANGES = 5;
/** Milliseconds after an end before looking at how its result was kept. */
const REVIEW = 2500;
/** The same while there is always more to look at. */
const MAX_REVIEW = 15_000;
/** Seconds before the notebook was opened that count as after: clocks are not exact. */
const MARGIN = 1;

/** Why a cell was not queued, or is not known to be. */
export type Refusal =
  /** The kernel was restarted or changed after the user asked. */
  | 'restarted'
  /** The server has no room for it. */
  | 'limit'
  /** The server refused it for another reason. */
  | 'error'
  /** The user gave up on it before it was sent. */
  | 'discarded'
  /** One before it was refused. */
  | 'behind'
  /** Nobody can tell whether the server took it, or how it ended. */
  | 'unconfirmed'
  /** The notebook was closed. */
  | 'closed';

export type Outcome =
  | { kind: 'ended'; result: IResult }
  | { kind: 'refused'; reason: Refusal; error?: RequestError };

/** What the page knew when the user asked for an execution. */
export interface IGesture {
  kernelId: string | null;
  restarts: number;
  generation: { id: string; restarts: number } | null;
}

/** Cells that were refused, all for the same reason. */
export interface IRefused {
  reason: Refusal;
  error?: RequestError;
  cells: string[];
}

/** How a change of what waits was answered. */
export type ChangeOutcome =
  /**
   * Done; to the requests named, which may be none. `isPartial`: maybe to
   * others too, as the server does not remember how it answered. If it names
   * none then, nobody knows whether it changed anything.
   */
  | { requests: string[]; isPartial?: true }
  | {
      /**
       * `started`: it does not wait any more. `changed`: others change it too.
       * `late`: it was not made, and the server takes it no more.
       */
      reason: Refusal | 'started' | 'changed' | 'late';
      error?: RequestError;
    };

/** What the queue holds of a cell. */
export interface ICellInQueue {
  /** Not known to be accepted: not sent yet, or no answer came. */
  sending: 'sending' | 'unconfirmed' | null;
  queued: number;
  active: IRequest | null;
}

interface IOperation {
  gesture: IGesture;
  /** Its turn among all that the page sends about the kernel; to be given back. */
  turn: Promise<() => void>;
  unconfirmed: boolean;
  discarded: boolean;
}

interface IBatch extends IOperation {
  cells: ICellToRun[];
  /** Cells the server accepted, from the first. */
  accepted: number;
  outcomes: PromiseDelegate<Outcome>[];
  onAccepted: (index: number) => void;
}

/** A request that is changed, as it was before. */
interface IChanged {
  request_id: string;
  version: number;
  /** The digest of the code it is given; none when it is taken out. */
  digest?: string;
}

interface IPrepared {
  /** Of the requests known to wait, those it changes. */
  requests: IChanged[];
  /**
   * Whether it is about nothing but these requests, whenever it is made. The
   * server keeps no id of it: they tell what became of it.
   */
  named?: boolean;
  /** Whether it is about all that waits when it is made, known here or not. */
  isAll?: boolean;
  send: (
    client: QueueClient,
    kernelId: string,
    generation: string,
    operationId: string
  ) => Promise<string[]>;
}

interface IChange extends IOperation {
  /**
   * What to send, for the queue as it is when its turn comes; null when there
   * is nothing to change.
   */
  prepare: (queue: IQueue) => IPrepared | null;
  done: PromiseDelegate<ChangeOutcome>;
}

/** The answer to an input. */
interface IAnswer extends IOperation {
  request_id: string;
  input_id: string;
  /** Sends what the user typed, and is dropped then: it is sent once. */
  answer: ((client: QueueClient) => Promise<void>) | null;
  done: PromiseDelegate<void>;
}

type Operation = IBatch | IChange | IAnswer;

interface ITracked {
  kernelId: string;
  /** The last read that may have missed it. */
  since: number;
  misses: number;
  outcome?: PromiseDelegate<Outcome>;
}

interface INotSent {
  reason: Refusal;
  error?: RequestError;
}

type Sent = { accepted: IAccepted } | INotSent;

/**
 * The run queue of a notebook, followed from a page.
 *
 * The server decides what runs and when. This sends what the user asks for, in
 * order and once, reads the queue, and tells how each request ended.
 */
export class NotebookQueue implements IDisposable {
  constructor(
    readonly model: INotebookModel,
    readonly sessionContext: ISessionContext,
    private readonly _settings: ServerConnection.ISettings,
    private readonly _submissions: KernelSubmissionQueue
  ) {
    sessionContext.statusChanged.connect(this._onStatus, this);
    sessionContext.kernelChanged.connect(this._onKernel, this);
    sessionContext.disposed.connect(this.dispose, this);
    this._schedule(0);
  }

  get isDisposed(): boolean {
    return this._disposed;
  }

  /** Emitted when anything below may have changed. */
  get changed(): ISignal<this, void> {
    return this._changed;
  }

  /** Emitted with the id of one that ended, when the server does not know how. */
  get forgotten(): ISignal<this, string> {
    return this._forgotten;
  }

  /** Emitted once for each request seen in the queue that ended. */
  get ended(): ISignal<this, IResult> {
    return this._ended;
  }

  get refused(): ISignal<this, IRefused> {
    return this._refused;
  }

  /** Emitted with the ids of cells right before they are queued again. */
  get submitting(): ISignal<this, string[]> {
    return this._submitting;
  }

  /** The queue as last read; null while there is no kernel, or no answer. */
  get queue(): IQueue | null {
    return this._queue;
  }

  /** How many reads were started; `readAt` is the one `queue` comes from. */
  get reads(): number {
    return this._reads;
  }

  get readAt(): number {
    return this._applied;
  }

  /** Whether the runs are known that ended before the notebook was opened. */
  get loaded(): boolean {
    return this._loaded;
  }

  get kernelId(): string | null {
    return this.sessionContext.session?.kernel?.id ?? null;
  }

  /** Whether the server cannot be reached to send what the user asked for. */
  get troubled(): boolean {
    return this._troubled;
  }

  /** Whether what cannot be confirmed is that the kernel got an input. */
  get answering(): boolean {
    const [first] = this._operations;
    return !!first && 'answer' in first && first.unconfirmed;
  }

  /** The number of cells that are not known to be accepted. */
  get unsent(): number {
    return this._batches.reduce(
      (sum, { cells, accepted }) => sum + cells.length - accepted,
      0
    );
  }

  /** The number of changes that are not known to be made. */
  get changing(): number {
    return this._operations.length - this._batches.length;
  }

  /** The cells that are not known to be accepted, in order. */
  get sending(): ICellToRun[] {
    return this._batches.flatMap(batch => batch.cells.slice(batch.accepted));
  }

  private get _batches(): IBatch[] {
    return this._operations.filter((o): o is IBatch => 'cells' in o);
  }

  /** The last execution of a cell that ended, whichever page asked for it. */
  lastRun(cellId: string): IResult | undefined {
    return this._lastRuns.get(cellId);
  }

  /**
   * The last execution of a cell that the kernel was given: its outputs are
   * those of the cell. The last one may have failed before that.
   */
  lastDelivered(cellId: string): IResult | undefined {
    return this._lastDelivered.get(cellId);
  }

  /** The last executions of every cell, delivered or not. */
  get lastRuns(): IResult[] {
    return [
      ...new Set([...this._lastRuns.values(), ...this._lastDelivered.values()])
    ];
  }

  /** Whether an execution may have ended since the notebook was opened. */
  isNew({ request_id }: IResult): boolean {
    return !this._old.has(request_id);
  }

  /**
   * Whether the document of the server had the outputs of an execution as the
   * results were last read; null when it could not be read. One that is not open
   * there has nothing.
   */
  isInDocument({ request_id }: IResult): boolean | null {
    return this._inDocument.get(request_id) ?? null;
  }

  /** Emitted when a user put the outputs of an execution in its cell. */
  get wasPut(): ISignal<this, IResult> {
    return this._wasPut;
  }

  tellPut(result: IResult): void {
    this._wasPut.emit(result);
  }

  /** Whether the cell shows something else, although its number may be the same. */
  isMissed({ cell_id, request_id }: IResult): boolean {
    return this._missed.get(cell_id) === request_id;
  }

  /** Say whether the outputs of an execution are in its cell. */
  setMissed(result: IResult, isMissed: boolean): void {
    if (this.isMissed(result) === isMissed) {
      return;
    }
    if (isMissed) {
      this._missed.set(result.cell_id, result.request_id);
      if (this.isInDocument(result)) {
        this._reviewSoon(MAX_REVIEW);
      }
    } else {
      this._missed.delete(result.cell_id);
    }
    this._changed.emit();
  }

  /** The executions whose result the server does not keep any more. */
  get expired(): IExpired[] {
    return this._expired;
  }

  /** The cells that wait, run, or are being sent. */
  cells(): Map<string, ICellInQueue> {
    const cells = new Map<string, ICellInQueue>();
    const cell = (id: string): ICellInQueue => {
      let state = cells.get(id);
      if (!state) {
        state = { sending: null, queued: 0, active: null };
        cells.set(id, state);
      }
      return state;
    };
    for (const request of this._queue?.requests ?? []) {
      if (request.state === 'queued') {
        cell(request.cell_id).queued += 1;
      } else {
        cell(request.cell_id).active = request;
      }
    }
    for (const operation of this._batches) {
      for (const { cell_id } of operation.cells.slice(operation.accepted)) {
        const state = cell(cell_id);
        if (state.sending !== 'unconfirmed') {
          state.sending = operation.unconfirmed ? 'unconfirmed' : 'sending';
        }
      }
    }
    return cells;
  }

  /** To take when the user asks, and to give to `submit`. */
  gesture(): IGesture {
    return {
      kernelId: this.kernelId,
      restarts: this._restarts,
      generation: this._generation
    };
  }

  /**
   * Queue cells, after those asked for before and all or none of them.
   *
   * @returns For each cell, how it ended; it never rejects
   */
  submit(
    cells: ICellToRun[],
    gesture: IGesture,
    onAccepted: (index: number) => void = () => undefined
  ): Promise<Outcome>[] {
    this._submitting.emit(cells.map(cell => cell.cell_id));
    const outcomes = cells.map(() => new PromiseDelegate<Outcome>());
    this._add({
      ...this._operation(gesture),
      cells,
      accepted: 0,
      outcomes,
      onAccepted
    });
    return outcomes.map(outcome => outcome.promise);
  }

  /** Take out every cell that waits. The one that runs goes on. */
  stopAfterCurrent(): Promise<ChangeOutcome> {
    return this._change(queue => ({
      requests: queue.requests.filter(({ state }) => state === 'queued'),
      isAll: true,
      send: (client, kernelId, generation, operationId) =>
        client.stopAfterCurrent(kernelId, generation, operationId)
    }));
  }

  /** Take out one request, if it still waits. */
  remove(requestId: string): Promise<ChangeOutcome> {
    return this._change(({ requests }) => ({
      requests: requests.filter(r => r.request_id === requestId),
      named: true,
      send: async (client, kernelId, generation) => {
        await client.remove(kernelId, generation, requestId);
        return [requestId];
      }
    }));
  }

  /** Take out what waits of some cells. */
  removeCells(cellIds: string[]): Promise<ChangeOutcome> {
    return this._change(queue => {
      const cells = cellIds
        .map(id => seenCell(queue, id))
        .filter(cell => cell.requests.length > 0);
      return cells.length === 0
        ? null
        : {
            requests: cells.flatMap(({ requests }) => requests),
            send: (client, kernelId, generation, operationId) =>
              client.removeCells(kernelId, generation, operationId, cells)
          };
    });
  }

  /**
   * Change the code of cells that wait.
   *
   * @param edits What to change, asked when it is sent: the queue may have
   *   changed since, and so may the cells
   */
  edit(edits: (queue: IQueue) => IEditedCell[]): Promise<ChangeOutcome> {
    return this._change(queue => {
      const cells = edits(queue);
      return cells.length === 0
        ? null
        : {
            requests: cells.flatMap(({ requests, code }) => {
              const digest = codeDigest(code);
              return requests.map(request => ({ ...request, digest }));
            }),
            send: (client, kernelId, generation, operationId) =>
              client.edit(kernelId, generation, operationId, cells)
          };
    });
  }

  /** Look again at the last results of the cells, and at how they are kept. */
  review(): Promise<void> {
    return (this._reviewing ??= this._review().finally(() => {
      this._reviewing = null;
    }));
  }

  private async _review(): Promise<void> {
    const { results, expired, now, document_unread } = await (
      await this.client()
    ).latest();
    if (this._disposed) {
      return;
    }
    if (!this._loaded) {
      this._loaded = true;
      // By the clock of the server, which tells when a request ended. What is
      // heard of later is new, whatever that clock does.
      const openedAt = now - (performance.now() - this._createdAt) / 1000;
      this._old = new Set(
        results
          .filter(({ ended }) => ended !== null && ended < openedAt - MARGIN)
          .map(({ request_id }) => request_id)
      );
    }
    results.forEach(result => this._keep(result));
    this._expired = expired ?? [];
    this._inDocument = new Map(
      [...results, ...this._expired].map(({ request_id, in_document }) => [
        request_id,
        in_document ?? (document_unread ? null : false)
      ])
    );
    if (document_unread) {
      // Unlike a notebook that is not open there, it may answer the next time.
      this._reviewSoon(this._unread);
      this._unread = Math.min(this._unread * 2, MAX_REVIEW);
    } else {
      this._unread = REVIEW;
      // Another page may clear outputs without running a cell. Retire a
      // stale reload suggestion even if the queue revision never changes.
      if ([...this._missed.values()].some(id => this._inDocument.get(id))) {
        this._reviewSoon(MAX_REVIEW);
      }
    }
    this._changed.emit();
  }

  /** Give up on everything that is not known to be accepted. */
  discardUnsent(): void {
    for (const operation of this._operations) {
      operation.discarded = true;
    }
    this._wake();
  }

  /** Try again what waits for the server to be reachable. */
  retry(): void {
    this._wake();
    this.refresh();
  }

  /** Read the queue now rather than in a while. */
  refresh(): void {
    this._delay = FAST;
    this._schedule(0);
  }

  /**
   * Give the kernel the input it waits for, after what was asked for before.
   *
   * It rejects when that is not known to be done. The value is then not sent
   * again: what comes next waits until the queue tells that the kernel does not
   * wait for it any more, or until the user answers again.
   */
  async sendInput(request: IRequest, value: string): Promise<void> {
    const { kernelId, _queue: queue } = this;
    if (!kernelId || !queue || !request.input_id) {
      throw new RequestError(409, 'no_pending_input', 'No input is expected.');
    }
    const { request_id, input_id } = request;
    const done = new PromiseDelegate<void>();
    const answer = (client: QueueClient): Promise<void> =>
      client.sendInput(kernelId, queue.generation, request_id, input_id, value);
    const [first] = this._operations;
    if (
      first &&
      'answer' in first &&
      first.unconfirmed &&
      !first.answer &&
      first.request_id === request_id &&
      first.input_id === input_id
    ) {
      // Everything else waits for this one.
      Object.assign(first, { answer, done });
      this._wake();
    } else {
      this._add({
        ...this._operation(this.gesture()),
        request_id,
        input_id,
        answer,
        done
      });
    }
    return done.promise;
  }

  /** The routes, once the id of the notebook is known. */
  async client(): Promise<QueueClient> {
    let id = this.model.sharedModel.getState('document_id') as
      | string
      | undefined;
    if (!id && this.model.collaborative) {
      throw new Error('The shared document is not open yet.');
    }
    if (!id && this._client) {
      return this._client;
    }
    id ??= await QueueClient.documentId(
      this._settings,
      this.sessionContext.path
    );
    if (this._client?.documentId !== id) {
      this._client = new QueueClient(this._settings, id);
    }
    return this._client;
  }

  dispose(): void {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    clearTimeout(this._timer);
    clearTimeout(this._reviewTimer);
    this._wake();
    // The turn of the first one is given back when what was sent is answered.
    this._operations.slice(1).forEach(giveTurnBack);
    for (const operation of this._operations.splice(0)) {
      if ('prepare' in operation) {
        operation.done.resolve({ reason: 'closed' });
        continue;
      }
      if ('answer' in operation) {
        operation.done.reject(notSent('closed'));
        continue;
      }
      for (const outcome of operation.outcomes.slice(operation.accepted)) {
        outcome.resolve({ kind: 'refused', reason: 'closed' });
      }
    }
    for (const { outcome } of this._tracked.values()) {
      outcome?.resolve({ kind: 'refused', reason: 'closed' });
    }
    this._tracked.clear();
    Signal.clearData(this);
  }

  // -- sending

  private _change(prepare: IChange['prepare']): Promise<ChangeOutcome> {
    const done = new PromiseDelegate<ChangeOutcome>();
    this._add({ ...this._operation(this.gesture()), prepare, done });
    return done.promise;
  }

  /** What every operation has; its turn is taken now, when the user asks. */
  private _operation(gesture: IGesture): IOperation {
    return {
      gesture,
      turn: this._submissions.acquire(this.kernelId ?? ''),
      unconfirmed: false,
      discarded: false
    };
  }

  private _add(operation: Operation): void {
    this._operations.push(operation);
    this._changed.emit();
    void this._drain();
  }

  /** Wait for the turn of an operation, unless it is not to be sent any more. */
  private async _turn(operation: IOperation): Promise<() => void> {
    let release: (() => void) | null = null;
    void operation.turn.then(value => {
      release = value;
      this._wake();
    });
    while (!release) {
      if (!this._restarting && this._gone(operation)) {
        giveTurnBack(operation);
        return () => undefined;
      }
      await this._pause(MAX_RETRY);
    }
    return release;
  }

  private async _drain(): Promise<void> {
    if (this._draining) {
      return;
    }
    this._draining = true;
    while (this._operations.length > 0) {
      const operation = this._operations[0];
      const release = await this._turn(operation);
      let sent: INotSent | null = null;
      let changed: ChangeOutcome = { reason: 'unconfirmed' };
      try {
        if ('prepare' in operation) {
          changed = await this._sendChange(operation);
        } else if ('answer' in operation) {
          await this._sendAnswer(operation);
        } else {
          sent = await this._send(operation);
        }
      } catch (error) {
        // Not expected; what was sent is accounted for before it can happen.
        console.error('[jupyterlab-run-queue] Failed to queue cells.', error);
        sent = { reason: 'unconfirmed' };
      } finally {
        release();
      }
      if (this._disposed) {
        break;
      }
      this._operations.shift();
      this._setTroubled(false);
      if ('prepare' in operation) {
        operation.done.resolve(changed);
      } else if ('cells' in operation && sent) {
        this._refuse(operation, sent.reason, sent.error);
        if (['error', 'limit'].includes(sent.reason)) {
          // They were asked for to run after it. Changes of what waits, such
          // as a stop, are made all the same.
          const behind = this._batches;
          this._operations = this._operations.filter(o => !('cells' in o));
          behind.forEach(batch => {
            giveTurnBack(batch);
            this._refuse(batch, 'behind');
          });
        }
      }
      this._changed.emit();
      this.refresh();
    }
    this._draining = false;
  }

  private _refuse(
    operation: IBatch,
    reason: Refusal,
    error?: RequestError
  ): void {
    const { cells, outcomes, accepted } = operation;
    for (const outcome of outcomes.slice(accepted)) {
      outcome.resolve({ kind: 'refused', reason, error });
    }
    this._refused.emit({
      reason,
      error,
      cells: cells.slice(accepted).map(cell => cell.cell_id)
    });
  }

  /** Whether what was asked for must not be sent any more. */
  private _gone(operation: IOperation): Refusal | null {
    const { kernelId, restarts } = operation.gesture;
    if (this._disposed) {
      return 'closed';
    }
    if (operation.discarded) {
      return 'discarded';
    }
    return !this.kernelId ||
      (kernelId && kernelId !== this.kernelId) ||
      restarts !== this._restarts
      ? 'restarted'
      : null;
  }

  /** Read the queue for an operation whose turn has come. */
  private async _ready(operation: IOperation): Promise<IQueue | INotSent> {
    const known = operation.gesture.generation;
    let queue: IQueue;
    for (let delay = RETRY; ; delay = Math.min(delay * 2, MAX_RETRY)) {
      await this._restarted();
      const gone = this._gone(operation);
      if (gone) {
        return { reason: gone };
      }
      try {
        queue = await this._read();
        break;
      } catch (error) {
        const starting =
          error instanceof RequestError && error.reason === 'kernel_not_ready';
        if (!isLostAnswer(error) && !starting) {
          return { reason: 'error', error: error as RequestError };
        }
        if (starting) {
          delay = RETRY / 4;
        } else {
          this._setTroubled(true);
        }
        await this._pause(delay);
      }
    }
    // It may be given up, or the kernel go, while the queue is read.
    const gone = this._gone(operation);
    if (gone) {
      return { reason: gone };
    }
    if (
      known &&
      known.id !== queue.generation &&
      known.restarts === operation.gesture.restarts
    ) {
      // Another page restarted it, and whether that was before the user asked
      // is not known. When this page did, it was.
      return { reason: 'restarted' };
    }
    return queue;
  }

  /** Send the answer to an input, and wait until the kernel has it. */
  private async _sendAnswer(operation: IAnswer): Promise<void> {
    await this._giveAnswer(operation);
    // The user may have answered again since, in another view of the notebook.
    operation.done.reject(
      new RequestError(409, 'no_pending_input', 'The input was not sent.')
    );
  }

  private async _giveAnswer(operation: IAnswer): Promise<void> {
    for (let delay = RETRY; ; delay = Math.min(delay * 2, MAX_RETRY)) {
      const { answer, done } = operation;
      operation.answer = null;
      let sent = false;
      try {
        const client = await this.client();
        const gone = this._gone(operation);
        if (gone) {
          done.reject(notSent(gone));
          return;
        }
        if (answer) {
          sent = true;
          await answer(client);
          done.resolve();
          return;
        }
      } catch (reason) {
        // The user is asked again if the kernel still waits.
        done.reject(reason);
        const error = reason as RequestError;
        if (
          sent &&
          (isLostAnswer(error) ||
            (error.status === 500 && error.reason !== 'input_not_sent'))
        ) {
          operation.unconfirmed = true;
          delay = RETRY;
        } else if (error.reason === 'no_pending_input') {
          return;
        }
      }
      if (!operation.unconfirmed || (await this._isAnswered(operation))) {
        return;
      }
      this._setTroubled(true);
      this._changed.emit();
      if (!operation.answer) {
        await this._pause(delay);
      }
    }
  }

  /** Whether the kernel does not wait for an input any more. */
  private async _isAnswered(operation: IAnswer): Promise<boolean> {
    try {
      const { requests } = await this._read();
      return !requests.some(
        ({ request_id, input_id }) =>
          request_id === operation.request_id && input_id === operation.input_id
      );
    } catch (error) {
      return error instanceof RequestError && error.reason === 'not_attached';
    }
  }

  /** Make a change until its fate is known. */
  private async _sendChange(operation: IChange): Promise<ChangeOutcome> {
    for (let attempt = 0; attempt < MAX_CHANGES; attempt++) {
      const queue = await this._ready(operation);
      if ('reason' in queue) {
        return queue;
      }
      const prepared = operation.prepare(queue);
      if (!prepared) {
        return { requests: [] };
      }
      const kernelId = this.kernelId!;
      const operationId = `${queue.epoch}.${UUID.uuid4()}`;
      const client = await this.client();
      for (let delay = RETRY; ; delay = Math.min(delay * 2, MAX_RETRY)) {
        const gone = this._gone(operation);
        if (gone) {
          return { reason: operation.unconfirmed ? 'unconfirmed' : gone };
        }
        try {
          return {
            requests: await prepared.send(
              client,
              kernelId,
              queue.generation,
              operationId
            )
          };
        } catch (reason) {
          // With the same id it is made once.
          if (!isLostAnswer(reason)) {
            const error = reason as RequestError;
            if (error.reason === 'queue_changed') {
              // Nothing was changed: another page, or the kernel, was first.
              operation.unconfirmed = false;
              break;
            }
            if (['not_queued', 'unknown_request'].includes(error.reason)) {
              return { reason: 'started' };
            }
            const restarted = error.reason === 'generation_mismatch';
            const limit = error.status === 429;
            const expired = error.reason === 'epoch_expired';
            if (!operation.unconfirmed && error.status !== 500) {
              if (expired) {
                break;
              }
              return restarted
                ? { reason: 'restarted' }
                : { reason: limit ? 'limit' : 'error', error };
            }
            if (restarted) {
              return { reason: 'unconfirmed', error };
            }
            if (limit) {
              // The first one may still be on its way: only the same id is safe.
              delay = Math.max(delay, (error.retryAfter ?? 1) * 1000);
            } else {
              // What comes next was asked for in the belief that it is made.
              // While the id is good, only the server can tell: the queue may
              // look so for another reason, and the change still be on its way.
              const made = await (
                expired || prepared.named
                  ? this._made(
                      client,
                      kernelId,
                      queue.generation,
                      operationId,
                      prepared
                    )
                  : this._answered(
                      client,
                      kernelId,
                      queue.generation,
                      operationId
                    )
              ).catch(() => null);
              if (made && made !== 'no') {
                return made;
              }
              if (made && expired) {
                // Nor will it be: the server refuses the id from now on.
                return { reason: 'late' };
              }
              if (made && !operation.unconfirmed) {
                // It was sent once, and that is what failed.
                return { reason: 'error', error };
              }
            }
          }
          operation.unconfirmed = true;
          this._setTroubled(true);
          this._changed.emit();
        }
        await this._pause(Math.min(delay, MAX_RETRY));
      }
    }
    return { reason: 'changed' };
  }

  /** Whether the server made a change, `no` if it does not know of it. */
  private async _answered(
    client: QueueClient,
    kernelId: string,
    generation: string,
    operationId: string
  ): Promise<ChangeOutcome | 'no'> {
    try {
      return { requests: await client.changed(kernelId, operationId) };
    } catch (error) {
      if ((error as RequestError).reason === 'unknown_operation') {
        // It forgets them when the kernel is restarted.
        const now = await client.queue(kernelId, true);
        return now.generation === generation ? 'no' : { reason: 'unconfirmed' };
      }
      throw error;
    }
  }

  /**
   * Whether a change was made, as its requests show: it changes all or none,
   * and they name the last one. That is only sure once the server does not take
   * the change any more.
   *
   * @returns How it ended, or `no`; null when nothing tells
   */
  private async _made(
    client: QueueClient,
    kernelId: string,
    generation: string,
    operationId: string,
    { requests: changed, isAll }: IPrepared
  ): Promise<ChangeOutcome | 'no' | null> {
    const queue = await client.queue(kernelId, true);
    if (queue.generation !== generation) {
      return { reason: 'unconfirmed' };
    }
    const now = new Map<string, IRequest>(
      queue.requests.map(request => [request.request_id, request])
    );
    const ended = changed
      .map(({ request_id }) => request_id)
      .filter(id => !now.has(id));
    while (ended.length > 0) {
      const named = ended.splice(0, MAX_NAMED);
      for (const result of await client.results({ request_id: named })) {
        now.set(result.request_id, result);
      }
    }
    const ids = (which: (was: IChanged, is: IRequest) => boolean): string[] =>
      changed
        .filter(was => {
          const is = now.get(was.request_id);
          return !!is && which(was, is);
        })
        .map(({ request_id }) => request_id);
    const isEdit = changed.some(({ digest }) => digest !== undefined);
    const forgotten = changed.some(({ request_id }) => !now.has(request_id));
    // What a stop took out may have been queued after this page looked.
    const taken = (requests: string[]): ChangeOutcome =>
      isAll || forgotten ? { requests, isPartial: true } : { requests };
    const ours = ids((_, { changed_by }) => changed_by === operationId);
    if (ours.length > 0) {
      return isEdit
        ? { requests: changed.map(r => r.request_id) }
        : taken(ours);
    }
    if (
      ids(
        (was, { state, version }) =>
          state === 'queued' &&
          (was.digest === undefined || version === was.version)
      ).length > 0
    ) {
      return 'no';
    }
    if (!isEdit) {
      // A stop may have been for cells of another page that nobody knew here.
      const others =
        changed.length === 0 &&
        queue.requests.some(({ state }) => state === 'queued');
      // Taken out by it or by another page: they do not wait, as was asked.
      return forgotten || others
        ? null
        : taken(ids((_, { state }) => state === 'cancelled'));
    }
    if (ids((was, { version }) => version === was.version).length > 0) {
      return { reason: 'started' };
    }
    // Others edited them all since, before or after: they may have been given
    // the same code, but nobody knows with what tags.
    return forgotten ? null : { reason: 'changed' };
  }

  /** @returns Why cells were refused, null if they were all accepted */
  private async _send(operation: IBatch): Promise<INotSent | null> {
    const queue = await this._ready(operation);
    if ('reason' in queue) {
      return queue;
    }
    const kernelId = this.kernelId!;
    while (operation.accepted < operation.cells.length) {
      const first = operation.accepted;
      const cells = operation.cells.slice(first, first + MAX_BATCH);
      const sent = await this._sendBatch(operation, kernelId, queue, cells);
      if ('reason' in sent) {
        return sent;
      }
      const ids = matchRequests(cells, sent.accepted.requests);
      operation.accepted += cells.length;
      operation.unconfirmed = false;
      ids.forEach((id, index) => {
        const outcome = operation.outcomes[first + index];
        if (id) {
          const since = this._reads;
          this._tracked.set(id, { kernelId, since, misses: 0, outcome });
          operation.onAccepted(first + index);
        } else {
          outcome.resolve({ kind: 'refused', reason: 'unconfirmed' });
        }
      });
    }
    return null;
  }

  /**
   * Send one batch until its fate is known.
   *
   * Sent again with the same id, a batch is queued once: that is how a lost
   * answer is found out. When the id is too old for the server to tell, the
   * queue and the results are searched for it.
   */
  private async _sendBatch(
    operation: IOperation,
    kernelId: string,
    { epoch, generation }: IQueue,
    cells: ICellToRun[]
  ): Promise<Sent> {
    const client = await this.client();
    const batchId = `${epoch}.${UUID.uuid4()}`;
    let delay = RETRY;
    for (;;) {
      const gone = this._gone(operation);
      if (gone && !operation.unconfirmed) {
        return { reason: gone };
      }
      if (gone) {
        // A restart ends what the older kernel had: nothing waits for it.
        const accepted =
          gone === 'restarted'
            ? await this._find(client, kernelId, batchId)
            : null;
        return accepted ? { accepted } : { reason: 'unconfirmed' };
      }
      try {
        return {
          accepted: await client.submit(kernelId, generation, batchId, cells)
        };
      } catch (reason) {
        if (isLostAnswer(reason)) {
          operation.unconfirmed = true;
          this._setTroubled(true);
        } else {
          const error = reason as RequestError;
          const limit = error.status === 429;
          if (!operation.unconfirmed && error.status !== 500) {
            return error.reason === 'generation_mismatch'
              ? { reason: 'restarted' }
              : { reason: limit ? 'limit' : 'error', error };
          }
          if (limit) {
            // The first one may still be on its way: only the same id is safe.
            delay = (error.retryAfter ?? 1) * 1000;
          } else {
            const accepted = await this._find(client, kernelId, batchId);
            if (accepted) {
              return { accepted };
            }
            if (accepted === null && !operation.unconfirmed) {
              return { reason: 'error', error };
            }
            if (error.reason === 'generation_mismatch') {
              return { reason: 'unconfirmed' };
            }
            operation.unconfirmed = true;
          }
          this._setTroubled(true);
        }
        this._changed.emit();
        await this._pause(Math.min(delay, MAX_RETRY));
        delay *= 2;
      }
    }
  }

  /**
   * The requests of a batch wherever they are.
   *
   * @returns null if the server knows of none, undefined if it did not say
   */
  private async _find(
    client: QueueClient,
    kernelId: string,
    batchId: string
  ): Promise<IAccepted | null | undefined> {
    let isKnown: boolean;
    try {
      return await client.batch(kernelId, batchId);
    } catch (error) {
      isKnown = (error as RequestError).reason === 'unknown_operation';
    }
    // Not known by its id: by its requests. One goes from the queue to the
    // results, and is in one of them when these are asked last.
    const requests: IRequest[] = [];
    try {
      const { requests: active } = await client.queue(kernelId);
      requests.push(
        ...active,
        ...(await client.results({ batch_id: batchId }))
      );
    } catch {
      isKnown = false;
    }
    const found = requests.filter(request => request.batch_id === batchId);
    return found.length > 0 ? { requests: found } : isKnown ? null : undefined;
  }

  private _setTroubled(troubled: boolean): void {
    if (this._troubled !== troubled) {
      this._troubled = troubled;
      this._changed.emit();
    }
  }

  /** Wait, or less if something happens. */
  private async _pause(milliseconds: number): Promise<void> {
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, milliseconds);
      this._sleepers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private _wake(): void {
    this._sleepers.splice(0).forEach(wake => wake());
  }

  // -- the kernel

  private get _restarting(): boolean {
    const status = this.sessionContext.session?.kernel?.status;
    return (
      this.sessionContext.isRestarting ||
      status === 'restarting' ||
      status === 'autorestarting'
    );
  }

  /** Until then the server may still answer for the kernel that goes. */
  private async _restarted(): Promise<void> {
    const end = Date.now() + RESTART;
    while (this._restarting && !this._disposed && Date.now() < end) {
      await this._pause(FAST);
    }
  }

  private _onStatus(_sender: ISessionContext, status: string): void {
    if (status === 'restarting' || status === 'autorestarting') {
      this._restarts += 1;
    }
    this._wake();
  }

  private _onKernel(): void {
    this._queue = null;
    this._changed.emit();
    this._wake();
    this.refresh();
  }

  // -- reading

  /** @returns The queue as it is known now: what is older is not given back */
  private async _read(): Promise<IQueue> {
    for (;;) {
      const kernelId = this.kernelId;
      if (!kernelId) {
        throw new RequestError(404, 'no_kernel', 'The notebook has no kernel.');
      }
      const client = await this.client();
      const read = (this._reads += 1);
      const restarts = this._restarts;
      const queue = await client.queue(kernelId);
      if (
        this._disposed ||
        kernelId !== this.kernelId ||
        // One asked for before a restart may tell of the kernel before it.
        restarts !== this._restarts ||
        this._restarting
      ) {
        return queue;
      }
      const known = this._queue;
      if (known?.generation === queue.generation) {
        // The server may have answered them in another order than asked.
        const isNewer =
          queue.revision === known.revision
            ? read > this._applied
            : queue.revision > known.revision;
        if (isNewer) {
          this._applied = Math.max(read, this._applied);
          this._apply(queue, this._applied);
        }
        return this._queue!;
      }
      if (read > this._oldest) {
        this._oldest = this._reads;
        this._applied = Math.max(read, this._applied);
        this._apply(queue, this._applied);
        return queue;
      }
      // Of the kernel before or after the one that is known: ask again.
    }
  }

  private _apply(queue: IQueue, read: number): void {
    // Before the first look nothing is known; what is read next comes later.
    if (this._queue ? this._isUnexplained(queue) : this._loaded) {
      this._reviewSoon();
    }
    if (this._generation?.id !== queue.generation) {
      this._generation = { id: queue.generation, restarts: this._restarts };
    }
    if (
      this._queue?.revision !== queue.revision ||
      this._queue.generation !== queue.generation
    ) {
      this._delay = FAST;
    }
    this._queue = queue;
    const listed = new Set<string>();
    for (const { request_id } of queue.requests) {
      listed.add(request_id);
      const tracked = this._tracked.get(request_id);
      if (tracked) {
        tracked.since = read;
      } else {
        this._tracked.set(request_id, {
          kernelId: this.kernelId!,
          since: read,
          misses: 0
        });
      }
    }
    void this._collect(
      ([id, tracked]) => !listed.has(id) && tracked.since < read
    );
    this._changed.emit();
  }

  /**
   * Whether a request may have come and gone since the last look: this page
   * would never hear of it, and its cell would show the run before.
   */
  private _isUnexplained(queue: IQueue): boolean {
    const known = this._queue;
    if (known?.generation !== queue.generation) {
      // Nor is it known what ran before the kernel was restarted.
      return true;
    }
    const { last_seq, accepted } = known;
    const listed = queue.requests.filter(({ seq }) => seq > last_seq).length;
    return queue.accepted - accepted > listed;
  }

  /** Get how the requests that left the queue ended. */
  private async _collect(
    which: (entry: [string, ITracked]) => boolean
  ): Promise<void> {
    const ids = [...this._tracked].filter(which).map(([id]) => id);
    if (ids.length === 0 || this._collecting) {
      // The next read finds them again.
      return;
    }
    this._collecting = true;
    try {
      const client = await this.client();
      let unreachable = false;
      while (ids.length > 0) {
        const named = ids.splice(0, MAX_NAMED);
        let results: IResult[] = [];
        let refused = false;
        try {
          results = await client.results({ request_id: named });
        } catch (error) {
          if (isUnreachable(error)) {
            if (unreachable) {
              return;
            }
            // It may be about these: the others first at the next read.
            unreachable = true;
            for (const id of named) {
              const tracked = this._tracked.get(id);
              if (tracked) {
                this._tracked.delete(id);
                this._tracked.set(id, tracked);
              }
            }
            continue;
          }
          // An error of the server may pass: that is a miss, one of a few.
          refused = !mayReadLater(error);
        }
        const found = new Map(results.map(r => [r.request_id, r]));
        for (const id of named) {
          const tracked = this._tracked.get(id);
          const result = found.get(id);
          if (!tracked) {
            continue;
          }
          if (!result) {
            tracked.misses += 1;
            if (!refused && tracked.misses < MAX_MISSES) {
              continue;
            }
          }
          this._tracked.delete(id);
          if (result) {
            this._keep(result);
          }
          // The answer to a batch may come after its cells were seen to end.
          if (!this._told.has(id)) {
            this._told.add(id);
            if (result) {
              this._ended.emit(result);
            } else {
              this._forgotten.emit(id);
            }
          }
          // It is written to the disk after it ends.
          this._reviewSoon();
          tracked.outcome?.resolve(
            result
              ? { kind: 'ended', result }
              : { kind: 'refused', reason: 'unconfirmed' }
          );
        }
        this._changed.emit();
      }
    } catch {
      // The document is not known yet.
    } finally {
      this._collecting = false;
    }
  }

  /** Read the last results once it is quiet, or it was asked for long ago. */
  private _reviewSoon(delay = REVIEW): void {
    if (this._disposed) {
      return;
    }
    const now = Date.now();
    this._reviewBy ??= now + MAX_REVIEW;
    clearTimeout(this._reviewTimer);
    this._reviewTimer = setTimeout(
      () => void this._reviewNow(delay),
      Math.min(delay, Math.max(this._reviewBy - now, 0))
    );
  }

  private async _reviewNow(delay: number): Promise<void> {
    this._reviewBy = null;
    // One that is on its way may have been answered before.
    await this._reviewing?.catch(() => undefined);
    try {
      await this.review();
    } catch (error) {
      if (mayReadLater(error)) {
        this._reviewSoon(delay * 2);
      }
    }
  }

  private _keep(result: IResult): void {
    const { cell_id, started, state, delivered } = result;
    if (started === null || ['cancelled', 'skipped'].includes(state)) {
      return;
    }
    for (const runs of [
      this._lastRuns,
      ...(delivered === false ? [] : [this._lastDelivered])
    ]) {
      if ((runs.get(cell_id)?.started ?? 0) <= started) {
        runs.set(cell_id, result);
      }
    }
  }

  private _schedule(delay: number): void {
    clearTimeout(this._timer);
    if (!this._disposed) {
      this._timer = setTimeout(() => void this._poll(), delay);
    }
  }

  /** Read the queue again and again: often while something is in it. */
  private async _poll(): Promise<void> {
    if (this._polling) {
      this._again = true;
      return;
    }
    this._polling = true;
    this._again = false;
    let next = IDLE;
    try {
      let failure: unknown = null;
      if (this.kernelId) {
        await this._read().catch(error => (failure = error));
      }
      if (!this._loaded) {
        // After the queue: what ended before is there, and later is noticed.
        await this.review();
      }
      if (failure) {
        throw failure;
      }
      if (this._failures > 0) {
        this._failures = 0;
        this._changed.emit();
      }
      const elsewhere = ([, { kernelId }]: [string, ITracked]): boolean =>
        kernelId !== this.kernelId;
      void this._collect(elsewhere);
      if (this._tracked.size > 0) {
        const length = this._queue?.requests.length ?? 0;
        next = Math.max(this._delay, Math.min(length * PER_REQUEST, SLOW));
        this._delay = Math.min(this._delay * 1.5, SLOW);
      } else if (this._queue?.other_execution_active) {
        next = SLOW;
      }
    } catch (error) {
      this._failures += 1;
      next = Math.min(RETRY * 2 ** this._failures, MAX_RETRY);
      if (error instanceof RequestError && error.reason === 'not_attached') {
        // The kernel is gone, and its requests with it.
        if (this._queue) {
          this._reviewSoon();
        }
        this._queue = null;
        this._changed.emit();
        void this._collect(() => true);
      }
    } finally {
      this._polling = false;
    }
    this._schedule(this._again ? 0 : next);
  }

  private _changed = new Signal<this, void>(this);
  private _ended = new Signal<this, IResult>(this);
  private _forgotten = new Signal<this, string>(this);
  private _refused = new Signal<this, IRefused>(this);
  private _submitting = new Signal<this, string[]>(this);
  private _wasPut = new Signal<this, IResult>(this);
  /** How long to wait for a document that the server could not read. */
  private _unread = REVIEW;
  private _disposed = false;
  private _client: QueueClient | null = null;

  private _operations: Operation[] = [];
  private _draining = false;
  private _troubled = false;
  private _sleepers: (() => void)[] = [];

  private _restarts = 0;
  private _generation: IGesture['generation'] = null;
  private _queue: IQueue | null = null;
  private _reads = 0;
  private _applied = 0;
  /** The last read that was asked before the present generation was known. */
  private _oldest = 0;
  private _tracked = new Map<string, ITracked>();
  /** The requests whose end was told. */
  private readonly _told = new Set<string>();
  private _collecting = false;
  private _lastRuns = new Map<string, IResult>();
  private _lastDelivered = new Map<string, IResult>();
  private _expired: IExpired[] = [];
  private _reviewTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the results are read at the latest, once something asks for it. */
  private _reviewBy: number | null = null;
  private _reviewing: Promise<void> | null = null;
  private readonly _createdAt = performance.now();
  /** What had ended before that, as far as is known. */
  private _old = new Set<string>();
  /** Whether the document of the server has the outputs of a request. */
  private _inDocument = new Map<string, boolean | null>();
  /** By cell, the last request whose outputs are known not to be there. */
  private _missed = new Map<string, string>();

  private _timer: ReturnType<typeof setTimeout> | undefined;
  private _delay = FAST;
  private _failures = 0;
  private _polling = false;
  private _again = false;
  private _loaded = false;
}

/** Let the next one have the turn of an operation that is not sent. */
function giveTurnBack({ turn }: IOperation): void {
  void turn.then(release => release());
}

function notSent(why: Refusal): RequestError {
  return new RequestError(409, why, 'The input was not sent.');
}

/**
 * Which request is that of each cell of a batch, null for one nobody can tell.
 *
 * After a lost answer some may not be known any more. A cell may be there more
 * than once: its requests are told apart by their order, if they are all there.
 */
export function matchRequests(
  cells: { cell_id: string }[],
  requests: IAccepted['requests']
): (string | null)[] {
  const asked = new Map<string, number>();
  for (const { cell_id } of cells) {
    asked.set(cell_id, (asked.get(cell_id) ?? 0) + 1);
  }
  // One that ended meanwhile is found both in the queue and in the results.
  const once = new Map(requests.map(r => [r.request_id, r]));
  const found = new Map<string, string[]>();
  for (const { cell_id, request_id } of [...once.values()].sort(
    (a, b) => a.seq - b.seq
  )) {
    found.set(cell_id, [...(found.get(cell_id) ?? []), request_id]);
  }
  for (const [cell_id, ids] of found) {
    if (ids.length !== asked.get(cell_id)) {
      found.delete(cell_id);
    }
  }
  return cells.map(({ cell_id }) => found.get(cell_id)?.shift() ?? null);
}

/** What waits of a cell. */
export function seenCell(queue: IQueue, cellId: string): ISeenCell {
  return {
    cell_id: cellId,
    requests: queue.requests
      .filter(r => r.cell_id === cellId && r.state === 'queued')
      .map(({ request_id, version }) => ({ request_id, version }))
  };
}
