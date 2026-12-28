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
  MAX_BATCH,
  QueueClient,
  RequestError
} from './requestServer';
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
  /** Done; to the requests named, which may be none. */
  | { requests: string[] }
  | {
      /** `started`: it does not wait any more. `changed`: others change it too. */
      reason: Refusal | 'started' | 'changed';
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

/** Sends a change; `null` when there is nothing to change. */
type Send =
  | ((
      client: QueueClient,
      kernelId: string,
      generation: string,
      operationId: string
    ) => Promise<string[]>)
  | null;

interface IChange extends IOperation {
  /** What to send, for the queue as it is when its turn comes. */
  prepare: (queue: IQueue) => Send;
  done: PromiseDelegate<ChangeOutcome>;
}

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

  get kernelId(): string | null {
    return this.sessionContext.session?.kernel?.id ?? null;
  }

  /** Whether the server cannot be reached to send what the user asked for. */
  get troubled(): boolean {
    return this._troubled;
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

  /** The last execution of every cell. */
  get lastRuns(): IResult[] {
    return [...this._lastRuns.values()];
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
    const batch: IBatch = {
      cells,
      gesture,
      accepted: 0,
      unconfirmed: false,
      discarded: false,
      outcomes,
      onAccepted
    };
    this._operations.push(batch);
    this._changed.emit();
    void this._drain();
    return outcomes.map(outcome => outcome.promise);
  }

  /** Take out every cell that waits. The one that runs goes on. */
  stopAfterCurrent(): Promise<ChangeOutcome> {
    return this._change(
      () => (client, kernelId, generation, operationId) =>
        client.stopAfterCurrent(kernelId, generation, operationId)
    );
  }

  /** Take out one request, if it still waits. */
  remove(requestId: string): Promise<ChangeOutcome> {
    return this._change(() => async (client, kernelId, generation) => {
      await client.remove(kernelId, generation, requestId);
      return [requestId];
    });
  }

  /** Take out what waits of some cells. */
  removeCells(cellIds: string[]): Promise<ChangeOutcome> {
    return this._change(queue => {
      const cells = cellIds
        .map(id => seenCell(queue, id))
        .filter(cell => cell.requests.length > 0);
      return cells.length === 0
        ? null
        : (client, kernelId, generation, operationId) =>
            client.removeCells(kernelId, generation, operationId, cells);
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
        : (client, kernelId, generation, operationId) =>
            client.edit(kernelId, generation, operationId, cells);
    });
  }

  /** Look again at how the results are kept. */
  async review(): Promise<void> {
    const { results, expired } = await (await this.client()).latest();
    if (this._disposed) {
      return;
    }
    results.forEach(result => this._keep(result));
    this._expired = expired ?? [];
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

  /** Give the kernel the input it waits for. */
  async sendInput(request: IRequest, value: string): Promise<void> {
    const { kernelId, _queue: queue } = this;
    if (!kernelId || !queue || !request.input_id) {
      throw new RequestError(409, 'no_pending_input', 'No input is expected.');
    }
    const client = await this.client();
    try {
      await client.sendInput(
        kernelId,
        queue.generation,
        request.request_id,
        request.input_id,
        value
      );
    } finally {
      this.refresh();
    }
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
    for (const operation of this._operations.splice(0)) {
      if ('prepare' in operation) {
        operation.done.resolve({ reason: 'closed' });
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
    const change: IChange = {
      gesture: this.gesture(),
      unconfirmed: false,
      discarded: false,
      prepare,
      done
    };
    this._operations.push(change);
    this._changed.emit();
    void this._drain();
    return done.promise;
  }

  private async _drain(): Promise<void> {
    if (this._draining) {
      return;
    }
    this._draining = true;
    while (this._operations.length > 0) {
      const operation = this._operations[0];
      const release = await this._submissions.acquire(this.kernelId ?? '');
      let sent: INotSent | null = null;
      let changed: ChangeOutcome = { reason: 'unconfirmed' };
      try {
        if ('prepare' in operation) {
          changed = await this._sendChange(operation);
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
      } else if (sent) {
        this._refuse(operation, sent.reason, sent.error);
        if (['error', 'limit'].includes(sent.reason)) {
          // They were asked for to run after it. Changes of what waits, such
          // as a stop, are made all the same.
          const behind = this._batches;
          this._operations = this._operations.filter(o => 'prepare' in o);
          behind.forEach(batch => this._refuse(batch, 'behind'));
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

  /** Make a change until its fate is known. */
  private async _sendChange(operation: IChange): Promise<ChangeOutcome> {
    for (let attempt = 0; attempt < MAX_CHANGES; attempt++) {
      const queue = await this._ready(operation);
      if ('reason' in queue) {
        return queue;
      }
      const send = operation.prepare(queue);
      if (!send) {
        return { requests: [] };
      }
      const kernelId = this.kernelId!;
      const operationId = `${queue.epoch}.${UUID.uuid4()}`;
      const client = await this.client();
      for (let delay = RETRY; ; delay = Math.min(delay * 2, MAX_RETRY)) {
        try {
          return {
            requests: await send(
              client,
              kernelId,
              queue.generation,
              operationId
            )
          };
        } catch (reason) {
          if (isLostAnswer(reason)) {
            // With the same id it is made once.
            operation.unconfirmed = true;
            this._setTroubled(true);
            this._changed.emit();
          } else {
            const error = reason as RequestError;
            if (error.reason === 'queue_changed') {
              // Nothing was changed: another page, or the kernel, was first.
              operation.unconfirmed = false;
              break;
            }
            if (['not_queued', 'unknown_request'].includes(error.reason)) {
              return { reason: 'started' };
            }
            if (operation.unconfirmed) {
              return { reason: 'unconfirmed', error };
            }
            if (error.reason === 'epoch_expired') {
              break;
            }
            return error.reason === 'generation_mismatch'
              ? { reason: 'restarted' }
              : { reason: error.status === 429 ? 'limit' : 'error', error };
          }
        }
        await this._pause(delay);
        const gone = this._gone(operation);
        if (gone) {
          return { reason: 'unconfirmed' };
        }
      }
    }
    return { reason: 'changed' };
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
      // After a lost answer, some may not be known any more.
      const ids = new Map(
        sent.accepted.requests.map(r => [r.cell_id, r.request_id])
      );
      operation.accepted += cells.length;
      operation.unconfirmed = false;
      cells.forEach(({ cell_id }, index) => {
        const outcome = operation.outcomes[first + index];
        const id = ids.get(cell_id);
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
            if (!operation.unconfirmed) {
              return { reason: 'error', error };
            }
            if (error.reason === 'generation_mismatch') {
              return { reason: 'unconfirmed' };
            }
          }
          this._setTroubled(true);
        }
        this._changed.emit();
        await this._pause(Math.min(delay, MAX_RETRY));
        delay *= 2;
      }
    }
  }

  /** The requests of a batch wherever they are, null if none is known. */
  private async _find(
    client: QueueClient,
    kernelId: string,
    batchId: string
  ): Promise<IAccepted | null> {
    try {
      return await client.batch(kernelId, batchId);
    } catch {
      // Not known by its id: by its requests.
    }
    const searches = await Promise.allSettled([
      client.queue(kernelId).then(queue => queue.requests),
      client.results({ batch_id: batchId })
    ]);
    const requests = searches
      .flatMap(search => (search.status === 'fulfilled' ? search.value : []))
      .filter(request => request.batch_id === batchId);
    return requests.length > 0 ? { requests } : null;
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

  private async _read(): Promise<IQueue> {
    const kernelId = this.kernelId;
    if (!kernelId) {
      throw new RequestError(404, 'no_kernel', 'The notebook has no kernel.');
    }
    const client = await this.client();
    const read = (this._reads += 1);
    const restarts = this._restarts;
    const queue = await client.queue(kernelId);
    if (
      !this._disposed &&
      kernelId === this.kernelId &&
      // One asked for before a restart may tell of the kernel before it.
      restarts === this._restarts &&
      !this._restarting &&
      read > this._applied
    ) {
      this._applied = read;
      this._apply(queue, read);
    }
    return queue;
  }

  private _apply(queue: IQueue, read: number): void {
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
      while (ids.length > 0) {
        const named = ids.splice(0, MAX_NAMED);
        let results: IResult[] = [];
        let refused = false;
        try {
          results = await client.results({ request_id: named });
        } catch (error) {
          if (isLostAnswer(error)) {
            return;
          }
          refused = true;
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
            this._ended.emit(result);
            // It is written to the disk after it ends.
            clearTimeout(this._reviewTimer);
            this._reviewTimer = setTimeout(() => {
              void this.review().catch(() => undefined);
            }, REVIEW);
          }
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

  private _keep(result: IResult): void {
    const last = this._lastRuns.get(result.cell_id);
    if (
      result.started !== null &&
      !['cancelled', 'skipped'].includes(result.state) &&
      (last?.started ?? 0) <= result.started
    ) {
      this._lastRuns.set(result.cell_id, result);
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
      if (!this._loaded) {
        await this.review();
        this._loaded = true;
      }
      if (this.kernelId) {
        await this._read();
      }
      this._failures = 0;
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
  private _refused = new Signal<this, IRefused>(this);
  private _submitting = new Signal<this, string[]>(this);
  private _disposed = false;
  private _client: QueueClient | null = null;

  private _operations: (IBatch | IChange)[] = [];
  private _draining = false;
  private _troubled = false;
  private _sleepers: (() => void)[] = [];

  private _restarts = 0;
  private _generation: IGesture['generation'] = null;
  private _queue: IQueue | null = null;
  private _reads = 0;
  private _applied = 0;
  private _tracked = new Map<string, ITracked>();
  private _collecting = false;
  private _lastRuns = new Map<string, IResult>();
  private _expired: IExpired[] = [];
  private _reviewTimer: ReturnType<typeof setTimeout> | undefined;

  private _timer: ReturnType<typeof setTimeout> | undefined;
  private _delay = FAST;
  private _failures = 0;
  private _polling = false;
  private _again = false;
  private _loaded = false;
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
