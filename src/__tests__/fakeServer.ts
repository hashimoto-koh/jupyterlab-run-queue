/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { ServerConnection } from '@jupyterlab/services';
import { Signal } from '@lumino/signaling';

type Reply = { status: number; body?: any };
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

/** The run queue of one kernel, as the routes of the server show it. */
export class FakeServer {
  generation = 'g1';
  epoch = 'e1';
  active: any[] = [];
  ended: any[] = [];
  batches = new Map<string, any>();
  calls: { method: string; path: string; body: any }[] = [];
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
      started: this.ended.length + 1,
      ended: this.ended.length + 2,
      outputs: [],
      ...extra
    });
    this._start();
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
  }

  submitted(): string[][] {
    return this.calls
      .filter(({ path }) => path.endsWith('/batches'))
      .map(({ body }) => body.cells.map((cell: any) => cell.code));
  }

  queued(): string[] {
    return [...this.batches.values()].flatMap(({ requests }) =>
      requests.map((r: any) => r.cell_id)
    );
  }

  private _start(): void {
    if (this.active[0]?.state === 'queued') {
      this.active[0].state = 'running';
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
          other_execution_active: false,
          requests: this.active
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
      const requests = body.cells.map((cell: any) => ({
        request_id: `r${++this._ids}`,
        cell_id: cell.cell_id,
        batch_id: body.batch_id,
        seq: this._ids,
        version: 1,
        state: 'queued',
        input_id: null,
        excerpt: cell.code
      }));
      this.active.push(...requests);
      this._start();
      this.batches.set(body.batch_id, { requests });
      return { status: 202, body: { requests } };
    }
    const [, , , , kind, id] = path.split('/');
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
      return { status: 200, body: { results } };
    }
    if (path.includes('/results/')) {
      const wanted = path.split('/').pop();
      const result = [...this.ended, ...this.active].find(
        r => r.request_id === wanted
      );
      return result
        ? { status: 200, body: result }
        : refuse(404, 'unknown_request');
    }
    if (path.endsWith('/input')) {
      return { status: 200, body: {} };
    }
    throw new Error(`Unexpected ${method} ${path}`);
  }

  private _ids = 0;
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
