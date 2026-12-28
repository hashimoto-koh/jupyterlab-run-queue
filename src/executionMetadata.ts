/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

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
