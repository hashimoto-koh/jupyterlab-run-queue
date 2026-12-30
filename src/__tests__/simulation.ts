/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

/*
 * A server with a kernel, and the network between it and some pages, for tests
 * that do things at random. All of it follows from a seed, and time is that of
 * the fake timers: what fails once fails again.
 *
 * The rules of the queue are those of `run_queue.py`. What the pages do is told
 * by `effects`: which operation of which page changed the queue, in order.
 */

import { ServerConnection } from '@jupyterlab/services';
import { codeDigest } from '../digest';
import { NotebookQueue, seenCell } from '../notebookQueue';
import { KernelSubmissionQueue } from '../submissionQueue';
import { fakeSession, sizeOf } from './fakeServer';

/** Numbers that follow from a seed. */
export class Random {
  constructor(private _state: number) {}

  /** From 0 to 1. */
  next(): number {
    this._state = (this._state + 0x6d2b79f5) | 0;
    let t = Math.imul(this._state ^ (this._state >>> 15), 1 | this._state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  below(limit: number): number {
    return Math.floor(this.next() * limit);
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.below(items.length)];
  }

  /** One of `items`, as often as its weight says. */
  weighted<T>(items: readonly T[], weights: readonly number[]): T {
    let left = this.next() * weights.reduce((sum, weight) => sum + weight, 0);
    return items.find((_, index) => (left -= weights[index]) < 0) ?? items[0];
  }

  /** Weights that favour some of `count` things, and leave others out. */
  taste(count: number): number[] {
    return Array.from({ length: count }, () => this.pick([0, 0.2, 1, 1, 5]));
  }

  /** Mostly short, and sometimes very long. */
  delay(typical: number): number {
    return Math.round(typical * (this.chance(0.1) ? 10 : 1) * this.next());
  }
}

const chance = Math.random;
const prepare = (Error as any).prepareStackTrace;
let isTraced = false;
if (prepare) {
  // Jest looks up the lines of an error when it is made, with random numbers.
  // How many depends on what it looked up before.
  (Error as any).prepareStackTrace = (...error: unknown[]) => {
    isTraced = true;
    try {
      return prepare(...error);
    } finally {
      isTraced = false;
    }
  };
}

/** Have all that is random in the page follow from the seed too. */
export function seedAll(random: Random): void {
  jest
    .spyOn(Math, 'random')
    .mockImplementation(() => (isTraced ? chance() : random.next()));
}

const { setImmediate } = jest.requireActual('timers');

/**
 * Let time go by, and all that comes with it.
 *
 * `jest.advanceTimersByTimeAsync` does so too, but really waits for some
 * milliseconds at every timer.
 */
export async function advance(ms: number): Promise<void> {
  let over = false;
  setTimeout(() => (over = true), ms);
  while (!over) {
    jest.advanceTimersToNextTimer();
    await new Promise(resolve => setImmediate(resolve));
  }
}

/** What a user asked for, and what became of it. */
export interface IAsked {
  page: string;
  /** Its rank among what was asked for on the page. */
  index: number;
  kind: 'submit' | 'stop' | 'remove' | 'removeCells' | 'edit' | 'input';
  /** What names it: the codes of the cells, or the value of an input. */
  names: string[];
  /** How each part ended; `undefined` until it did. */
  outcomes: any[];
  /** When the user was told of the last one. */
  toldAt: number;
  /** Whether what was sent of it may still arrive: the user knows. */
  abandoned: boolean;
  /** The requests that waited where it was asked for, whatever the page knew. */
  meant: any[];
  /** Whether an edit found nothing to change, when it was last prepared. */
  isNothing?: boolean;
  /** Whether the server said that its id is too old. */
  expired: boolean;
  /** Why the server refused it, at the last try. */
  refusal: string | null;
  /** The input that it answers. */
  inputId?: string;
}

export interface IEffect {
  asked: IAsked;
  ids: string[];
  at: number;
}

interface IRefusal {
  status: number;
  reason: string;
  retry_after?: number;
}

const refuse = (
  status: number,
  reason: string,
  retry_after?: number
): never => {
  throw { status, reason, retry_after } as IRefusal;
};

/** What a run writes in a document that is shared; none by default. */
export interface IDocument {
  start(request: any): void;
  write(request: any): void;
  /** Another run changed an output, which was `before`. */
  update(request: any, index: number, before: any): void;
  /** `ended` is false when the kernel went. */
  end(request: any, ended: boolean): void;
  /** Whether it says that it has the outputs of a request. */
  has(request: any): boolean;
}

/** What may happen to a request. */
export const FATES = [
  'never arrives',
  'the answer is lost',
  'arrives late',
  'fails',
  'fails once it is done',
  'is refused by a proxy'
] as const;

export interface IOptions {
  /** How often what is sent, or its answer, does not arrive in time. */
  faults: number;
  /** The same for what only reads. */
  readFaults: number;
  /** How often each of the `FATES` is the one. */
  fates: number[];
  /** Milliseconds during which an id is good. */
  epochLifetime: number;
  /** The requests that may wait. */
  limit: number;
  /** The operations that are remembered; one in ten for taking requests out. */
  operations: number;
  /** How often the kernel is not given a request. */
  undelivered: number;
  /** How often a run asks for an input, clears its outputs or fails. */
  inputs: number;
  clears: number;
  /** How often it changes a display of another cell. */
  updates: number;
  failures: number;
  /** How often a result is not kept. */
  forgotten: number;
}

export class World {
  constructor(
    readonly random: Random,
    readonly options: IOptions
  ) {}

