/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { URLExt } from '@jupyterlab/coreutils';
import { ServerConnection } from '@jupyterlab/services';

/** Milliseconds after which a request with no answer counts as lost. */
const TIMEOUT = 30_000;

/** The cells one POST may hold, as the server says. */
export const MAX_BATCH = 500;

export type RequestState =
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'succeeded'
  | 'failed'
  | 'interrupted'
  | 'cancelled'
  | 'skipped'
  | 'lost';

/** A cell to execute, as it was when the user asked. */
export interface ICellToRun {
  cell_id: string;
  code: string;
  tags: string[];
  record_timing: boolean;
}

/** What a list of the queue says of a request. */
export interface IRequest {
  request_id: string;
  batch_id: string | null;
  cell_id: string;
  seq: number;
  version: number;
  state: RequestState;
  input_id: string | null;
  excerpt: string;
  /** SHA-256 of the code, once it runs. */
  code_digest?: string;
}

/** The queue of a kernel, as one notebook may see it. */
export interface IQueue {
  generation: string;
  epoch: string;
  revision: number;
  other_execution_active: boolean;
  requests: IRequest[];
}

/** A request with everything but its code; `outputs` are those asked for. */
export interface IResult extends IRequest {
  kernel_id: string;
  generation: string;
  detail: string | null;
  execution_count: number | null;
  document_updated: boolean | null;
  outputs_incomplete: boolean;
  started: number | null;
  ended: number | null;
  outputs?: any[];
  input?: { prompt: string; password: boolean };
}

export interface IAccepted {
  requests: { request_id: string; cell_id: string }[];
}

export type Outputs = 'all' | 'errors' | 'none';

/**
 * An answer of the server that is not the one asked for.
 *
 * It never holds what was sent: that can be the input of a password.
 */
export class RequestError extends Error {
  constructor(
    readonly status: number,
    /** What went wrong, for a program. */
    readonly reason: string,
    message: string,
    /** Seconds after which it may work. */
    readonly retryAfter?: number,
    /** Why a result is not kept. */
    readonly cause?: string
  ) {
    super(message);
    Object.setPrototypeOf(this, RequestError.prototype);
  }
}

/** Whether nobody can tell if the server did what it was asked. */
export function isLostAnswer(error: unknown): boolean {
  return !(error instanceof RequestError) || error.status > 500;
}

/** The routes of the run queue, for one notebook. */
export class QueueClient {
  constructor(
    private readonly _settings: ServerConnection.ISettings,
    readonly documentId: string
  ) {}

  /** The id of a notebook that is not open in a shared room. */
  static async documentId(
    settings: ServerConnection.ISettings,
    path: string
  ): Promise<string> {
    const answer = await request(settings, ['documents'], { path });
    return answer.document_id;
  }

  queue(kernelId: string): Promise<IQueue> {
    return this._get(['kernels', kernelId, 'queue']);
  }

  submit(
    kernelId: string,
    generation: string,
    batchId: string,
    cells: ICellToRun[]
  ): Promise<IAccepted> {
    return this._post(['kernels', kernelId, 'batches'], {
      generation,
      batch_id: batchId,
      cells
    });
  }

  batch(kernelId: string, batchId: string): Promise<IAccepted> {
    return this._get(['kernels', kernelId, 'batches', batchId]);
  }

  sendInput(
    kernelId: string,
    generation: string,
    requestId: string,
    inputId: string,
    value: string
  ): Promise<void> {
    return this._post(['kernels', kernelId, 'requests', requestId, 'input'], {
      generation,
      input_id: inputId,
      value
    });
  }

  /** A request of the queue, running or not. */
  running(
    kernelId: string,
    requestId: string,
    outputs: Outputs
  ): Promise<IResult> {
    return this._get(['kernels', kernelId, 'results', requestId], { outputs });
  }

  /** A request that ended, whatever became of its kernel. */
  result(requestId: string, outputs: Outputs): Promise<IResult> {
    return this._get(['documents', this.documentId, 'results', requestId], {
      outputs
    });
  }

  /** The requests that ended among those, or of a batch, or last in each cell. */
  async results(
    query: { request_id: string[] } | { batch_id: string } | { latest: '1' }
  ): Promise<IResult[]> {
    const path = ['documents', this.documentId, 'results'];
    return (await this._get(path, query)).results;
  }

  private _get(path: string[], query: object = {}): Promise<any> {
    return request(this._settings, path, {
      document_id: this.documentId,
      ...query
    });
  }

  private _post(path: string[], body: object): Promise<any> {
    return request(this._settings, path, undefined, {
      document_id: this.documentId,
      ...body
    });
  }
}

async function request(
  settings: ServerConnection.ISettings,
  path: string[],
  query?: { [name: string]: string | string[] },
  body?: object
): Promise<any> {
  const url = URLExt.join(
    settings.baseUrl,
    'api/run-queue/v1',
    ...path.map(encodeURIComponent)
  );
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query ?? {})) {
    for (const item of [value].flat()) {
      search.append(name, item);
    }
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT);
  try {
    const response = await ServerConnection.makeRequest(
      query ? `${url}?${search}` : url,
      {
        method: body ? 'POST' : 'GET',
        signal: abort.signal,
        ...(body && { body: JSON.stringify(body) })
      },
      settings
    );
    const answer = await response.json().catch(() => undefined);
    if (response.ok && answer !== undefined) {
      return answer;
    }
    throw new RequestError(
      // An answer that is cut says no more than none.
      response.ok ? 502 : response.status,
      answer?.reason ?? 'unexpected',
      answer?.message || `The server answered ${response.status}.`,
      answer?.retry_after,
      answer?.cause
    );
  } finally {
    clearTimeout(timer);
  }
}
