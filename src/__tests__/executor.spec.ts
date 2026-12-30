/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { CodeCell } from '@jupyterlab/cells';
import { showDialog } from '@jupyterlab/apputils';
import { KernelError } from '@jupyterlab/notebook';
import { NotebookCellServerExecutor } from '../executor';
import { FakeServer, fakeSession, settle } from './fakeServer';

/*
 * The real modules pull in the whole JupyterLab UI, which Jest cannot load
 * (ESM-only dependencies). `KernelError` is stubbed with the shape of the one
 * of `@jupyterlab/notebook`.
 */
jest.mock('@jupyterlab/apputils', () => ({
  Dialog: { okButton: jest.fn() },
  showDialog: jest.fn()
}));
jest.mock('@jupyterlab/notebook', () => ({
  KernelError: class KernelError extends Error {
    readonly errorName: string;
    readonly errorValue: string;
    readonly traceback: string[];
    constructor(content: any) {
      super(`KernelReplyNotOK: ${content.ename} ${content.evalue}`);
      this.errorName = content.ename;
      this.errorValue = content.evalue;
      this.traceback = content.traceback;
    }
  }
}));

const errorOutput = {
  output_type: 'error',
  ename: 'ZeroDivisionError',
  evalue: 'division by zero',
  traceback: ['Traceback (most recent call last)', 'ZeroDivisionError']
};

let server: FakeServer;
let executor: NotebookCellServerExecutor;
let sessionContext: any;
let notebook: any;

function createRun(
  source: string,
  id = 'cell-id',
  metadata: { [key: string]: any } = {}
) {
  const sharedModel = {
    getSource: () => source,
    getId: () => id,
    execution_count: null as number | null,
    executionState: 'idle',
    changed: { connect: jest.fn(), disconnect: jest.fn() },
    transact: jest.fn((fn: () => void) => fn())
  };
  const clearExecution = jest.fn();
  const outputs = { clear: jest.fn(), add: jest.fn() };
  const cell = {
    isDisposed: false,
    model: {
      type: 'code',
      // As if the shared document were always ahead.
      executionCount: 1,
      sharedModel,
      clearExecution,
      getMetadata: (key: string) => metadata[key]
    },
    outputArea: { model: outputs }
  } as unknown as CodeCell;
  const onCellExecuted = jest.fn();
  const onCellExecutionScheduled = jest.fn();
  const options: any = {
    cell,
    notebook,
    notebookConfig: { recordTiming: false },
    onCellExecuted,
    onCellExecutionScheduled,
    sessionContext
  };
  return {
    options,
    onCellExecuted,
    onCellExecutionScheduled,
    clearExecution,
    outputs
  };
}

/** What the promise of each cell came to. */
function follow(promises: Promise<boolean>[]): unknown[] {
  const known: unknown[] = promises.map(() => 'pending');
  promises.forEach((promise, index) => {
    promise.then(
      value => (known[index] = value),
      error => (known[index] = error)
    );
  });
  return known;
}