  /** Set to false for a network and a kernel without faults. */
  faulty = true;
  /** How long the code takes, as a multiple of the usual. */
  pace = 1;
  /** How long the results take to come, in milliseconds. */
  lag = 0;
  /** Whether the shared document cannot be read now. */
  isUnread = false;
  /** How much the clock of the server was set back, in seconds. */
  behind = 0;
  active: any[] = [];
  readonly ended = new Map<string, any>();
  readonly effects: IEffect[] = [];
  /** The codes that the kernel ran, in order. */
  readonly executions: string[] = [];
  /** The inputs that the kernel got, and all the values that were sent. */
  readonly inputs: string[] = [];
  readonly sentInputs: string[] = [];
  /** The ids of the inputs that the kernel got. */
  readonly given = new Set<string>();
  document: IDocument | null = null;
  /** Called with everything that changes the queue, right before. */
  onEffect: ((asked: IAsked) => void) | null = null;
  /** The last request that ran in each cell. */
  readonly latest = new Map<string, string>();

  /** All the requests that were ever queued. */
  get requests(): any[] {
    return [...this.ended.values(), ...this.active].sort(
      (a, b) => a.seq - b.seq
    );
  }

  /** The network of a page. */
  settings(asker: () => IAsked | undefined): ServerConnection.ISettings {
    return ServerConnection.makeSettings({
      baseUrl: 'http://server/',
      Request: class {
        readonly headers = new Headers();
        constructor(
          readonly url: string,
          readonly init: any
        ) {}
      } as any,
      fetch: ((request: any) => this._send(request, asker())) as any
    });
  }

  restart(): void {
    for (const request of this.active.splice(0)) {
      const { delivered, state } = request;
      if (delivered) {
        this.document?.end(request, false);
      }
      this._end(
        request,
        state === 'queued' || !delivered ? 'cancelled' : 'lost'
      );
    }
    this._generation += 1;
    this._epochs = [];
    this._operations.clear();
    // Another queue: nothing is remembered of the operations of this one.
  }

  // -- the network

