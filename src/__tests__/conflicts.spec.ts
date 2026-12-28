/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { PageConfig } from '@jupyterlab/coreutils';
import { showDialog } from '@jupyterlab/apputils';
import {
  CONFLICTING_PLUGINS,
  conflictingPlugins,
  conflictingServerExtensions,
  conflictMessage,
  CONFLICTS_OPTION
} from '../conflicts';
import { NotebookCellServerExecutor } from '../executor';
import packageData from '../../package.json';
import { requestServer } from '../requestServer';

jest.mock('@jupyterlab/apputils', () => ({
  Dialog: { okButton: jest.fn() },
  showDialog: jest.fn(async () => undefined)
}));
jest.mock('@jupyterlab/notebook', () => ({ KernelError: class {} }));
jest.mock('../requestServer', () => ({ requestServer: jest.fn() }));

describe('conflicts', () => {
  afterEach(() => {
    PageConfig.setOption(CONFLICTS_OPTION, '');
    jest.clearAllMocks();
  });

  it('finds nothing in an application without the other extensions', () => {
    expect(conflictingPlugins({ hasPlugin: () => false })).toEqual([]);
    expect(conflictingServerExtensions()).toEqual([]);
    expect(conflictMessage([], [])).toBeNull();
  });

  it('names the plugins that are registered and how to disable them', () => {
    const id = 'jupyterlab-cell-queue:executor';
    const plugins = conflictingPlugins({ hasPlugin: other => other === id });

    expect(plugins).toEqual([id]);
    expect(conflictMessage([], plugins)).toContain(
      `jupyter labextension disable ${id}`
    );
  });

  it('disables every conflicting plugin through package.json', () => {
    const disabled = packageData.jupyterlab.disabledExtensions;
    for (const id of CONFLICTING_PLUGINS) {
      expect(disabled.includes(id) || disabled.includes(id.split(':')[0])).toBe(
        true
      );
    }
  });

  it('runs no cell while another server extension serves the routes', async () => {
    PageConfig.setOption(CONFLICTS_OPTION, '["jupyter_server_nbmodel"]');
    const onCellExecuted = jest.fn();
    const executor = new NotebookCellServerExecutor({
      serverSettings: { baseUrl: 'http://localhost/' } as any
    });

    const options: any = {
      cell: { model: { type: 'code' } },
      sessionContext: {},
      onCellExecuted
    };
    // As Run All does.
    const all = [executor.runCell(options), executor.runCell(options)];

    expect(await Promise.all(all)).toEqual([false, false]);
    expect(showDialog).toHaveBeenCalledTimes(1);
    expect(requestServer).not.toHaveBeenCalled();
    expect(onCellExecuted).not.toHaveBeenCalled();
    expect((showDialog as jest.Mock).mock.calls[0][0].body).toContain(
      'jupyter server extension disable jupyter_server_nbmodel'
    );
  });
});