describe('NotebookCellServerExecutor.runCell', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    server = new FakeServer();
    sessionContext = fakeSession();
    notebook = {
      collaborative: true,
      sharedModel: { getState: () => 'doc-id' }
    };
    executor = new NotebookCellServerExecutor({
      serverSettings: server.settings
    });
  });

  afterEach(() => {
    executor.queueOf(notebook, sessionContext).dispose();
    jest.useRealTimers();
    (showDialog as jest.Mock).mockReset();
  });

  it('signals the kernel error of a failed execution', async () => {
    const { options, onCellExecuted } = createRun('1/0');

    const ended = follow([executor.runCell(options)]);
    await settle(300);
    server.end('failed', { outputs: [errorOutput] });
    await settle(1000);

    expect(onCellExecuted).toHaveBeenCalledTimes(1);
    const args = onCellExecuted.mock.calls[0][0];
    expect(args.success).toBe(false);
    expect(args.error).toBeInstanceOf(KernelError);
    expect(args.error.errorName).toBe('ZeroDivisionError');
    expect(args.error.errorValue).toBe('division by zero');
    expect(args.error.traceback).toEqual(errorOutput.traceback);
    // JupyterLab stops on this, and knows it by this message.
    expect(ended[0]).toBe(args.error);
    expect(args.error.message).toMatch(/^KernelReplyNotOK/);
  });

  it('signals no error for a successful execution', async () => {
    const { options, onCellExecuted, onCellExecutionScheduled } =
      createRun('1');

    const ended = follow([executor.runCell(options)]);
    await settle(300);
    // Accepted by the server, which is not executed.
    expect(onCellExecutionScheduled).toHaveBeenCalledTimes(1);
    expect(onCellExecuted).not.toHaveBeenCalled();
    expect(ended).toEqual(['pending']);
    server.end('succeeded');
    await settle(1000);

    expect(ended).toEqual([true]);
    expect(onCellExecuted).toHaveBeenCalledWith(
      expect.objectContaining({ success: true })
    );
    expect(onCellExecuted.mock.calls[0][0].error).toBeUndefined();
  });

  it('signals the caught error when the request fails', async () => {
    server.intercept = ({ method }) =>
      method === 'POST'
        ? { status: 403, body: { message: 'Forbidden' } }
        : undefined;
    const { options, onCellExecuted, onCellExecutionScheduled } =
      createRun('1');

    const ended = follow([executor.runCell(options)]);
    await settle(1000);

    expect(ended[0]).toMatchObject({ status: 403 });
    expect(onCellExecuted.mock.calls).toEqual([
      [{ cell: options.cell, success: false, error: ended[0] }]
    ]);
    expect(onCellExecutionScheduled).not.toHaveBeenCalled();
  });

  it.each(['', '   ', '\n\t \n'])(
    'does not submit the empty cell %j to the server',
    async source => {
      const { options, onCellExecuted, clearExecution } = createRun(source);

      await expect(executor.runCell(options)).resolves.toBe(true);

      expect(server.submitted()).toEqual([]);
      expect(clearExecution).toHaveBeenCalledTimes(1);
      expect(onCellExecuted).toHaveBeenCalledTimes(1);
      expect(onCellExecuted).toHaveBeenCalledWith({
        cell: options.cell,
        success: true
      });
    }
  );

  it.each([true, false])(
    'does not run a frozen cell if jupyterlab-freeze is there: %s',
    async installed => {
      const freezing = new NotebookCellServerExecutor({
        serverSettings: server.settings,
        honorsFrozen: () => installed
      });
      const { options, onCellExecuted, clearExecution } = createRun('1', 'A', {
        frozen: true
      });

      const ended = follow([freezing.runCell(options)]);
      await settle(300);
      expect(server.submitted()).toHaveLength(installed ? 0 : 1);
      if (!installed) {
        server.end('succeeded');
        await settle(1000);
      }

      expect(ended).toEqual([true]);
      expect(clearExecution).not.toHaveBeenCalled();
      expect(onCellExecuted).toHaveBeenCalledTimes(1);
    }
  );

  it('still submits a cell with code', async () => {
    const { options, onCellExecuted } = createRun('1', 'A', {
      tags: ['raises-exception']
    });

    const ended = follow([executor.runCell(options)]);
    await settle(300);
    server.end('succeeded');
    await settle(1000);

    expect(ended).toEqual([true]);
    const posted = server.calls.filter(({ method }) => method === 'POST');
    expect(posted.map(({ body }) => body.cells)).toEqual([
      [
        {
          cell_id: 'A',
          code: '1',
          tags: ['raises-exception'],
          record_timing: false
        }
      ]
    ]);
    expect(onCellExecuted).toHaveBeenCalledWith(
      expect.objectContaining({ success: true })
    );
  });

  it.each([
    ['cancelled', false, 0],
    ['skipped', false, 0],
    ['lost', false, 0],
    ['interrupted', 'KeyboardInterrupt', 1]
  ])('ends a cell that is %s once', async (state, value, signals) => {
    const { options, onCellExecuted } = createRun('1');
    const ended = follow([executor.runCell(options)]);
    await settle(300);
    server.end(state);
    await settle(20_000);

    expect((ended[0] as any).errorName ?? ended[0]).toBe(value);
    expect(onCellExecuted).toHaveBeenCalledTimes(signals);
    expect(showDialog).not.toHaveBeenCalled();
  });

  it('queues the cells of a loop together, and those of a command apart', async () => {
    const runs = ['a', 'b', 'c', 'd'].map(name => createRun(name, name));
    void executor.runCell(runs[0].options);
    void executor.runCell(runs[1].options);
    executor.endGesture();
    void executor.runCell(runs[2].options);
    await Promise.resolve();
    void executor.runCell(runs[3].options);
    await settle(1000);

    expect(server.submitted()).toEqual([['a', 'b'], ['c'], ['d']]);
  });

  it('leaves the outputs of a cell that waits alone', async () => {
    const [a, b] = [createRun('a', 'A'), createRun('b', 'B')];
    void executor.runCell(a.options);
    void executor.runCell(b.options);
    await settle(1000);
    for (const { outputs, clearExecution, options } of [a, b]) {
      expect(outputs.clear).not.toHaveBeenCalled();
      expect(clearExecution).not.toHaveBeenCalled();
      expect(options.cell.model.sharedModel.executionState).toBe('idle');
    }
  });

  it.each(['no kernel is chosen', 'there is no session'])(
    'leaves the cells alone when %s, and says that they did not run',
    async why => {
      const runs = [createRun('a', 'A'), createRun('', 'B')];
      const selectKernel = jest.fn(async () => undefined);
      sessionContext.hasNoKernel = true;
      sessionContext.startKernel = jest.fn(async () => true);
      const ended = follow(
        runs.map(({ options }) =>
          executor.runCell({
            ...options,
            sessionDialogs: { selectKernel },
            ...(why === 'there is no session' && { sessionContext: undefined })
          })
        )
      );
      await settle(1000);

      expect(selectKernel).toHaveBeenCalledTimes(
        why === 'there is no session' ? 0 : 1
      );
      expect(ended).toEqual([false, false]);
      for (const { clearExecution, onCellExecuted } of runs) {
        expect(clearExecution).not.toHaveBeenCalled();
        expect(onCellExecuted).not.toHaveBeenCalled();
      }
      expect(server.submitted()).toEqual([]);
    }
  );

  it('starts one kernel for the gestures made before it is there', async () => {
    sessionContext.hasNoKernel = true;
    const { session } = sessionContext;
    sessionContext.session = null;
    sessionContext.startKernel = jest.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 1000));
      sessionContext.session = session;
      sessionContext.hasNoKernel = false;
      return false;
    });
    const ended = follow([
      executor.runCell(createRun('a', 'A').options),
      executor.runCell(createRun('b', 'B').options)
    ]);
    await settle(500);
    ended.push(...follow([executor.runCell(createRun('c', 'C').options)]));
    expect(server.submitted()).toEqual([]);
    await settle(1500);

    expect(sessionContext.startKernel).toHaveBeenCalledTimes(1);
    expect(server.submitted()).toEqual([['a', 'b'], ['c']]);
    expect(ended).toEqual(['pending', 'pending', 'pending']);
  });

  it('does not report a cell that was closed meanwhile', async () => {
    const { options, onCellExecuted } = createRun('1/0');
    const ended = follow([executor.runCell(options)]);
    await settle(300);
    options.cell.isDisposed = true;
    server.end('failed', { outputs: [errorOutput] });
    await settle(1000);
    expect(ended).toEqual([false]);
    expect(onCellExecuted).not.toHaveBeenCalled();
  });
});
