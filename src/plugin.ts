/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import {
  ILayoutRestorer,
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import {
  Dialog,
  ICommandPalette,
  Notification,
  showDialog
} from '@jupyterlab/apputils';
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
import { queueIcon } from './icon';
import { restoreKernelModelStatus } from './kernelStatus';
import { LocalEdits } from './localEdits';
import type { NotebookQueue } from './notebookQueue';
import { NotebookView } from './notebookView';
import { correctCellChanges } from './outputChanges';
import { canStop, IFollowed, RunQueuePanel, selectedWaiting } from './panel';
import { QueueEdits } from './queueEdits';
import { QueueNotifier, QueueStatus, tellChange } from './queueStatus';
import {
  OUTPUT_RECOVERY_SETTING,
  PLUGIN_ID,
  setOutputRecoveryEnabled
} from './settings';

const CommandIds = {
  show: 'run-queue:show',
  stop: 'run-queue:stop-after-current',
  remove: 'run-queue:remove-selected-cells'
};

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
        serverSettings: app.serviceManager.serverSettings,
        // A frozen cell runs in a JupyterLab that cannot thaw it.
        honorsFrozen: () => app.hasPlugin('jupyterlab_freeze:plugin')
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
  optional: [IStatusBar, ICommandPalette, ILayoutRestorer],
  activate: (
    app: JupyterFrontEnd,
    tracker: INotebookTracker,
    executor: INotebookCellExecutor,
    statusBar: IStatusBar | null,
    palette: ICommandPalette | null,
    restorer: ILayoutRestorer | null
  ): void => {
    if (
      !(executor instanceof NotebookCellServerExecutor) ||
      conflictingServerExtensions().length > 0
    ) {
      // Another extension executes the cells; `conflictReporter` says so.
      return;
    }
    const { commands, shell } = app;
    const status = new QueueStatus(
      () => void commands.execute(CommandIds.show)
    );
    const panels = new Map<NotebookPanel, IFollowed>();
    // Two views of a notebook have the same queue.
    const edits = new Map<NotebookQueue, QueueEdits>();
    const current = (): (IFollowed & { panel: NotebookPanel }) | null => {
      const panel = tracker.currentWidget;
      const followed = panel && panels.get(panel);
      return followed ? { panel, ...followed } : null;
    };
    const sidebar = new RunQueuePanel(
      tracker,
      panel => panels.get(panel) ?? null,
      {
        stop: () => void commands.execute(CommandIds.stop),
        removeSelected: () => void commands.execute(CommandIds.remove),
        remove: requestId =>
          void current()
            ?.queue.remove(requestId)
            .then(outcome => tellChange('remove', outcome))
      },
      panel => shell.activateById(panel.id)
    );
    sidebar.title.icon = queueIcon;
    shell.add(sidebar, 'right', { rank: 900 });
    restorer?.add(sidebar, sidebar.id);

    commands.addCommand(CommandIds.show, {
      label: 'Show Run Queue',
      caption: 'Show the cells of this notebook that run or wait on the server',
      execute: () => shell.activateById(sidebar.id)
    });
    commands.addCommand(CommandIds.stop, {
      label: 'Stop After Current Cell',
      caption: 'Let the running cell finish, and take out the others that wait',
      isEnabled: () => {
        const queue = current()?.queue;
        return !!queue && canStop(queue);
      },
      execute: async () => {
        const outcome = await current()?.queue.stopAfterCurrent();
        if (outcome) {
          tellChange('stop', outcome);
        }
      }
    });
    commands.addCommand(CommandIds.remove, {
      label: 'Remove Selected Cells From Run Queue',
      caption: 'Take the selected cells out of the queue if they still wait',
      isEnabled: () => {
        const now = current();
        return !!now && selectedWaiting(now.panel, now.queue).length > 0;
      },
      execute: async () => {
        const now = current();
        const cells = now ? selectedWaiting(now.panel, now.queue) : [];
        if (now && cells.length > 0) {
          tellChange('remove', await now.queue.removeCells(cells));
        }
      }
    });
    for (const command of Object.values(CommandIds)) {
      palette?.addItem({ command, category: 'Run Queue' });
    }
    app.contextMenu.addItem({
      command: CommandIds.remove,
      selector: '.jp-Notebook .jp-CodeCell',
      rank: 12
    });
    app.contextMenu.addItem({
      command: CommandIds.stop,
      selector: '.jp-Notebook',
      rank: 12
    });
    const enabled = (): void => {
      commands.notifyCommandChanged(CommandIds.stop);
      commands.notifyCommandChanged(CommandIds.remove);
    };
    tracker.selectionChanged.connect(enabled);

    const showCurrent = (): void => {
      status.queue = current()?.queue ?? null;
      sidebar.update();
      enabled();
    };
    /** What there is one of for a notebook, however many views it has. */
    const followQueue = (
      panel: NotebookPanel,
      queue: NotebookQueue
    ): QueueEdits => {
      let known = edits.get(queue);
      if (!known) {
        const { sharedModel } = panel.context.model;
        correctCellChanges(sharedModel);
        known = new QueueEdits(queue, sharedModel, new LocalEdits(sharedModel));
        edits.set(queue, known);
        known.told.connect((_, { kind, outcome }) => tellChange(kind, outcome));
        queue.changed.connect(enabled);
        new QueueNotifier(queue);
        queue.sessionContext.disposed.connect(() => {
          known!.dispose();
          edits.delete(queue);
        });
      }
      return known;
    };
    const follow = async (panel: NotebookPanel): Promise<void> => {
      const { context } = panel;
      await context.ready;
      if (panel.isDisposed) {
        return;
      }
      const queue = executor.queueOf(context.model, context.sessionContext);
      const followed = { queue, edits: followQueue(panel, queue) };
      panels.set(panel, followed);
      new NotebookView(panel, queue, followed.edits);
      // The queue goes with its session, when the last view is closed.
      panel.disposed.connect(() => {
        panels.delete(panel);
        showCurrent();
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
      // Cells the server does not have would never run, and an edit it does
      // not have would run as it was.
      edits.forEach(edit => edit.confirm());
      const unsettled = ([queue, edit]: [NotebookQueue, QueueEdits]): boolean =>
        queue.unsent > 0 || queue.changing > 0 || edit.pending;
      if ([...edits].some(unsettled)) {
        event.preventDefault();
      }
    });
    window.addEventListener('online', () => {
      edits.forEach((_, queue) => queue.retry());
    });
  }
};
