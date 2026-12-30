/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { Dialog, ISessionContext, showDialog } from '@jupyterlab/apputils';
import type { CodeCell, ICodeCellModel, MarkdownCell } from '@jupyterlab/cells';
import {
  INotebookCellExecutor,
  INotebookModel,
  KernelError
} from '@jupyterlab/notebook';
import { ServerConnection } from '@jupyterlab/services';
import { nullTranslator } from '@jupyterlab/translation';
import { PromiseDelegate } from '@lumino/coreutils';
import { conflictingServerExtensions, conflictMessage } from './conflicts';
import { GestureCollector } from './gestures';
import { IGesture, NotebookQueue, Outcome } from './notebookQueue';
import { untilShown } from './outputReconciliation';
import type { ICellToRun, IResult } from './requestServer';
import { KernelSubmissionQueue } from './submissionQueue';

/** Milliseconds the outputs may take to reach the page once a cell ended. */
const OUTPUTS = 2000;

/**
 * Build the error JupyterLab reports for an execution the kernel did not end
 * with status `ok`, as its own executor does with `new KernelError(reply)`.
 *
 * The answer carries no `ename` / `evalue` / `traceback` of its own: they are
 * those of the `error` output the kernel emitted.
 */
function createKernelError(
  state: string,
  outputs: { output_type?: string }[]
): KernelError {
  const output = outputs.filter(item => item.output_type === 'error').pop() as
    | { ename?: string; evalue?: string; traceback?: string[] }
    | undefined;
  return new KernelError({
    status: 'error',
    ename:
      output?.ename ?? (state === 'interrupted' ? 'KeyboardInterrupt' : ''),
    evalue: output?.evalue ?? '',
    traceback: output?.traceback ?? []
  } as any);
}

/** A code cell to run, with everything as it was when the user asked. */
interface IRun {
  options: INotebookCellExecutor.IRunCellOptions;
  sessionContext: ISessionContext;
  cell: ICellToRun;
  gesture: IGesture;
  done: PromiseDelegate<boolean>;
}

/**
 * Notebook cell executor that queues the cells on the server.
 *
 * The cells one gesture runs are queued together, all or none. The promise of
 * a cell is settled by the end of its execution, not by its acceptance.
 */
export class NotebookCellServerExecutor implements INotebookCellExecutor {
  /**
   * Constructor
   *
   * @param options Constructor options; optionally the server settings, and
   *   whether `jupyterlab-freeze` is there
   */
  constructor(options: {
    serverSettings?: ServerConnection.ISettings;
    honorsFrozen?: () => boolean;
  }) {
    this._serverSettings =
      options.serverSettings ?? ServerConnection.makeSettings();
    this._honorsFrozen = options.honorsFrozen ?? (() => false);
  }

  /** The cells asked for from now on belong to another gesture. */
  endGesture(): void {
    this._gestures.close();
  }

  /** The run queue of a notebook, shared by all that shows or changes it. */
  queueOf(
    notebook: INotebookModel,
    sessionContext: ISessionContext
  ): NotebookQueue {
    let queue = this._queues.get(notebook);
    if (!queue || queue.isDisposed) {
      queue = new NotebookQueue(
        notebook,
        sessionContext,
        this._serverSettings,
        this._submissions
      );
      this._queues.set(notebook, queue);
    }
    return queue;
  }

