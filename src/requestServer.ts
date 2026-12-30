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
  /**
   * The operation that last edited it, or took it out. The queue says it only
   * when asked.
   */
  changed_by?: string | null;
  state: RequestState;
  /**
   * Whether the kernel was given it: what its cell showed is gone from then on.
   * Results of an older server do not say.
   */
  delivered?: boolean;
  input_id: string | null;
  excerpt: string;
  /** The start of the SHA-256 of its code; a result has it all. */
  code_digest: string;
}

/** The queue of a kernel, as one notebook may see it. */
export interface IQueue {
  generation: string;
  epoch: string;
  revision: number;
  /** The number of the last request that the kernel got, from any notebook. */
  last_seq: number;
  /** How many requests of this notebook were ever queued in this generation. */
  accepted: number;
  other_execution_active: boolean;
  /** When the server stops the kernel by itself; null if it does not. */
  idle_shutdown?: IIdleShutdown | null;
  requests: IRequest[];
}

export interface IIdleShutdown {
  seconds: number;
  /** Whether it does even while a cell runs. */
  busy: boolean;
  /** Whether it does even with a page open. */
  connected: boolean;
}

/** A cell of the queue as this page saw it: its waiting requests. */
export interface ISeenCell {
  cell_id: string;
  requests: { request_id: string; version: number }[];
}

export interface IEditedCell extends ISeenCell {
  code: string;
  tags: string[];
}

/** An execution whose result the server does not keep any more. */
export interface IExpired {
  in_document?: boolean | null;
  request_id: string;
  cell_id: string;
  /** too_old, kernel_limit or total_limit. */
  reason: string;
  document_updated: boolean | null;
}

/** A request with everything but its code; `outputs` are those asked for. */
export interface IResult extends IRequest {
  kernel_id: string;
  generation: string;
  detail: string | null;
  execution_count: number | null;
  document_updated: boolean | null;
  /**
   * Whether the shared document has its outputs, or had them until they were
   * cleared; null when the server cannot tell. Only the last results say it.
   */
  in_document?: boolean | null;
  outputs_incomplete: boolean;
  /** How many outputs it has; a result of an older server does not say. */
  outputs_count?: number;
  /** How long the text is that its streams show. */
  outputs_length?: number;
  /** How often the code cleared its outputs; an older server does not say. */
  clears?: number;
  started: number | null;
  ended: number | null;
  /** Why the server has it in memory only: low_space or write_failed. */
  save_problem?: string | null;
  outputs?: any[];
  /**
   * Whether its cell was run again since, or that cannot be told. Only the
   * answer about one result says it.
   */
  superseded?: boolean;
  input?: { prompt: string; password: boolean };
}

export interface IAccepted {
  requests: { request_id: string; cell_id: string; seq: number }[];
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

/**
 * Whether nobody can tell if the server did what it was asked. An error that is
 * not its own says no more than none: a proxy answered for it.
 */
export function isLostAnswer(error: unknown): boolean {
  return isUnreachable(error) || (error as RequestError).status > 500;
}

/** Whether no answer came at all. */
export function isUnreachable(error: unknown): boolean {
  return !(error instanceof RequestError);
}

/** Whether what could not be read may be there at the next try. */
export function mayReadLater(error: unknown): boolean {
  return isUnreachable(error) || (error as RequestError).status >= 500;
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

  /** @param changes Whether to tell what changed each request last */
  queue(kernelId: string, changes = false): Promise<IQueue> {
    return this._get(
      ['kernels', kernelId, 'queue'],
      changes ? { changes: '1' } : {}
    );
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

  /** The requests that ended among those, or of a batch. */
  async results(
    query: { request_id: string[] } | { batch_id: string }
  ): Promise<IResult[]> {
    const path = ['documents', this.documentId, 'results'];
    return (await this._get(path, query)).results;
  }

  /**
   * The last execution of each cell, the last one that the kernel was given
   * when that is another, and those that are not kept any more.
   */
  latest(): Promise<{
    results: IResult[];
    expired?: IExpired[];
    /** The time of the server. */
    now: number;
    /** Whether the shared document could not be read, and may be later. */
    document_unread?: boolean;
  }> {
    return this._get(['documents', this.documentId, 'results'], {
      latest: '1'
    });
  }

  /** Take one request out before it starts. */
  remove(
    kernelId: string,
    generation: string,
    requestId: string
  ): Promise<IRequest> {
    return request(
      this._settings,
      ['kernels', kernelId, 'queued', requestId],
      { document_id: this.documentId, generation },
      undefined,
      'DELETE'
    );
  }

  /** Take out every request of the notebook that waits. */
  async stopAfterCurrent(
    kernelId: string,
    generation: string,
    operationId: string
  ): Promise<string[]> {
    const path = ['kernels', kernelId, 'stop-after-current'];
    const body = { generation, operation_id: operationId };
    return (await this._post(path, body)).removed;
  }

  /** Take out what waits of some cells: all of it, or nothing. */
  async removeCells(
    kernelId: string,
    generation: string,
    operationId: string,
    cells: ISeenCell[]
  ): Promise<string[]> {
    const path = ['kernels', kernelId, 'queued', 'remove'];
    const body = { generation, operation_id: operationId, cells };
    return (await this._post(path, body)).removed;
  }

  /** Change the code of cells that wait: all of them, or none. */
  async edit(
    kernelId: string,
    generation: string,
    operationId: string,
    cells: IEditedCell[]
  ): Promise<string[]> {
    const path = ['kernels', kernelId, 'queued'];
    const body = { generation, operation_id: operationId, cells };
    const { edited } = await this._post(path, body, 'PATCH');
    return edited.map((item: { request_id: string }) => item.request_id);
  }

  /** The requests of a change that was made, as it was answered. */
  async changed(kernelId: string, operationId: string): Promise<string[]> {
    const path = ['kernels', kernelId, 'operations', operationId];
    const { removed, edited } = await this._get(path);
    return (
      removed ?? edited.map((item: { request_id: string }) => item.request_id)
    );
  }

  private _get(path: string[], query: object = {}): Promise<any> {
    return request(this._settings, path, {
      document_id: this.documentId,
      ...query
    });
  }

  private _post(path: string[], body: object, method = 'POST'): Promise<any> {
    return request(
      this._settings,
      path,
      undefined,
      { document_id: this.documentId, ...body },
      method
    );
  }
}

async function request(
  settings: ServerConnection.ISettings,
  path: string[],
  query?: { [name: string]: string | string[] },
  body?: object,
  method = body ? 'POST' : 'GET'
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
        method,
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