  private async _send(request: any, asked?: IAsked): Promise<any> {
    const { random } = this;
    const { method, body } = request.init;
    const url = new URL(request.url);
    const path = url.pathname
      .replace('/api/run-queue/v1/', '')
      .split('/')
      .map(decodeURIComponent);
    const content = body ? JSON.parse(body) : undefined;
    if (path[4] === 'input') {
      this.sentInputs.push(content.value);
    }
    const lag = path[2] === 'results' && !path[3] ? this.lag : 0;
    const answer = (): { status: number; text: string } => {
      let status = 200;
      let result: any;
      try {
        result = this._answer(method, path, content, url.searchParams, asked);
      } catch (error) {
        const { reason, retry_after } = error as IRefusal;
        if (!reason) {
          throw error;
        }
        ({ status } = error as IRefusal);
        result = { reason, message: reason, retry_after };
        if (asked && method !== 'GET') {
          asked.expired ||= reason === 'epoch_expired';
          asked.refusal = reason;
        }
      }
      return { status, text: JSON.stringify(result) };
    };
    const wait = (ms: number): Promise<void> =>
      new Promise(resolve => setTimeout(resolve, ms));
    const respond = ({ status, text }: any): any => ({
      ok: status < 300,
      status,
      json: async () => JSON.parse(text)
    });
    const lost = (): never => {
      throw new TypeError('Failed to fetch');
    };

    if (!this.faulty) {
      await wait(1 + random.below(20));
      const answered = answer();
      await wait(lag);
      return respond(answered);
    }
    await wait(random.delay(60));
    const { faults, readFaults, fates } = this.options;
    if (random.chance(method === 'GET' ? readFaults : faults)) {
      switch (random.weighted(FATES, fates)) {
        case 'never arrives':
          return lost();
        case 'the answer is lost':
          answer();
          await wait(random.delay(200));
          return lost();
        case 'arrives late':
          // The page gives up on it before it arrives.
          setTimeout(answer, 1 + random.delay(20_000));
          return lost();
        case 'fails':
          return respond({ status: 500, text: '{"reason":"failed"}' });
        case 'fails once it is done':
          answer();
          return respond({ status: 500, text: '{"reason":"failed"}' });
        default:
          return respond({ status: 503, text: '' });
      }
    }
    const answered = answer();
    await wait(lag + random.delay(60));
    return respond(answered);
  }

  // -- the routes

  private _answer(
    method: string,
    path: string[],
    body: any,
    query: URLSearchParams,
    asked?: IAsked
  ): any {
    if (path[0] === 'documents') {
      return this._results(path[3], query);
    }
    const [, , kind, id] = path;
    switch (kind) {
      case 'queue':
        return {
          generation: this._name,
          epoch: this._epoch(),
          revision: this._revision,
          last_seq: this._seq,
          accepted: this.requests.filter(r => r.generation === this._name)
            .length,
          other_execution_active: false,
          requests: this.active.map(request =>
            query.get('changes')
              ? { ...summary(request), changed_by: request.changed_by }
              : summary(request)
          )
        };
      case 'results': {
        const request =
          this.active.find(r => r.request_id === id) ?? this.ended.get(id);
        return request && !request.forgotten
          ? this._whole(request)
          : refuse(404, 'unknown_request');
      }
      case 'operations':
        return this._operation(id);
      case 'batches':
        return method === 'GET'
          ? this._operation(id)
          : this._once(body.batch_id, body.generation, false, () =>
              this._submit(body, asked!)
            );
      case 'stop-after-current':
        return this._once(
          body.operation_id,
          body.generation,
          true,
          () => () => this._take(() => true, asked!, body.operation_id)
        );
      case 'requests':
        return this._input(id, body, asked!);
      case 'queued':
        if (method === 'DELETE') {
          return this._remove(id, query.get('generation')!, asked!);
        }
        return this._once(
          body.operation_id,
          body.generation,
          method !== 'PATCH',
          () => this._change(method, body, asked!)
        );
    }
    throw new Error(`Unexpected ${method} ${path.join('/')}`);
  }

  private get _name(): string {
    return `g${this._generation}`;
  }

  /** The epoch new ids are made in; a new one comes halfway. */
  private _epoch(): string {
    const now = Date.now();
    const { epochLifetime } = this.options;
    for (const { name } of this._epochs.filter(({ end }) => end <= now)) {
      this._operations.delete(name);
    }
    this._epochs = this._epochs.filter(({ end }) => end > now);
    let last = this._epochs[this._epochs.length - 1];
    if (!last || last.end - now < epochLifetime / 2) {
      last = { name: `e${++this._epochCount}`, end: now + epochLifetime };
      this._epochs.push(last);
      this._operations.set(last.name, new Map());
    }
    return last.name;
  }

  /** How an operation was answered: as long as its id is good, and no longer. */
  private _operation(id: string): any {
    this._epoch();
    return (
      this._operations.get(id.split('.')[0])?.get(id) ??
      refuse(404, 'unknown_operation')
    );
  }

