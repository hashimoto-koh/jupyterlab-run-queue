/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { CodeCell } from '@jupyterlab/cells';
import { executionOf } from '../executionMetadata';
import {
  isOutputPrefix,
  reconcileOutputSnapshot,
  StalledOutputs,
  normalizeServerOutputs
} from '../outputReconciliation';
import { KernelSubmissionQueue } from '../submissionQueue';
import { restoreKernelModelStatus, restoreKernelStatus } from '../kernelStatus';
import type { NotebookPanel } from '@jupyterlab/notebook';

const stream = (text: string): any => ({
  output_type: 'stream',
  name: 'stdout',
  text
});

function createCell(outputs: any[]): {
  cell: CodeCell;
  add: jest.Mock;
  clear: jest.Mock;
  setOutputs: jest.Mock;
} {
  const add = jest.fn();
  const clear = jest.fn();
  const setOutputs = jest.fn();
  return {
    cell: {
      model: {
        sharedModel: {
          getId: () => 'cell-id',
          getOutputs: () => outputs,
          setOutputs
        }
      },
      outputArea: { model: { add, clear } }
    } as unknown as CodeCell,
    add,
    clear,
    setOutputs
  };
}

describe('jupyterlab-run-queue', () => {
  it('restores status through the standard kernel connection', () => {
    const updateStatus = jest.fn();
    const panel = {
      context: {
        sessionContext: {
          session: { kernel: { _updateStatus: updateStatus } }
        }
      }
    } as unknown as NotebookPanel;

    expect(restoreKernelStatus(panel, 'busy')).toBe(true);
    expect(updateStatus).toHaveBeenCalledWith('busy');
  });

  it('restores the execution state from the existing kernel model', async () => {
    const updateStatus = jest.fn();
    const refreshRunning = jest.fn().mockResolvedValue(undefined);
    const panel = {
      context: {
        sessionContext: {
          kernelManager: {
            refreshRunning,
            running: () =>
              [{ id: 'kernel-id', execution_state: 'busy' }][Symbol.iterator]()
          },
          session: {
            kernel: {
              id: 'kernel-id',
              status: 'unknown',
              _updateStatus: updateStatus
            }
          }
        }
      }
    } as unknown as NotebookPanel;

    expect(await restoreKernelModelStatus(panel)).toBe(true);
    expect(refreshRunning).toHaveBeenCalledTimes(1);
    expect(updateStatus).toHaveBeenCalledWith('busy');
  });

  it('keeps the stream an interrupt stopped and adds the error', () => {
    // The cell read the kernel further than the snapshot did; the snapshot
    // carries the error that stopped it. Both are true, and both are kept.
    const { cell, add, setOutputs } = createCell([stream('1\n2\n3\n')]);
    const error = {
      output_type: 'error',
      ename: 'KeyboardInterrupt',
      evalue: '',
      traceback: []
    };

    reconcileOutputSnapshot(cell, [stream('1\n2\n'), error]);

    expect(setOutputs).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(error);
  });

  it('never shortens a stream the cell already shows', () => {
    const { cell, add, setOutputs } = createCell([stream('1\n2\n3\n')]);

    reconcileOutputSnapshot(cell, [stream('1\n')]);

    expect(setOutputs).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('replaces outputs that cannot be reached by appending', () => {
    const { cell, setOutputs } = createCell([
      { output_type: 'display_data', data: { 'text/plain': 'old' } }
    ]);
    const updated = [
      { output_type: 'display_data', data: { 'text/plain': 'new' } }
    ];

    reconcileOutputSnapshot(cell, updated);

    expect(setOutputs).toHaveBeenCalledWith(updated);
  });

  it('reads the request a cell is marked with', () => {
    const marked = (metadata: unknown): string | null =>
      executionOf({
        model: { getMetadata: () => metadata }
      } as unknown as CodeCell);

    expect(marked({ requestId: 'request-id', kernelId: 'k' })).toBe(
      'request-id'
    );
    expect(marked(undefined)).toBeNull();
    expect(marked({ requestId: 1 })).toBeNull();
  });

  it('serializes request submission to the same kernel', async () => {
    const queue = new KernelSubmissionQueue();

    const releaseFirst = await queue.acquire('kernel-id');
    let secondAcquired = false;
    const secondTurn = queue.acquire('kernel-id').then(release => {
      secondAcquired = true;
      return release;
    });

    await Promise.resolve();
    expect(secondAcquired).toBe(false);
    releaseFirst();
    const releaseSecond = await secondTurn;
    expect(secondAcquired).toBe(true);
    releaseSecond();
  });

  it('recognizes a shorter stream snapshot as a prefix', () => {
    expect(isOutputPrefix([stream('1\n')], [stream('1\n2\n')])).toBe(true);
    expect(isOutputPrefix([stream('1\n2\n')], [stream('1\n')])).toBe(false);
  });

  it('does not erase output for an initial empty snapshot', () => {
    const { cell, clear, setOutputs } = createCell([stream('1\n')]);

    reconcileOutputSnapshot(cell, []);

    expect(clear).not.toHaveBeenCalled();
    expect(setOutputs).not.toHaveBeenCalled();
  });

  it('does not replace output with an older stream snapshot', () => {
    const { cell, add, setOutputs } = createCell([stream('1\n2\n')]);

    reconcileOutputSnapshot(cell, [stream('1\n')], []);

    expect(add).not.toHaveBeenCalled();
    expect(setOutputs).not.toHaveBeenCalled();
  });

  it('appends only the missing stream suffix', () => {
    const { cell, add, setOutputs } = createCell([stream('1\n')]);

    reconcileOutputSnapshot(cell, [stream('1\n2\n')], [stream('1\n')]);

    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(stream('2\n'));
    expect(setOutputs).not.toHaveBeenCalled();
  });

  it.each([
    ['10%\r50%\r100%', '100%'],
    ['ab\bc\n', 'ac\n'],
    ['a\r\nb', 'a\nb'],
    ['1234567\rabc', 'abc4567']
  ])('shows the stream %j as a terminal does', (text, shown) => {
    expect(normalizeServerOutputs([stream(text)])[0].text).toBe(shown);
  });
});

describe('StalledOutputs', () => {
  const out = (text: string) => [
    { output_type: 'stream', name: 'stdout', text }
  ];

  it('leaves a document that is only late alone', () => {
    const stalled = new StalledOutputs(2000);
    expect(stalled.check(out('old\n'), out('1\n'), 0)).toBe(false);
    expect(stalled.check(out('old\n'), out('1\n'), 1999)).toBe(false);
    // It always lacks the last line, but it goes on.
    for (let line = 1; line < 9; line++) {
      const now = 1000 + 1000 * line;
      expect(
        stalled.check(out('1\n'.repeat(line)), out('1\n'.repeat(line + 1)), now)
      ).toBe(false);
    }
    // Nothing new to bring, for long.
    expect(stalled.check(out('done\n'), out('done\n'), 20_000)).toBe(false);
    expect(stalled.check(out('done\n'), out('done\n'), 90_000)).toBe(false);
    expect(stalled.check(out('done\n'), out('done\nmore\n'), 90_100)).toBe(
      false
    );
  });

  it('tells of one that stopped, until it goes on by itself', () => {
    const stalled = new StalledOutputs(2000);
    expect(stalled.check([], out('1\n'), 0)).toBe(false);
    expect(stalled.check([], out('1\n2\n'), 2000)).toBe(true);
    // What this page wrote is not the document going on.
    stalled.wrote(out('1\n2\n'));
    expect(stalled.check(out('1\n2\n'), out('1\n2\n3\n'), 2100)).toBe(true);
    stalled.wrote(out('1\n2\n3\n'));
    expect(stalled.check(out('other\n'), out('1\n'), 2200)).toBe(false);
    // Cleared on the server.
    expect(stalled.check(out('other\n'), [], 4200)).toBe(true);
  });
});
