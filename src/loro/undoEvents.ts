/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { LoroNotebook } from '@datalayer/nbmodel/jupyter';

type Item = { meta: Map<unknown, unknown> };
type Listener = (event: { stackItem: Item; type: 'undo' | 'redo' }) => void;

/**
 * Let JupyterLab undo what was done to the cells of a Loro notebook.
 *
 * Its "Undo Cell Operation" listens to the undo manager as it does to the one
 * of Yjs, for the step that is undone. The one of `@datalayer/nbmodel` has no
 * events (as of 2.1.1), so that the command failed before it undid anything.
 */
export function addUndoEvents(notebook: LoroNotebook): void {
  const manager = notebook.undoManager as any;
  if (typeof manager.on === 'function') {
    return;
  }
  const listeners = new Set<Listener>();
  const EVENT = 'stack-item-popped';
  manager.on = (event: string, listener: Listener): void => {
    if (event === EVENT) {
      listeners.add(listener);
    }
  };
  manager.off = (event: string, listener: Listener): void => {
    if (event === EVENT) {
      listeners.delete(listener);
    }
  };
  for (const type of ['undo', 'redo'] as const) {
    const pop = manager[type].bind(manager);
    manager[type] = (): boolean => {
      const [stackItem]: Item[] = manager[`${type}Stack`].slice(-1);
      const done = pop();
      if (done && stackItem) {
        [...listeners].forEach(listener => listener({ stackItem, type }));
      }
      return done;
    };
  }
}