  private _once(
    id: string,
    generation: string,
    /** Whether it takes requests out: it is done when others are refused. */
    reserved: boolean,
    /** Refuses it, or gives what does it. */
    prepare: () => () => any
  ): any {
    if (generation !== this._name) {
      refuse(409, 'generation_mismatch');
    }
    this._epoch();
    const done = this._operations.get(id.split('.')[0]);
    if (!done) {
      return refuse(410, 'epoch_expired');
    }
    if (!done.has(id)) {
      const act = prepare();
      const known = [...this._operations.values()];
      const count = known.reduce((sum, { size }) => sum + size, 0);
      if (count + 1 > this.options.operations * (reserved ? 1 : 0.9)) {
        const [{ end }] = this._epochs;
        refuse(
          429,
          'too_many_operations',
          Math.ceil((end - Date.now()) / 1000)
        );
      }
      done.set(id, act());
    }
    return done.get(id);
  }

  private _submit({ cells, batch_id }: any, asked: IAsked): () => any {
    if (this.active.length + cells.length > this.options.limit) {
      refuse(429, 'queue_full', 1);
    }
    return () => this._add(cells, batch_id, asked);
  }

  private _add(cells: any[], batch_id: string, asked: IAsked): any {
    const requests = cells.map((cell: any) => ({
      request_id: `r${++this._seq}`,
      batch_id,
      cell_id: cell.cell_id,
      generation: this._name,
      seq: this._seq,
      version: 1,
      changed_by: null,
      state: 'queued',
      delivered: false,
      input_id: null,
      code: cell.code,
      asked,
      name: cell.code,
      outputs: [],
      clears: 0,
      execution_count: null,
      started: null,
      ended: null
    }));
    this._changed(asked, requests);
    this.active.push(...requests);
    this._work();
    return { requests: requests.map(summary) };
  }

  private _take(
    which: (request: any) => boolean,
    asked: IAsked,
    /** One that is taken out by its own id keeps who edited it. */
    operationId?: string
  ): any {
    const taken = this.active.filter(r => r.state === 'queued' && which(r));
    this._changed(asked, taken);
    this.active = this.active.filter(r => !taken.includes(r));
    for (const request of taken) {
      request.changed_by = operationId ?? request.changed_by;
      this._end(request, 'cancelled');
    }
    return { removed: taken.map(r => r.request_id) };
  }

  private _remove(id: string, generation: string, asked: IAsked): any {
    if (generation !== this._name) {
      refuse(409, 'generation_mismatch');
    }
    const ended = this.ended.get(id);
    if (ended) {
      return ended.state === 'cancelled' ? {} : refuse(409, 'not_queued');
    }
    if (this.active.find(r => r.request_id === id)?.state !== 'queued') {
      refuse(409, 'not_queued');
    }
    this._take(r => r.request_id === id, asked);
    return {};
  }

  private _change(
    method: string,
    { cells, operation_id }: any,
    asked: IAsked
  ): () => any {
    const found = cells.flatMap(({ cell_id, requests, code }: any) => {
      const waiting = this.active.filter(
        r => r.cell_id === cell_id && r.state === 'queued'
      );
      const versions = (items: any[]): string =>
        items
          .map(r => `${r.request_id}:${r.version}`)
          .sort()
          .join();
      if (versions(waiting) !== versions(requests)) {
        refuse(409, 'queue_changed');
      }
      return waiting.map(request => ({ request, code }));
    });
    if (method !== 'PATCH') {
      return () =>
        this._take(
          r => found.some((f: any) => f.request === r),
          asked,
          operation_id
        );
    }
    return () => this._edit(found, operation_id, asked);
  }

  private _edit(found: any[], operation_id: string, asked: IAsked): any {
    this._changed(
      asked,
      found.map((f: any) => f.request)
    );
    for (const { request, code } of found) {
      request.code = code;
      request.version += 1;
      request.changed_by = operation_id;
    }
    return {
      edited: found.map(({ request: { request_id, version } }: any) => ({
        request_id,
        version
      }))
    };
  }

  private _input(
    id: string,
    { generation, input_id, value }: any,
    asked: IAsked
  ): any {
    const [first] = this.active;
    if (generation !== this._name) {
      refuse(409, 'generation_mismatch');
    }
    if (first?.request_id !== id || first.input_id !== input_id || !input_id) {
      refuse(409, 'no_pending_input');
    }
    if (this.faulty && this.random.chance(0.1)) {
      refuse(500, 'input_not_sent');
    }
    this.inputs.push(value);
    first.state = 'running';
    first.input_id = null;
    this._changed(asked, []);
    this.given.add(input_id);
    first.go();
    return {};
  }

