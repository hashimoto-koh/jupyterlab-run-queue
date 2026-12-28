/*
 * Copyright (c) 2026, jupyterlab-cell-queue contributors.
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the BSD 3-Clause License: see
 * LICENSE-jupyterlab-cell-queue and LICENSE. UPSTREAM.md says what changed.
 */

import { CodeCell } from '@jupyterlab/cells';
import type { INotebookTracker, NotebookPanel } from '@jupyterlab/notebook';
import { Widget } from '@lumino/widgets';
import type { NotebookQueue } from './notebookQueue';
import {
  expiredOf,
  ICells,
  IKept,
  IRow,
  keptOf,
  notesOf,
  rowsOf,
  summaryOf
} from './panelRows';
import type { QueueEdits } from './queueEdits';
import { showResult } from './resultDialog';

/** A notebook and what follows its queue. */
export interface IFollowed {
  queue: NotebookQueue;
  edits: QueueEdits;
}

export interface IPanelActions {
  stop: () => void;
  removeSelected: () => void;
  remove: (requestId: string) => void;
}

/**
 * Side panel with the run queue of the current notebook.
 *
 * Plain DOM. What comes from the notebook is shown as text, never as markup.
 */
export class RunQueuePanel extends Widget {
  constructor(
    private readonly _tracker: INotebookTracker,
    private readonly _followed: (panel: NotebookPanel) => IFollowed | null,
    private readonly _actions: IPanelActions,
    private readonly _activate: (panel: NotebookPanel) => void
  ) {
    super();
    this.id = 'jp-run-queue-panel';
    this.addClass('jp-RunQueue');
    this.title.caption = 'Run Queue';
    this.node.setAttribute('role', 'region');
    this.node.setAttribute('aria-label', 'Run Queue');

    const heading = element('h2', 'title', 'Run Queue');
    this._summary = element('p', 'summary');
    this._summary.setAttribute('role', 'status');
    this._stop = button('Stop after current cell', () => _actions.stop());
    this._stop.title = 'Let the running cell finish, and take out the others';
    this._removeSelected = button('Remove selected cells', () =>
      _actions.removeSelected()
    );
    this._removeSelected.title =
      'Take the cells selected in the notebook out of the queue';
    const actions = element('div', 'actions');
    actions.append(this._stop, this._removeSelected);
    this._list = element('ol', 'list');
    this._list.setAttribute('aria-label', 'Cells that run or wait');
    // Where the focus goes when the line that had it is gone.
    this._list.tabIndex = -1;
    this._notes = element('div', 'notes');
    this._results = element('section', 'results');
    this._results.append(
      element('h3', 'subtitle', 'Results'),
      (this._kept = element('ul', 'list')),
      (this._expired = element('div', 'notes'))
    );
    this.node.append(
      heading,
      this._summary,
      actions,
      this._list,
      this._notes,
      this._results
    );
    _tracker.currentChanged.connect(this._onCurrent, this);
    _tracker.selectionChanged.connect(this.refresh, this);
    this._onCurrent();
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this._tracker.currentChanged.disconnect(this._onCurrent, this);
    this._tracker.selectionChanged.disconnect(this.refresh, this);
    this._follow(null);
    super.dispose();
  }

  /** Follow the current notebook, whose queue may just have come to be. */
  update(): void {
    super.update();
    this._onCurrent();
  }

  /** Draw at the next frame; many changes come together. */
  refresh(): void {
    if (!this._drawing && this.isVisible) {
      this._drawing = true;
      requestAnimationFrame(() => {
        this._drawing = false;
        if (!this.isDisposed) {
          this._draw();
        }
      });
    }
  }

  protected onAfterShow(): void {
    void this._current?.queue.review().catch(() => undefined);
    this.refresh();
  }

  private _onCurrent(): void {
    const panel = this._tracker.currentWidget;
    this._follow(panel && this._followed(panel));
    if (this._watched !== panel) {
      this._watched?.content.modelContentChanged.disconnect(this.refresh, this);
      this._watched = panel;
      panel?.content.modelContentChanged.connect(this.refresh, this);
    }
    this.refresh();
  }

