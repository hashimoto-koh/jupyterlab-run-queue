/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { ServerConnection } from '@jupyterlab/services';
import { Signal } from '@lumino/signaling';
import { codeDigest } from '../digest';
import { normalizeServerOutputs, textLength } from '../outputReconciliation';

export type Reply = { status: number; body?: any };
type Intercept = (
  call: { method: string; path: string; body: any },
  /** Let the server do it, and see its answer. */
  next: () => Reply
) => Reply | 'lost' | undefined | Promise<Reply | 'lost'>;

class FakeRequest {
  readonly headers = new Headers();
  constructor(
    readonly url: string,
    readonly init: { method: string; body?: string }
  ) {}
}

/** How many a notebook has of them: what a stream gets in a row is one. */
const countOutputs = (outputs: any[] = []): number =>
  outputs.filter(({ name }, i) => !name || name !== outputs[i - 1]?.name)
    .length;

/** What the server says of the size of the outputs. */
export const sizeOf = (outputs: any[] = []): object => ({
  outputs_count: countOutputs(outputs),
  outputs_length: textLength(normalizeServerOutputs(outputs))
});

/** The run queue of one kernel, as the routes of the server show it. */
export class FakeServer {
  generation = 'g1';
  epoch = 'e1';
  active: any[] = [];
  ended: any[] = [];
  batches = new Map<string, any>();
  calls: { method: string; path: string; body: any }[] = [];
  expired: any[] = [];
  /** The last request that ran in each cell. */
  otherActive = false;
  /** The changes of what waits that were made, by their operation ids. */
  operations = new Map<string, any>();
  /** Whether the shared document has what a request wrote; null if not known. */
  inDocument: (result: any) => boolean | null = ({ document_updated }) =>
    document_updated === true;
  /** Whether the shared document cannot be read now. */
  isUnread = false;
  /** Changes an answer, or loses it. */
  intercept: Intercept | null = null;

  readonly settings = ServerConnection.makeSettings({
    baseUrl: 'http://server/base/',
    // The one of Node does not take the signals of jsdom.
    Request: FakeRequest as any,
    fetch: ((request: FakeRequest) => this._fetch(request)) as any
  });

  /** End a request, the first by default. */
  end(state: string, extra: object = {}, index = 0): void {
    const [request] = this.active.splice(index, 1);
    this.ended.push({
      ...request,
      state,
      kernel_id: 'k1',
      generation: this.generation,
      detail: null,
      execution_count: 1,
      document_updated: true,
      outputs_incomplete: false,
      started: request.started ?? this._now(),
      ended: this._now(),
      outputs: [],
      ...sizeOf((extra as any).outputs),
      ...extra
    });
    this._start();
  }

  /** Queue cells, as any page may. */
  add(cells: { cell_id: string; code: string }[], batchId = 'b'): any[] {
    const requests = cells.map(({ cell_id, code }) => ({
      request_id: `r${++this._ids}`,
      cell_id,
      batch_id: batchId,
      seq: this._ids,
      version: 1,
      state: 'queued',
      input_id: null,
      code_digest: codeDigest(code).slice(0, 16),
      excerpt: code
    }));
    this.active.push(...requests);
    this._accepted += requests.length;
    this._start();
    return requests;
  }

  /** Do not keep a result any more. */
  forget(requestId: string): void {
    const index = this.ended.findIndex(r => r.request_id === requestId);
    const [result] = this.ended.splice(index, 1);
    const { request_id, cell_id, document_updated } = result;
    this._forgotten.push(result);
    this.expired.push({
      ...{ request_id, cell_id, document_updated },
      reason: 'kernel_limit'
    });
  }

  restart(): void {
    while (this.active.length > 1) {
      this.end('cancelled', { started: null }, 1);
    }
    if (this.active.length > 0) {
      this.end('lost');
    }
    this.generation = `g${Number(this.generation.slice(1)) + 1}`;
    this.batches.clear();
    this.operations.clear();
    this._accepted = 0;
  }

  submitted(): string[][] {
    return this.calls
      .filter(({ path }) => path.endsWith('/batches'))
      .map(({ body }) => body.cells.map((cell: any) => cell.code));
  }

  /** The code of what waits. */
  waiting(): string[] {
    return this.active
      .filter(r => r.state === 'queued')
      .map(r => `${r.cell_id}: ${r.excerpt}`);
  }