  private _results(id: string | undefined, query: URLSearchParams): any {
    const ended = [...this.ended.values()];
    const kept = ended.filter(r => !r.forgotten);
    if (id) {
      const found = this.ended.get(id) ?? refuse(404, 'unknown_request');
      const superseded = this._ranAgain(found);
      return found.forgotten
        ? refuse(410, 'result_expired')
        : { ...this._whole(found), superseded };
    }
    const ids = query.getAll('request_id');
    const batch = query.get('batch_id');
    let results = kept.filter(
      r =>
        (ids.length === 0 || ids.includes(r.request_id)) &&
        (!batch || r.batch_id === batch)
    );
    if (query.get('latest')) {
      const last = new Map<string, any>();
      for (const r of results) {
        if (r.started && !['cancelled', 'skipped'].includes(r.state)) {
          for (const key of [r.cell_id, r.delivered && `${r.cell_id} given`]) {
            if (key && !(last.get(key)?.started > r.started)) {
              last.set(key, r);
            }
          }
        }
      }
      results = [...new Set(last.values())];
    }
    const expired = ended
      .filter(
        r => r.forgotten && (ids.length === 0 || ids.includes(r.request_id))
      )
      .map(({ request_id, cell_id }) => ({
        ...{ request_id, cell_id },
        reason: 'total_limit',
        document_updated: true
      }));
    const has = (r: any): any => ({
      ...r,
      in_document: this.isUnread ? null : (this.document?.has(r) ?? null)
    });
    return {
      results: results.map(result).map(has),
      expired: expired.map(has),
      now: this._now(),
      document_unread: this.isUnread
    };
  }

  /** Whether the cell of a request was run again since. */
  private _ranAgain({ cell_id, seq }: any): boolean {
    return this.requests.some(
      r =>
        r.cell_id === cell_id &&
        r.seq > seq &&
        (this.ended.has(r.request_id) ? r.delivered : r.state !== 'queued')
    );
  }

  /** The answer about one request. */
  private _whole(request: any): any {
    return { ...result(request), outputs: request.outputs };
  }

  private _changed(asked: IAsked, requests: any[]): void {
    this.onEffect?.(asked);
    asked.refusal = null;
    this._revision += 1;
    this.effects.push({
      asked,
      ids: requests.map(r => r.request_id),
      at: Date.now()
    });
  }

  // -- the kernel

  /** The order of what happens: much of it does in the same millisecond. */
  moment(): number {
    return ++this._moment;
  }

  /** When the epoch that is given now comes to its end. */
  epochEnd(): number {
    this._epoch();
    return this._epochs[this._epochs.length - 1].end;
  }

  /** The clock of the server: every look at it is later than the one before. */
  private _now(): number {
    const now = Date.now() / 1000 - this.behind;
    return (this._clock = Math.max(this._clock + 1e-6, now));
  }

  private _end(request: any, state: string): void {
    request.state = state;
    request.input_id = null;
    request.ended = this._now();
    request.leftAt ??= ++this._moment;
    if (request.delivered) {
      request.document_updated = !!this.document && !request.broken;
    }
    request.forgotten =
      this.faulty && this.random.chance(this.options.forgotten);
    this.ended.set(request.request_id, request);
    if (
      request.forgotten &&
      this.latest.get(request.cell_id) === request.request_id
    ) {
      this.latest.delete(request.cell_id);
    }
    this._revision += 1;
  }

  /** Code of a cell changes a display that another cell shows. */
  private _update(by: any): void {
    const { random } = this;
    const [shown] = [...this.latest]
      .filter(([cellId]) => cellId !== by.cell_id)
      .map(([, id]) => this.ended.get(id))
      .filter(request => request?.outputs.some((o: any) => o.data));
    if (!shown) {
      return;
    }
    const index = random.pick<number>(
      shown.outputs.flatMap((o: any, i: number) => (o.data ? [i] : []))
    );
    const before = shown.outputs[index];
    const [name] = before.data['text/plain'].split('~');
    shown.outputs = [...shown.outputs];
    shown.outputs[index] = {
      ...before,
      data: { 'text/plain': `${name}~${++this._updateCount}` }
    };
    this.document?.update(shown, index, before);
  }

  /** Run what waits, one at a time. */
  private _work(): void {
    const [request] = this.active;
    if (!request || request.state !== 'queued') {
      return;
    }
    void this._run(request);
  }