  private _follow(followed: IFollowed | null): void {
    if (this._current?.queue === followed?.queue) {
      return;
    }
    this._current?.queue.changed.disconnect(this.refresh, this);
    this._current?.edits.changed.disconnect(this.refresh, this);
    this._current = followed;
    followed?.queue.changed.connect(this.refresh, this);
    followed?.edits.changed.connect(this.refresh, this);
  }

  private _draw(): void {
    const panel = this._tracker.currentWidget;
    const current = this._current;
    const cells = new Map<string, { cell: CodeCell; index: number }>();
    panel?.content.widgets.forEach((cell, index) => {
      if (cell instanceof CodeCell) {
        cells.set(cell.model.sharedModel.getId(), { cell, index });
      }
    });
    const known: ICells = {
      indexOf: id => cells.get(id)?.index ?? -1,
      editState: id => {
        const found = cells.get(id);
        return found
          ? current!.edits.stateOf(found.cell.model.sharedModel)
          : null;
      },
      executionCount: id => cells.get(id)?.cell.model.executionCount ?? null
    };
    const rows = current ? rowsOf(current.queue, known) : [];
    setText(
      this._summary,
      panel ? summaryOf(rows) : 'Open a notebook to see its queue.'
    );
    setEnabled(this._stop, !!current && canStop(current.queue));
    setEnabled(
      this._removeSelected,
      !!panel && !!current && selectedWaiting(panel, current.queue).length > 0
    );
    sync(this._list, rows, this._items, row => new Row(row, this));
    texts(
      this._notes,
      current ? notesOf(current.queue, current.edits.pending) : []
    );
    const kept = current ? keptOf(current.queue, known) : [];
    const expired = current ? expiredOf(current.queue) : [];
    this._results.hidden = kept.length + expired.length === 0;
    sync(this._kept, kept, this._keptItems, item => new KeptRow(item, this));
    texts(this._expired, expired);
  }

  /** Show a cell in its notebook, wherever it is now. */
  jump(cellId: string): void {
    const panel = this._tracker.currentWidget;
    const cell = panel && findCell(panel, cellId);
    if (!cell) {
      return;
    }
    const notebook = panel.content;
    notebook.deselectAll();
    notebook.activeCellIndex = notebook.widgets.indexOf(cell);
    notebook.mode = 'command';
    this._activate(panel);
    void notebook.scrollToCell(cell, 'center');
  }

  remove(requestId: string): void {
    this._actions.remove(requestId);
  }

  useCode(cellId: string): void {
    this._current?.edits.apply([cellId]);
  }

  showKept({ cellId, result }: IKept): void {
    const panel = this._tracker.currentWidget;
    if (panel && this._current && result) {
      const cell = findCell(panel, cellId);
      const { rendermime } = panel.content;
      void showResult(this._current.queue, result, rendermime, cell);
    }
  }

  private _current: IFollowed | null = null;
  private _watched: NotebookPanel | null = null;
  private _drawing = false;
  private _items = new Map<string, Row>();
  private _keptItems = new Map<string, KeptRow>();
  private _summary: HTMLElement;
  private _stop: HTMLButtonElement;
  private _removeSelected: HTMLButtonElement;
  private _list: HTMLElement;
  private _notes: HTMLElement;
  private _results: HTMLElement;
  private _kept: HTMLElement;
  private _expired: HTMLElement;
}

/** Whether there is something a stop would take out. */
export function canStop(queue: NotebookQueue): boolean {
  return (
    queue.unsent > 0 ||
    !!queue.queue?.requests.some(({ state }) => state === 'queued')
  );
}

/** The selected cells that wait, by their ids. */
export function selectedWaiting(
  panel: NotebookPanel,
  queue: NotebookQueue
): string[] {
  const cells = queue.cells();
  return panel.content.widgets
    .filter(cell => panel.content.isSelectedOrActive(cell))
    .map(cell => cell.model.sharedModel.getId())
    .filter(id => {
      const state = cells.get(id);
      return !!state && (state.queued > 0 || state.sending !== null);
    });
}

function findCell(panel: NotebookPanel, cellId: string): CodeCell | null {
  return (
    panel.content.widgets.find(
      (cell): cell is CodeCell =>
        cell instanceof CodeCell && cell.model.sharedModel.getId() === cellId
    ) ?? null
  );
}