  /** The changes asked for, by their method and the end of their path. */
  changes(): string[] {
    return this.calls
      .filter(
        ({ method, path }) =>
          method === 'PATCH' ||
          method === 'DELETE' ||
          /(remove|stop-after-current)$/.test(path)
      )
      .map(({ method, path }) => `${method} ${path.split('/').pop()}`);
  }

  /** Give what waits of a cell another code, as any page may. */
  edit(cellId: string, code: string, operationId = 'another'): void {
    for (const request of this.active) {
      if (request.cell_id === cellId && request.state === 'queued') {
        request.excerpt = code;
        request.code_digest = codeDigest(code).slice(0, 16);
        request.version += 1;
        request.changed_by = operationId;
      }
    }
    this._revision += 1;
  }

  queued(): string[] {
    return [...this.batches.values()].flatMap(({ requests }) =>
      requests.map((r: any) => r.cell_id)
    );
  }

  /** The clock of the server: every look at it is later than the one before. */
  private _now(): number {
    const now = Date.now() / 1000 - this._behind;
    return (this._time = Math.max(this._time + 1e-6, now));
  }

  /** The server is started again after its clock was set back. */
  setClockBack(seconds: number): void {
    this._time = 0;
    this._behind += seconds;
  }

  private _withDocument = (result: any): any => ({
    ...result,
    in_document: this.isUnread ? null : this.inDocument(result)
  });

  /** What the answer about one request says. */
  private _described(request: any): any {
    const isLater = ({ cell_id, seq, state, delivered }: any): boolean =>
      cell_id === request.cell_id &&
      seq > request.seq &&
      !['queued', 'cancelled', 'skipped'].includes(state) &&
      delivered !== false;
    return {
      ...request,
      superseded: [...this.active, ...this.ended, ...this._forgotten].some(
        isLater
      )
    };
  }

  private _start(): void {
    const [first] = this.active;
    if (first?.state === 'queued') {
      first.state = 'running';
      first.started = this._now();
    }
    this._revision += 1;
  }