  /**
   * Execute a given cell of the notebook.
   *
   * @param options Execution options
   * @returns Execution success status
   */
  async runCell(
    options: INotebookCellExecutor.IRunCellOptions
  ): Promise<boolean> {
    const { cell, notebook, notebookConfig, sessionContext } = options;
    // Nothing is awaited before the cell is in its group.
    switch (cell.model.type) {
      case 'markdown':
        (cell as MarkdownCell).rendered = true;
        cell.inputHidden = false;
        options.onCellExecuted({ cell, success: true });
        return true;
      case 'code':
        break;
      default:
        return true;
    }
    const { sharedModel } = cell.model;
    if (conflictingServerExtensions().length > 0) {
      // The routes are those of another extension: ask it nothing. Run All
      // asks for every cell at once: they share one dialog.
      this._conflictDialog ??= this._tell(
        'Cell not executed',
        conflictMessage(conflictingServerExtensions(), []) ?? ''
      ).finally(() => {
        this._conflictDialog = null;
      });
      await this._conflictDialog;
      return false;
    }
    if (!sessionContext) {
      return false;
    }
    const code = sharedModel.getSource();
    /*
     * An empty cell is not worth a round trip.
     *
     * JupyterLab's `CodeCell.execute` does the same: nothing is sent to
     * the kernel, the execution state of the cell is cleared, and the
     * run counts as a success so that "Run All" goes on.
     */
    if (
      !code.trim() &&
      !sessionContext.hasNoKernel &&
      !sessionContext.isTerminating
    ) {
      options.onCellExecutionScheduled({ cell });
      clearExecution(options);
      options.onCellExecuted({ cell, success: true });
      return true;
    }
    if (cell.model.getMetadata('frozen') && this._honorsFrozen()) {
      // jupyterlab-freeze has `CodeCell.execute` do nothing, which is not
      // called here. JupyterLab goes on with the next cell then.
      options.onCellExecutionScheduled({ cell });
      options.onCellExecuted({ cell, success: true });
      return true;
    }
    const tags = cell.model.getMetadata('tags');
    const done = new PromiseDelegate<boolean>();
    this._gestures.add({
      options,
      sessionContext,
      cell: {
        cell_id: sharedModel.getId(),
        code,
        tags: Array.isArray(tags)
          ? tags.filter(t => typeof t === 'string')
          : [],
        record_timing: notebookConfig.recordTiming === true
      },
      gesture: this.queueOf(notebook, sessionContext).gesture(),
      done
    });
    return done.promise;
  }

  /** Run the cells of one gesture. */
  private async _run(runs: IRun[]): Promise<void> {
    const answer = (value: boolean): void =>
      runs.forEach(({ done }) => done.resolve(value));
    const { options, sessionContext } = runs[0];
    try {
      const ready = await this._ready(options, sessionContext);
      if (ready !== null) {
        answer(ready);
        return;
      }
    } catch (error) {
      runs.forEach(({ done }) => done.reject(error));
      return;
    }
    if (sessionContext.hasNoKernel) {
      // The user chose none. JupyterLab clears the cells then: here they keep
      // what they show until the kernel has them, and nothing was asked of it.
      answer(false);
      return;
    }
    // A kernel started for them needs none of the empty ones either.
    const filled = runs.filter(run => run.cell.code.trim());
    for (const run of runs) {
      if (!filled.includes(run)) {
        const { cell } = run.options;
        run.options.onCellExecutionScheduled({ cell });
        clearExecution(run.options);
        run.options.onCellExecuted({ cell, success: true });
        run.done.resolve(true);
      }
    }
    if (filled.length === 0) {
      return;
    }
    const queue = this.queueOf(options.notebook, sessionContext);
    const outcomes = queue.submit(
      filled.map(run => run.cell),
      filled[0].gesture,
      index => {
        const { cell, onCellExecutionScheduled } = filled[index].options;
        if (!cell.isDisposed) {
          onCellExecutionScheduled({ cell });
        }
      }
    );
    filled.forEach((run, index) => {
      outcomes[index]
        .then(outcome => this._settle(run, queue, outcome))
        .then(run.done.resolve.bind(run.done), run.done.reject.bind(run.done));
    });
  }