  private async _run(request: any): Promise<void> {
    const { random, options } = this;
    const generation = this._generation;
    const chance = (probability: number): boolean =>
      this.faulty && random.chance(probability);
    const wait = (typical: number): Promise<void> =>
      new Promise(resolve =>
        setTimeout(resolve, random.delay(typical * this.pace))
      );
    const isGone = (): boolean => this._generation !== generation;
    const finish = (state: string): void => {
      this.active.shift();
      this._end(request, state);
      if (state === 'failed') {
        const skipped = this.active.splice(0);
        skipped.forEach(r => this._end(r, 'skipped'));
      }
      this._work();
    };
    request.state = 'running';
    request.started = this._now();
    request.startedAt = Date.now();
    request.leftAt = ++this._moment;
    this._revision += 1;
    await wait(200);
    if (isGone()) {
      return;
    }
    if (chance(options.undelivered)) {
      return finish('lost');
    }
    this.executions.push(request.code);
    request.delivered = true;
    request.deliveredAt = Date.now();
    this.latest.set(request.cell_id, request.request_id);
    this._revision += 1;
    this.document?.start(request);
    const steps = random.below(5);
    for (let step = 1; step <= steps; step++) {
      await wait(800);
      if (isGone()) {
        return;
      }
      if (chance(options.inputs)) {
        const given = new Promise<void>(resolve => (request.go = resolve));
        request.state = 'waiting_input';
        request.input_id = `i${++this._inputCount}`;
        this._revision += 1;
        await given;
        if (isGone()) {
          return;
        }
        continue;
      }
      if (random.chance(options.updates)) {
        this._update(request);
        continue;
      }
      if (random.chance(options.clears)) {
        request.outputs = [];
        request.clears += 1;
      } else {
        const text = `${request.request_id}.${step}`;
        request.outputs = [
          ...request.outputs,
          random.chance(0.5)
            ? { output_type: 'stream', name: 'stdout', text: `${text}\n` }
            : {
                output_type: 'display_data',
                data: { 'text/plain': text },
                metadata: {}
              }
        ];
      }
      this.document?.write(request);
    }
    await wait(400);
    if (isGone()) {
      return;
    }
    request.execution_count = ++this._count;
    this.document?.end(request, true);
    finish(chance(options.failures) ? 'failed' : 'succeeded');
  }

  private _generation = 1;
  private _revision = 0;
  private _seq = 0;
  private _count = 0;
  private _inputCount = 0;
  private _updateCount = 0;
  private _clock = 0;
  private _moment = 0;
  private _epochs: { name: string; end: number }[] = [];
  private _epochCount = 0;
  private readonly _operations = new Map<string, Map<string, any>>();
}

/** What a list says of a request. */
function summary(request: any): any {
  const { request_id, batch_id, cell_id, seq, version } = request;
  const { state, delivered } = request;
  return {
    ...{ request_id, batch_id, cell_id, seq, version },
    ...{ state, delivered },
    input_id: request.input_id,
    code_digest: codeDigest(request.code).slice(0, 16),
    excerpt: request.code
  };
}

function result(request: any): any {
  return {
    ...summary(request),
    changed_by: request.changed_by,
    kernel_id: 'k1',
    generation: request.generation,
    detail: null,
    execution_count: request.execution_count,
    clears: request.clears,
    document_updated: request.document_updated ?? null,
    outputs_incomplete: false,
    ...sizeOf(request.outputs),
    code_digest: codeDigest(request.code),
    started: request.started,
    ended: request.ended
  };
}

/** A page with the notebook, and what its user asks for. */
export class Page {
  constructor(
    readonly name: string,
    readonly world: World,
    model: any = { collaborative: true, sharedModel: { getState: () => 'doc' } }
  ) {
    this.session = fakeSession();
    this.queue = new NotebookQueue(
      model,
      this.session,
      world.settings(() => this.sending),
      new KernelSubmissionQueue()
    );
  }

  readonly session: any;
  readonly queue: NotebookQueue;
  readonly asked: IAsked[] = [];

  submit(cells: [string, string][]): void {
    const asked = this._ask(
      'submit',
      cells.map(([, code]) => code)
    );
    this.queue
      .submit(
        cells.map(([cell_id, code]) => ({
          cell_id,
          code,
          tags: [],
          record_timing: false
        })),
        this.queue.gesture()
      )
      .forEach((outcome, index) => this._note(asked, index, outcome));
    this._bind(asked);
  }

