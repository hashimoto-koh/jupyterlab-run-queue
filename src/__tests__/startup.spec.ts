/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { Notification } from '@jupyterlab/apputils';
import { PageConfig } from '@jupyterlab/coreutils';
import { runCell } from '@jupyterlab/notebook';
import { CONFLICTS_OPTION } from '../conflicts';
import { NotebookCellServerExecutor } from '../executor';
import { BACKEND_OPTION } from '../loro/backend';
import { notebookCellExecutor, notebookQueueDisplay } from '../plugin';
import { standardPlugins } from '../standard';

jest.mock('@jupyterlab/application', () => ({}));
jest.mock('@jupyterlab/apputils', () => ({
  Notification: { warning: jest.fn() }
}));
jest.mock('@jupyterlab/notebook', () => ({
  runCell: jest.fn(async () => true)
}));
jest.mock('@jupyterlab/codemirror', () => ({
  EditorExtensionRegistry: {
    createImmutableExtension: (extension: unknown) => extension
  },
  ybinding: (options: unknown) => options
}));
jest.mock('@jupyterlab/statusbar', () => ({}));
jest.mock('../icon', () => ({}));
jest.mock('../panel', () => ({}));
jest.mock('../notebookView', () => ({}));

describe('cell execution on startup', () => {
  const app = {
    started: Promise.resolve(),
    serviceManager: { serverSettings: { fetch: jest.fn() } },
    commands: { commandExecuted: { connect: jest.fn() } }
  };

  afterEach(() => {
    PageConfig.setOption(BACKEND_OPTION, '');
    PageConfig.setOption(CONFLICTS_OPTION, '');
    jest.clearAllMocks();
  });

  it('runs 1 + 1 once with JupyterLab and never starts a queue on the old server', async () => {
    const executor = await notebookCellExecutor.activate(app as any);
    const options = { cell: { model: { type: 'code', source: '1 + 1' } } };
    expect(await executor.runCell(options as any)).toBe(true);
    expect(runCell).toHaveBeenCalledTimes(1);
    expect(runCell).toHaveBeenCalledWith(options);
    await notebookQueueDisplay.activate(
      app as any,
      {},
      executor,
      null,
      null,
      null
    );
    expect(app.serviceManager.serverSettings.fetch).not.toHaveBeenCalled();
    expect(app.commands.commandExecuted.connect).not.toHaveBeenCalled();
    expect(Notification.warning).toHaveBeenCalledWith(
      expect.stringMatching(/Run Queue is off.*Restart Jupyter Server/),
      { autoClose: false }
    );
  });

  it('keeps standard execution and editor bindings if Loro cannot load', async () => {
    PageConfig.setOption(BACKEND_OPTION, 'loro');
    const [executor, binding] = standardPlugins();
    const service = await executor.activate(app as any);
    expect(service.runCell).toBe(runCell);
    expect(Notification.warning).toHaveBeenCalledWith(
      expect.stringMatching(/Run Queue failed to load/),
      { autoClose: false }
    );
    const addExtension = jest.fn();
    await binding.activate(app as any, { addExtension });
    const extension = addExtension.mock.calls[0][0];
    expect(extension.name).toBe('shared-model-binding');
    const sharedModel = { ysource: {}, undoManager: {} };
    expect(extension.factory({ model: { sharedModel } })).toEqual({
      ytext: sharedModel.ysource,
      undoManager: sharedModel.undoManager
    });
  });

  it('does not bypass a server conflict when Loro cannot load', async () => {
    PageConfig.setOption(CONFLICTS_OPTION, '["jupyter_server_nbmodel"]');
    const [executor] = standardPlugins();
    const service = await executor.activate(app as any);
    expect(await service.runCell({} as any)).toBe(false);
    expect(runCell).not.toHaveBeenCalled();
  });

  it.each(['loro', 'yjs'])(
    'uses the server queue after a restart with %s',
    async backend => {
      PageConfig.setOption(BACKEND_OPTION, backend);
      const executor = await notebookCellExecutor.activate(app as any);
      expect(executor).toBeInstanceOf(NotebookCellServerExecutor);
      expect(Notification.warning).not.toHaveBeenCalled();
      expect(app.commands.commandExecuted.connect).toHaveBeenCalledTimes(1);
    }
  );

  it('preserves the refusal when the server reports an explicit conflict', async () => {
    PageConfig.setOption(CONFLICTS_OPTION, '["jupyter_server_nbmodel"]');
    const executor = await notebookCellExecutor.activate(app as any);
    expect(executor).toBeInstanceOf(NotebookCellServerExecutor);
    expect(Notification.warning).not.toHaveBeenCalled();
  });
});