  /**
   * Get a kernel ready for the cells, and ask the user if one is to be chosen.
   *
   * @returns Null to go on, or what to answer for the cells
   */
  private async _ready(
    options: INotebookCellExecutor.IRunCellOptions,
    sessionContext: ISessionContext
  ): Promise<boolean | null> {
    const trans = (options.translator ?? nullTranslator).load('jupyterlab');
    if (sessionContext.isTerminating) {
      await this._tell(
        trans.__('Kernel Terminating'),
        trans.__(
          'The kernel for %1 appears to be terminating. You can not run any cell for now.',
          sessionContext.session?.path
        )
      );
      return true;
    }
    if (sessionContext.pendingInput) {
      await this._tell(
        trans.__('Cell not executed due to pending input'),
        trans.__(
          'The cell has not been executed to avoid kernel deadlock as there is another pending input! Submit your pending input and try again.'
        )
      );
      return false;
    }
    // The cells of the next gestures wait for the same start, in order.
    let starting = this._starting.get(sessionContext);
    if (!starting && sessionContext.hasNoKernel) {
      starting = (async () => {
        const shouldSelect = await sessionContext.startKernel();
        if (shouldSelect && options.sessionDialogs) {
          await options.sessionDialogs.selectKernel(sessionContext);
        }
      })().finally(() => this._starting.delete(sessionContext));
      this._starting.set(sessionContext, starting);
    }
    await starting;
    return null;
  }

  /**
   * Tell JupyterLab, once, how a cell ended.
   *
   * | state                         | promise | `onCellExecuted` |
   * | ----------------------------- | ------- | ---------------- |
   * | succeeded                     | true    | success          |
   * | failed, interrupted           | rejects | error            |
   * | cancelled, skipped, lost      | false   | no               |
   * | never queued                  | false   | no               |
   * | refused by an unexpected error | rejects | error            |
   */
  private async _settle(
    { options, cell: { cell_id } }: IRun,
    queue: NotebookQueue,
    outcome: Outcome
  ): Promise<boolean> {
    const { cell, onCellExecuted } = options;
    let error: Error;
    if (outcome.kind === 'refused') {
      if (outcome.reason !== 'error') {
        return false;
      }
      error = outcome.error!;
    } else {
      const { result } = outcome;
      if (!['succeeded', 'failed', 'interrupted'].includes(result.state)) {
        return false;
      }
      if (!cell.isDisposed && queue.lastRun(cell_id) === result) {
        await untilShown(cell as CodeCell, result, OUTPUTS);
      }
      if (result.state === 'succeeded') {
        if (cell.isDisposed) {
          return false;
        }
        onCellExecuted({ cell, success: true });
        return true;
      }
      error = createKernelError(result.state, await errorsOf(queue, result));
    }
    if (cell.isDisposed) {
      return false;
    }
    onCellExecuted({ cell, success: false, error: error as KernelError });
    throw error;
  }

  private async _tell(title: string, body: string): Promise<void> {
    await showDialog({ title, body, buttons: [Dialog.okButton()] });
  }

  private _honorsFrozen: () => boolean;
  private _serverSettings: ServerConnection.ISettings;
  private _submissions = new KernelSubmissionQueue();
  private _queues = new WeakMap<INotebookModel, NotebookQueue>();
  private _starting = new WeakMap<ISessionContext, Promise<void>>();
  private _conflictDialog: Promise<void> | null = null;
  private _gestures = new GestureCollector<IRun>(
    runs => void this._run(runs),
    (a, b) => a.options.notebook === b.options.notebook
  );
}

function clearExecution({ cell }: INotebookCellExecutor.IRunCellOptions): void {
  cell.model.sharedModel.transact(() => {
    (cell.model as ICodeCellModel).clearExecution();
  }, false);
}

async function errorsOf(
  queue: NotebookQueue,
  { request_id }: IResult
): Promise<any[]> {
  try {
    const client = await queue.client();
    return (await client.result(request_id, 'errors')).outputs ?? [];
  } catch {
    // It failed all the same.
    return [];
  }
}

export default NotebookCellServerExecutor;
