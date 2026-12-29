/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { ISharedCodeCell } from '@jupyter/ydoc';
import { CodeCell, CodeCellModel } from '@jupyterlab/cells';
import { NotebookActions } from '@jupyterlab/notebook';
import { Signal } from '@lumino/signaling';

/** A cell with the model of JupyterLab, and next to nothing of its widget. */
export function fakeCell(sharedModel: ISharedCodeCell): CodeCell {
  const model = new CodeCellModel({ sharedModel });
  const made = Object.create(CodeCell.prototype);
  const node = document.createElement('div');
  for (const [name, value] of Object.entries({
    model,
    node,
    isDisposed: false,
    readOnly: false,
    outputArea: { model: model.outputs },
    toggleClass: () => false,
    disposed: new Signal<any, void>(made)
  })) {
    Object.defineProperty(made, name, { value, configurable: true });
  }
  return made;
}

export function fakePanel(model: any, widgets: CodeCell[]): any {
  const panel: any = {
    isDisposed: false,
    context: { model },
    content: { widgets, node: document.createElement('div'), model }
  };
  panel.disposed = new Signal(panel);
  panel.content.modelContentChanged = new Signal(panel.content);
  return panel;
}

/** The user clears the outputs, as the command of JupyterLab does. */
export function clearOutputs(panel: any, cell: CodeCell): void {
  cell.model.clearExecution();
  (NotebookActions.outputCleared as Signal<any, any>).emit({
    notebook: panel.content,
    cell
  });
}
