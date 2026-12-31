/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { ISharedText, IYText } from '@jupyter/ydoc';
import type { JupyterFrontEndPlugin } from '@jupyterlab/application';
import { Notification } from '@jupyterlab/apputils';
import {
  EditorExtensionRegistry,
  IEditorExtensionRegistry,
  ybinding
} from '@jupyterlab/codemirror';
import { INotebookCellExecutor, runCell } from '@jupyterlab/notebook';
import { conflictingServerExtensions } from './conflicts';

export const SHARED_MODEL_BINDING = 'shared-model-binding';

export function standardBinding(shared: ISharedText) {
  const model = shared as IYText;
  return ybinding({
    ytext: model.ysource,
    undoManager: model.undoManager ?? undefined
  });
}

/** This module must be loadable without importing any Loro code. */
export function standardPlugins() {
  const executor: JupyterFrontEndPlugin<INotebookCellExecutor> = {
    id: 'jupyterlab-run-queue:standard-cell-executor',
    autoStart: true,
    provides: INotebookCellExecutor,
    activate: app => {
      const conflict = conflictingServerExtensions().length > 0;
      void app.started.then(() => {
        Notification.warning(
          conflict
            ? 'Run Queue failed to load. Cell execution is blocked due to a server extension conflict.'
            : 'Run Queue failed to load. Using standard JupyterLab. Keep this tab open and avoid editing this notebook on another device.',
          { autoClose: false }
        );
      });
      return { runCell: conflict ? async () => false : runCell };
    }
  };
  const binding: JupyterFrontEndPlugin<void> = {
    id: 'jupyterlab-run-queue:standard-binding',
    autoStart: true,
    requires: [IEditorExtensionRegistry],
    activate: (_app, extensions: IEditorExtensionRegistry) => {
      extensions.addExtension({
        name: SHARED_MODEL_BINDING,
        factory: options => {
          return EditorExtensionRegistry.createImmutableExtension(
            standardBinding(options.model.sharedModel)
          );
        }
      });
    }
  };
  return [executor, binding] as const;
}
