/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { ISharedNotebook } from '@jupyter/ydoc';
import type { CodeCell } from '@jupyterlab/cells';

/** Where the server names the request a cell runs, for as long as it runs. */
export const EXECUTION_METADATA_KEY = 'jupyterlab_run_queue';

/** The request a cell is marked with, if there is one. */
export function executionOf(cell: CodeCell): string | null {
  const value = cell.model.getMetadata(EXECUTION_METADATA_KEY) as
    | { requestId?: unknown }
    | undefined;
  return typeof value?.requestId === 'string' ? value.requestId : null;
}

/** Where the state of a document names the last request written into a cell. */
const lastRunKey = (cellId: string): string => `jupyterlab_run_queue:${cellId}`;

/**
 * The last request of which a shared document has the outputs in a cell, or had
 * them until somebody cleared them.
 *
 * The server says it in the change that ends a run: a page that has it has what
 * was written before. It is not in the file.
 */
export function lastRunOf(
  notebook: ISharedNotebook,
  cellId: string
): string | null {
  const value = notebook.getState(lastRunKey(cellId));
  return typeof value === 'string' ? value : null;
}

/** Say that a cell has the outputs of a request, as the user put them there. */
export function setLastRun(
  notebook: ISharedNotebook,
  cellId: string,
  requestId: string
): void {
  notebook.setState(lastRunKey(cellId), requestId);
}
