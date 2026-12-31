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
  const promptNode = document.createElement('div');
  for (const [name, value] of Object.entries({
    model,
    node,
    isDisposed: false,
    readOnly: false,
    inputArea: {
      promptNode,
      setPrompt: (value: string) => {
        promptNode.textContent = `[${value || ' '}]:`;
      }
    },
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

/** The model of a notebook: its id, and what else is in its state. */
export function fakeModel(collaborative: boolean, documentId = 'doc-1'): any {
  const state = new Map<string, any>([['document_id', documentId]]);
  const sharedModel: any = {
    transact: (change: () => void) => change(),
    getState: (key: string) => state.get(key),
    setState: (name: string, newValue: any) => {
      const oldValue = state.get(name);
      state.set(name, newValue);
      sharedModel.changed.emit({ stateChange: [{ name, oldValue, newValue }] });
    }
  };
  sharedModel.changed = new Signal<any, any>(sharedModel);
  return { collaborative, sharedModel };
}

/** The user clears the outputs, as the command of JupyterLab does. */
export function clearOutputs(panel: any, cell: CodeCell): void {
  cell.model.clearExecution();
  (NotebookActions.outputCleared as Signal<any, any>).emit({
    notebook: panel.content,
    cell
  });
}
