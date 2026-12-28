/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { Dialog, showDialog } from '@jupyterlab/apputils';
import type { CodeCell } from '@jupyterlab/cells';
import { OutputAreaModel, SimplifiedOutputArea } from '@jupyterlab/outputarea';
import type { IRenderMimeRegistry } from '@jupyterlab/rendermime';
import { normalizeServerOutputs } from './outputReconciliation';
import type { NotebookQueue } from './notebookQueue';
import { IResult, RequestError } from './requestServer';

/** Why the server removed a result, by the cause it gives. */
export const REMOVED: { [cause: string]: string } = {
  too_old: 'the time results are kept is over',
  kernel_limit: 'newer results of the same kernel took the place',
  total_limit: 'newer results took the place'
};

/** Put the outputs and the number of an execution in its cell. */
export function applyResult(
  cell: CodeCell,
  outputs: any[],
  executionCount: number | null
): void {
  const { sharedModel } = cell.model;
  cell.outputArea.model.clear();
  // One by one, as a kernel sends them: the model handles `\r` and `\b`.
  outputs.forEach(output => cell.outputArea.model.add(output));
  sharedModel.execution_count = executionCount;
  sharedModel.executionState = 'idle';
}

/** Show a result the server keeps, and put it in its cell if the user says so. */
export async function showResult(
  queue: NotebookQueue,
  { request_id }: IResult,
  rendermime: IRenderMimeRegistry,
  /** None when it is not in the notebook any more. */
  cell: CodeCell | null
): Promise<void> {
  let result: IResult;
  try {
    result = await (await queue.client()).result(request_id, 'all');
  } catch (error) {
    const gone = error instanceof RequestError && error.status === 410;
    const cause = (gone && REMOVED[(error as RequestError).cause ?? '']) || '';
    await showDialog({
      title: 'No result to show',
      body: gone
        ? `The server does not keep this result any more${cause && `: ${cause}`}.`
        : 'The result could not be read. Try again later.',
      buttons: [Dialog.okButton()]
    });
    return;
  }
  const outputs = normalizeServerOutputs(result.outputs ?? []);
  const body = new SimplifiedOutputArea({
    model: new OutputAreaModel({ values: outputs, trusted: false }),
    rendermime
  });
  body.addClass('jp-RunQueue-result');
  const writable =
    cell &&
    !cell.isDisposed &&
    !cell.model.sharedModel.isDisposed &&
    !cell.readOnly;
  const answer = await showDialog({
    title: 'Result kept on the server',
    body,
    buttons: [
      Dialog.cancelButton({ label: 'Close' }),
      ...(writable ? [Dialog.okButton({ label: 'Put in the cell' })] : [])
    ]
  });
  if (answer.button.accept && cell && !cell.isDisposed) {
    applyResult(cell, outputs, result.execution_count);
  }
}