  private async _fetch({
    url: address,
    init: { method, body: text }
  }: FakeRequest): Promise<Response> {
    const url = new URL(address);
    const call = {
      method,
      path: decodeURIComponent(url.pathname.replace('/base/api/', '')),
      /** The requests that are named, if any. */
      query: url.searchParams.getAll('request_id'),
      body: text ? JSON.parse(text) : undefined
    };
    this.calls.push(call);
    const next = (): Reply => this._answer(call, url.searchParams);
    const reply = (await this.intercept?.(call, next)) ?? next();
    if (reply === 'lost') {
      throw new TypeError('Failed to fetch');
    }
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status
    });
  }

  private _answer(
    { method, path, body }: { method: string; path: string; body: any },
    query: URLSearchParams
  ): Reply {
    const refuse = (status: number, reason: string): Reply => ({
      status,
      body: { reason, message: reason }
    });
    if (path.endsWith('/queue')) {
      return {
        status: 200,
        body: {
          generation: this.generation,
          epoch: this.epoch,
          revision: this._revision,
          last_seq: this._ids,
          accepted: this._accepted,
          other_execution_active: this.otherActive,
          // As it is now, however long the answer takes.
          requests: this.active.map(({ changed_by, ...request }) =>
            query.get('changes') ? { ...request, changed_by } : request
          )
        }
      };
    }
    if (method === 'POST' && path.endsWith('/batches')) {
      const known = this.batches.get(body.batch_id);
      if (body.generation !== this.generation) {
        return refuse(409, 'generation_mismatch');
      }
      if (known) {
        return { status: 202, body: known };
      }
      if (!body.batch_id.startsWith(`${this.epoch}.`)) {
        return refuse(410, 'epoch_expired');
      }
      const requests = this.add(body.cells, body.batch_id);
      this.batches.set(body.batch_id, { requests });
      return { status: 202, body: { requests } };
    }
    const [, , , , kind, id] = path.split('/');
    if (kind === 'queued' || kind === 'stop-after-current') {
      return this._change(method, id, body, refuse);
    }
    if (kind === 'operations') {
      const known = this.operations.get(id);
      return known
        ? { status: 200, body: known }
        : refuse(404, 'unknown_operation');
    }
    if (kind === 'batches') {
      const known = this.batches.get(id);
      return known
        ? { status: 200, body: known }
        : refuse(404, 'unknown_operation');
    }
    if (path.endsWith('/results') && path.includes('documents')) {
      const ids = query.getAll('request_id');
      const batch = query.get('batch_id');
      const results = this.ended.filter(
        r =>
          (ids.length === 0 || ids.includes(r.request_id)) &&
          (!batch || r.batch_id === batch)
      );
      return {
        status: 200,
        body: {
          results: results.map(this._withDocument),
          expired: this.expired.map(this._withDocument),
          now: this._now(),
          document_unread: this.isUnread
        }
      };
    }
    if (path.includes('/results/')) {
      const wanted = path.split('/').pop();
      const result = [...this.ended, ...this.active].find(
        r => r.request_id === wanted
      );
      if (this.expired.some(r => r.request_id === wanted)) {
        return refuse(410, 'result_expired');
      }
      return result
        ? { status: 200, body: this._described(result) }
        : refuse(404, 'unknown_request');
    }
    if (path.endsWith('/input')) {
      return { status: 200, body: {} };
    }
    throw new Error(`Unexpected ${method} ${path}`);
  }

  private _change(
    method: string,
    id: string | undefined,
    body: any,
    refuse: (status: number, reason: string) => Reply
  ): Reply {
    const take = (which: (request: any) => boolean): string[] => {
      const taken = this.active.filter(r => r.state === 'queued' && which(r));
      taken.forEach(r =>
        this.end(
          'cancelled',
          { started: null, changed_by: body?.operation_id ?? null },
          this.active.indexOf(r)
        )
      );
      return taken.map(r => r.request_id);
    };
    if (method === 'DELETE') {
      const waited = this.active.find(r => r.request_id === id);
      if (waited && waited.state !== 'queued') {
        return refuse(409, 'not_queued');
      }
      return take(r => r.request_id === id).length > 0
        ? { status: 200, body: {} }
        : refuse(404, 'unknown_request');
    }
    if (body.generation !== this.generation) {
      return refuse(409, 'generation_mismatch');
    }
    const known = this.operations.get(body.operation_id);
    if (known) {
      return { status: 200, body: known };
    }
    if (!body.operation_id.startsWith(`${this.epoch}.`)) {
      return refuse(410, 'epoch_expired');
    }
    const asSeen = ({ cell_id, requests }: any): boolean => {
      const waiting = this.active
        .filter(r => r.cell_id === cell_id && r.state === 'queued')
        .map(({ request_id, version }) => ({ request_id, version }));
      return JSON.stringify(waiting) === JSON.stringify(requests);
    };
    if (body.cells && !body.cells.every(asSeen)) {
      return refuse(409, 'queue_changed');
    }
    let answer: any;
    if (method === 'PATCH') {
      body.cells.forEach((cell: any) =>
        this.edit(cell.cell_id, cell.code, body.operation_id)
      );
      answer = { edited: body.cells.flatMap((cell: any) => cell.requests) };
    } else {
      const ids = body.cells?.map((cell: any) => cell.cell_id);
      answer = { removed: take(r => !ids || ids.includes(r.cell_id)) };
    }
    this.operations.set(body.operation_id, answer);
    return { status: 200, body: answer };
  }

  private _forgotten: any[] = [];
  private _ids = 0;
  /** How many were queued since the kernel started. */
  private _accepted = 0;
  private _time = 0;
  private _behind = 0;
  private _revision = 0;
}

/** A session on the kernel `k1`. */
export function fakeSession(): any {
  const kernel = { id: 'k1', status: 'idle' };
  const session: any = {
    isDisposed: false,
    isRestarting: false,
    isTerminating: false,
    pendingInput: false,
    hasNoKernel: false,
    path: 'nb.ipynb',
    session: { path: 'nb.ipynb', kernel }
  };
  for (const name of ['statusChanged', 'kernelChanged', 'disposed']) {
    session[name] = new Signal<any, any>(session);
  }
  return session;
}

/** Let what is ready happen; timers are fake in these tests. */
export async function settle(milliseconds = 0): Promise<void> {
  for (let left = milliseconds; left >= 0; left -= 50) {
    await jest.advanceTimersByTimeAsync(Math.min(50, Math.max(left, 0)));
  }
}