/** A line of the list. It stays the same element: it may have the focus. */
class Row {
  readonly node = element('li', 'item');

  constructor(
    private _row: IRow,
    panel: RunQueuePanel
  ) {
    this._jump = button('', () => panel.jump(this._row.cellId));
    this._jump.className = 'jp-RunQueue-jump';
    this._jump.append(this._where, this._code);
    this._useCode = button('Use the edited code', () =>
      panel.useCode(this._row.cellId)
    );
    this._remove = button('Remove', () => {
      if (this._row.removable) {
        panel.remove(this._row.removable);
      }
    });
    this.node.append(this._jump, this._useCode, this._remove);
    this.set(_row);
  }

  set(row: IRow): void {
    this._row = row;
    this.node.dataset.state = row.outdated ? 'outdated' : row.state;
    setText(this._where, `${row.where} · ${row.what}`);
    setText(this._code, row.code);
    setLabel(this._jump, `Go to ${row.where}, ${row.what}: ${row.code}`);
    setLabel(this._remove, `Remove ${row.where} from the queue`);
    setLabel(this._useCode, `Use the edited code of ${row.where}`);
    this._remove.hidden = row.removable === null;
    this._useCode.hidden = !row.outdated;
  }

  private _jump: HTMLButtonElement;
  private _where = element('span', 'where');
  private _code = element('code', 'code');
  private _useCode: HTMLButtonElement;
  private _remove: HTMLButtonElement;
}

/** A result that is not in the notebook. */
class KeptRow {
  readonly node = element('li', 'item');

  constructor(
    private _item: IKept,
    panel: RunQueuePanel
  ) {
    this._show = button('Show', () => panel.showKept(this._item));
    this.node.append(this._text, this._show);
    this.set(_item);
  }

  set(item: IKept): void {
    this._item = item;
    setText(this._text, item.text);
    setLabel(this._show, `Show the result: ${item.text}`);
    this._show.hidden = item.result === null;
  }

  private _text = element('span', 'where');
  private _show: HTMLButtonElement;
}

/** Make a list show the items, each in the element it had. */
function sync<T extends { key: string }>(
  list: HTMLElement,
  items: T[],
  shown: Map<string, { node: HTMLElement; set(item: T): void }>,
  create: (item: T) => { node: HTMLElement; set(item: T): void }
): void {
  const focused = Array.from(list.children).findIndex(child =>
    child.contains(document.activeElement)
  );
  const keys = new Set(items.map(({ key }) => key));
  for (const [key, { node }] of [...shown]) {
    if (!keys.has(key)) {
      node.remove();
      shown.delete(key);
    }
  }
  items.forEach((item, index) => {
    let row = shown.get(item.key);
    if (row) {
      row.set(item);
    } else {
      row = create(item);
      shown.set(item.key, row);
    }
    if (list.children[index] !== row.node) {
      list.insertBefore(row.node, list.children[index] ?? null);
    }
  });
  if (focused >= 0 && !list.contains(document.activeElement)) {
    // The line that had it is gone: the keyboard goes on from the next one.
    const next = list.children[Math.min(focused, list.children.length - 1)];
    const target = next?.querySelector<HTMLElement>('button:not([hidden])');
    (target ?? list).focus();
  }
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  name: string,
  text = ''
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = `jp-RunQueue-${name}`;
  node.textContent = text;
  return node;
}

function button(text: string, onClick: () => void): HTMLButtonElement {
  const node = element('button', 'button', text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

/** Said to a screen reader only when it changes. */
function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) {
    node.textContent = text;
  }
}

function setLabel(node: HTMLElement, label: string): void {
  if (node.getAttribute('aria-label') !== label) {
    node.setAttribute('aria-label', label);
  }
}

function setEnabled(node: HTMLButtonElement, enabled: boolean): void {
  if (node.disabled === enabled) {
    node.disabled = !enabled;
  }
}

function texts(node: HTMLElement, lines: string[]): void {
  if (
    Array.from(node.children, c => c.textContent).join('\n') !==
    lines.join('\n')
  ) {
    node.replaceChildren(...lines.map(line => element('p', 'line', line)));
  }
}
