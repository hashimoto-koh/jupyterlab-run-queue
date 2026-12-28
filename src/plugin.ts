/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import { Dialog, Notification, showDialog } from '@jupyterlab/apputils';
import {
  INotebookCellExecutor,
  INotebookTracker,
  NotebookPanel
} from '@jupyterlab/notebook';
import { ISettingRegistry } from '@jupyterlab/settingregistry';
import { IStatusBar } from '@jupyterlab/statusbar';
import {
  conflictingPlugins,
  conflictingServerExtensions,
  conflictMessage
} from './conflicts';
import { NotebookCellServerExecutor } from './executor';
import { restoreKernelModelStatus } from './kernelStatus';
import type { NotebookQueue } from './notebookQueue';
import { NotebookView } from './notebookView';
import { QueueNotifier, QueueStatus } from './queueStatus';
import {
  OUTPUT_RECOVERY_SETTING,
  PLUGIN_ID,
  setOutputRecoveryEnabled
} from './settings';

export const conflictReporter: JupyterFrontEndPlugin<void> = {
  id: 'jupyterlab-run-queue:conflicts',
  description: 'Says which other extensions execute the cells, and the fix.',
  autoStart: true,
  activate: (app: JupyterFrontEnd): void => {
    const message = conflictMessage(
      conflictingServerExtensions(),
      conflictingPlugins(app)
    );
    if (message) {
      console.error(`[jupyterlab-run-queue] ${message}`);
      void app.started.then(() => {
        // JupyterLab cuts a long notification: the commands go in a dialog.
        Notification.error('Another extension executes the notebook cells.', {
          autoClose: false,
          actions: [
            {
              label: 'How to fix',
              callback: () => {
                void showDialog({
                  title: 'JupyterLab Run Queue',
                  body: message,
                  buttons: [Dialog.okButton()]
                });
              }
            }
          ]
        });
      });
    }
  }
};

export const notebookCellExecutor: JupyterFrontEndPlugin<INotebookCellExecutor> =
  {
    id: 'jupyterlab-run-queue:notebook-cell-executor',
    description:
      'Runs the notebook cells through a queue on the server, that goes on without a page.',
    autoStart: true,
    provides: INotebookCellExecutor,
    optional: [ISettingRegistry],
    activate: (
      app: JupyterFrontEnd,
      settingRegistry: ISettingRegistry | null
    ): INotebookCellExecutor => {
      const executor = new NotebookCellServerExecutor({
        serverSettings: app.serviceManager.serverSettings
      });
      app.commands.commandExecuted.connect(() => executor.endGesture());
      // Whether the outputs are recovered over HTTP, now and whenever the
      // user changes their mind; the streaming path alone is the default.
      void settingRegistry
        ?.load(PLUGIN_ID)
        .then(settings => {
          const read = (current: ISettingRegistry.ISettings) => {
            setOutputRecoveryEnabled(
              current.get(OUTPUT_RECOVERY_SETTING).composite === true
            );
          };
          read(settings);
          settings.changed.connect(read);
        })
        .catch(reason => {
          // Without the schema the recovery cannot be asked for, which is
          // worth saying out loud: the outputs then only reach the notebook
          // through the shared document.
          console.warn(
            `[jupyterlab-run-queue] Failed to load the settings of ${PLUGIN_ID}; the output recovery stays off.`,
            reason
          );
        });
      console.log('JupyterLab extension jupyterlab-run-queue is activated!');
      return executor;
    }
  };

export const notebookQueueDisplay: JupyterFrontEndPlugin<void> = {
  id: 'jupyterlab-run-queue:notebook-queue-display',
  description:
    'Shows the run queue in the notebooks, whichever page queued the cells.',
  autoStart: true,
  requires: [INotebookTracker, INotebookCellExecutor],
  optional: [IStatusBar],
  activate: (
    app: JupyterFrontEnd,
    tracker: INotebookTracker,
    executor: INotebookCellExecutor,
    statusBar: IStatusBar | null
  ): void => {
    if (
      !(executor instanceof NotebookCellServerExecutor) ||
      conflictingServerExtensions().length > 0
    ) {
      // Another extension executes the cells; `conflictReporter` says so.
      return;
    }
    const status = new QueueStatus();
    const queues = new Map<NotebookPanel, NotebookQueue>();
    const showCurrent = (): void => {
      const panel = tracker.currentWidget;
      status.queue = (panel && queues.get(panel)) ?? null;
    };
    const follow = async (panel: NotebookPanel): Promise<void> => {
      const { context } = panel;
      await context.ready;
      if (panel.isDisposed) {
        return;
      }
      const queue = executor.queueOf(context.model, context.sessionContext);
      queues.set(panel, queue);
      new NotebookView(panel, queue);
      new QueueNotifier(queue);
      panel.disposed.connect(() => {
        queues.delete(panel);
        queue.dispose();
      });
      showCurrent();
      await context.sessionContext.ready;
      // A page opened while the kernel is busy missed the message saying so.
      await restoreKernelModelStatus(panel);
    };
    const followed = (panel: NotebookPanel): void => {
      void follow(panel).catch(reason => {
        console.warn(
          '[jupyterlab-run-queue] Failed to follow a notebook.',
          reason
        );
      });
    };
    tracker.widgetAdded.connect((_sender, panel) => followed(panel));
    tracker.forEach(followed);
    tracker.currentChanged.connect(showCurrent);
    statusBar?.registerStatusItem('jupyterlab-run-queue:status', {
      item: status,
      align: 'left',
      rank: 3,
      isActive: () => !status.isEmpty,
      activeStateChanged: status.activeChanged
    });
    window.addEventListener('beforeunload', event => {
      // Cells the server does not have would never run.
      if ([...queues.values()].some(queue => queue.unsent > 0)) {
        event.preventDefault();
      }
    });
    window.addEventListener('online', () => {
      queues.forEach(queue => queue.retry());
    });
  }
};
