/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { Dialog, showDialog } from '@jupyterlab/apputils';
import type { CodeCell } from '@jupyterlab/cells';
import { OutputAreaModel, SimplifiedOutputArea } from '@jupyterlab/outputarea';
import type { IRenderMimeRegistry } from '@jupyterlab/rendermime';
import { Panel, Widget } from '@lumino/widgets';
import { normalizeServerOutputs } from './outputReconciliation';
import { executionOf, lastRunOf, setLastRun } from './executionMetadata';
import type { NotebookQueue } from './notebookQueue';
import {
  IResult,
  mayReadLater,
  QueueClient,
  RequestError
} from './requestServer';

/** Why the server removed a result, by the cause it gives. */
export const REMOVED: { [cause: string]: string } = {
  too_old: 'the time results are kept is over',
  kernel_limit: 'newer results of the same kernel took the place',
  total_limit: 'newer results took the place'
};

const isGone = (error: unknown): boolean =>
  error instanceof RequestError && error.status === 410;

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

/** The same, in one change of the notebook, which every page is told of. */
function putResult(
  { model }: NotebookQueue,
  cell: CodeCell,
  outputs: any[],
  { cell_id, request_id, execution_count }: IResult
): void {
  const { sharedModel } = cell.model;
  model.sharedModel.transact(() => {
    sharedModel.setOutputs(outputs);
    sharedModel.execution_count = execution_count;
    sharedModel.executionState = 'idle';
    if (model.collaborative) {
      setLastRun(model.sharedModel, cell_id, request_id);
    }
  }, false);
}

/** Why outputs cannot be put in a cell any more, if so. */
function refusalOf(
  queue: NotebookQueue,
  cell: CodeCell,
  { cell_id, request_id }: IResult,
  /** The run that the notebook had in the cell as they were shown. */
  before: string | null
): string | null {
  if (cell.isDisposed || cell.model.sharedModel.isDisposed) {
    return 'The cell is not in the notebook any more.';
  }
  if (cell.readOnly) {
    return 'The cell cannot be changed.';
  }
  const running = executionOf(cell);
  if (
    queue.cells().get(cell_id)?.active ||
    (running !== null && running !== request_id)
  ) {
    return 'The cell runs again, and shows the outputs of that execution.';
  }
  const last = queue.lastDelivered(cell_id);
  const has = lastRunOf(queue.model.sharedModel, cell_id);
  if (has !== before && has === request_id) {
    return 'The outputs came to the cell meanwhile.';
  }
  if (has !== before || (last && last.request_id !== request_id)) {
    return 'The cell was run again since: these outputs are not its last ones.';
  }
  return null;
}

/** What to know before outputs are put in a cell that may have them already. */
const WARNINGS = {
  elsewhere:
    'The notebook on the server has these outputs. Reload the page to see them there: put in the cell from here, they may be in the notebook twice.',
  unsure:
    'The notebook on the server may have these outputs already: put in the cell from here, they may be in the notebook twice.'
};

/**
 * Show a result the server keeps, and put it in its cell if the user says so.
 *
 * @returns Whether it was put there
 */
export async function showResult(
  queue: NotebookQueue,
  { request_id }: IResult,
  rendermime: IRenderMimeRegistry,
  /** None when it is not in the notebook any more. */
  cell: CodeCell | null,
  /** Whether the notebook on the server has it, and this page does not. */
  where?: keyof typeof WARNINGS
): Promise<boolean> {
  let result: IResult;
  let client: QueueClient;
  try {
    client = await queue.client();
    result = await client.result(request_id, 'all');
  } catch (error) {
    const gone = isGone(error);
    if (gone) {
      // The cell and the panel still offer it.
      void queue.review().catch(() => undefined);
    }
    const cause = (gone && REMOVED[(error as RequestError).cause ?? '']) || '';
    await showDialog({
      title: 'No result to show',
      body: gone
        ? `The server does not keep this result any more${cause && `: ${cause}`}.`
        : 'The result could not be read. Try again later.',
      buttons: [Dialog.okButton()]
    });
    return false;
  }
  const before = lastRunOf(queue.model.sharedModel, result.cell_id);
  const outputs = normalizeServerOutputs(result.outputs ?? []);
  const area = new SimplifiedOutputArea({
    model: new OutputAreaModel({ values: outputs, trusted: false }),
    rendermime
  });
  area.addClass('jp-RunQueue-result');
  // As the model has them, which handles `\r` and `\b`.
  const shown = area.model.toJSON();
  const writable =
    result.superseded === false &&
    cell &&
    !cell.isDisposed &&
    !cell.model.sharedModel.isDisposed &&
    !cell.readOnly;
  let body: Widget = area;
  if (writable && where) {
    const node = document.createElement('div');
    node.textContent = WARNINGS[where];
    const panel = new Panel();
    panel.addWidget(new Widget({ node }));
    panel.addWidget(area);
    body = panel;
  }
  const answer = await showDialog({
    title:
      result.superseded === false
        ? 'Result kept on the server'
        : 'View only — this may not be the latest result for this cell',
    body,
    buttons: [
      Dialog.cancelButton({ label: 'Close' }),
      ...(writable ? [Dialog.okButton({ label: 'Put in the cell' })] : [])
    ]
  });
  if (!answer.button.accept || !writable || !cell) {
    return false;
  }
  // The dialog may have been open for long.
  let refusal: string | null;
  try {
    // The server says it in one answer: what is known here is of several.
    const { superseded } = await client.result(request_id, 'none');
    const { documentId } = await queue.client();
    refusal =
      documentId !== client.documentId
        ? 'This is another notebook by now.'
        : refusalOf(queue, cell, result, before);
    if (!refusal && superseded !== false) {
      refusal =
        'The cell was run again since, or the server cannot confirm these are its latest outputs.';
    }
  } catch (error) {
    refusal = `It is not known whether the cell was run again since${
      isGone(error) ? ': the server does not keep this result any more' : ''
    }.${mayReadLater(error) ? ' Try again later.' : ''}`;
  }
  if (refusal) {
    // The cell and the panel may still offer it.
    void queue.review().catch(() => undefined);
    await showDialog({
      title: 'Not put in the cell',
      body: refusal,
      buttons: [Dialog.okButton()]
    });
    return false;
  }
  putResult(queue, cell, shown, result);
  queue.tellPut(result);
  return true;
}