  stop(): void {
    this._change('stop', [], () => this.queue.stopAfterCurrent());
  }

  remove(requestId: string): void {
    this._change('remove', [requestId], () => this.queue.remove(requestId));
  }

  removeCells(cellIds: string[]): void {
    this._change('removeCells', cellIds, () => this.queue.removeCells(cellIds));
  }

  /** Give some cells another code; those that do not wait are left out. */
  edit(cells: [string, string][]): void {
    this._change(
      'edit',
      cells.map(([, code]) => code),
      asked =>
        this.queue.edit(queue => {
          const edits = cells
            .map(([id, code]) => ({ ...seenCell(queue, id), code, tags: [] }))
            .filter(({ requests }) => requests.length > 0);
          asked.isNothing = edits.length === 0;
          return edits;
        })
    );
  }

  /** Answer the input that the page knows of; whether there is one. */
  answer(value: string): boolean {
    const request = this.queue.queue?.requests.find(r => r.input_id);
    if (!request) {
      return false;
    }
    const waiting = this._operations.length;
    const asked = this._ask('input', [value]);
    asked.inputId = request.input_id!;
    this._note(
      asked,
      0,
      this.queue.sendInput(request, value).then(
        () => 'given',
        error => error.reason ?? 'lost'
      )
    );
    if (this._operations.length > waiting) {
      this._bind(asked);
    } else {
      // Given to the one before that is not known to have arrived.
      this.asked.pop();
      this.again.push(asked);
    }
    return true;
  }

  /** Answers that took the place of one whose fate was not known. */
  readonly again: IAsked[] = [];

  giveUp(): void {
    this._abandon();
    this.queue.discardUnsent();
  }

  /** The kernel restarts, and this page is told. */
  async restart(): Promise<void> {
    const { session } = this;
    session.isRestarting = true;
    session.statusChanged.emit('restarting');
    await new Promise(resolve => setTimeout(resolve, 200));
    this.world.restart();
    session.isRestarting = false;
    session.statusChanged.emit('idle');
  }

  close(): void {
    this._abandon();
    this.queue.dispose();
  }

  /** What was asked for and is not over. */
  get pending(): IAsked[] {
    return [...this.asked, ...this.again].filter(({ outcomes }) =>
      outcomes.includes(undefined)
    );
  }

  private _abandon(): void {
    // The user was told of an input before its fate is known.
    [...this.pending, this.sending].forEach(asked => {
      if (asked) {
        asked.abandoned = true;
      }
    });
  }

  private get _operations(): object[] {
    return (this.queue as any)._operations;
  }

  /** What is being sent; the rest waits for it. */
  get sending(): IAsked | undefined {
    return this._byOperation.get(this._operations[0]);
  }

  private _ask(kind: IAsked['kind'], names: string[]): IAsked {
    const asked: IAsked = {
      page: this.name,
      index: this.asked.length,
      kind,
      names,
      outcomes: (kind === 'submit' ? names : [0]).map(() => undefined),
      abandoned: false,
      meant: this.world.active.filter(
        ({ state, request_id, cell_id }) =>
          state === 'queued' &&
          (kind === 'stop' ||
            names.includes(kind === 'remove' ? request_id : cell_id))
      ),
      toldAt: 0,
      expired: false,
      refusal: null
    };
    this.asked.push(asked);
    return asked;
  }

  /** The operation that the queue just made is this one. */
  private _bind(asked: IAsked): void {
    this._byOperation.set(this._operations[this._operations.length - 1], asked);
  }

  private _note(asked: IAsked, index: number, outcome: Promise<any>): void {
    void outcome.then(value => {
      asked.outcomes[index] = value;
      asked.toldAt = this.world.moment();
      this.onOutcome?.(asked);
    });
  }

  onOutcome: ((asked: IAsked) => void) | null = null;

  private _change(
    kind: IAsked['kind'],
    names: string[],
    change: (asked: IAsked) => Promise<any>
  ): void {
    const asked = this._ask(kind, names);
    this._note(asked, 0, change(asked));
    this._bind(asked);
  }

  private _byOperation = new WeakMap<object, IAsked>();
}
