/*
 * Copyright (c) 2026, jupyterlab-cell-queue contributors.
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the BSD 3-Clause License: see
 * LICENSE-jupyterlab-cell-queue and LICENSE. UPSTREAM.md says what changed.
 */

import type { NotebookQueue } from './notebookQueue';
import { EDIT_STATES, EditState } from './queueEdits';
import type { IIdleShutdown, IResult, RequestState } from './requestServer';
import { REMOVED } from './resultDialog';

/** Longest preview shown for one cell. */
const PREVIEW_LENGTH = 60;

/** One line of the list. */
export interface IRow {
  /** The same as long as it is about the same request. */
  key: string;
  cellId: string;
  state: 'running' | 'input' | 'queued' | 'sending';
  where: string;
  /** In words, after `where`. */
  what: string;
  code: string;
  /** The request, for one that can be taken out. */
  removable: string | null;
  /** Whether what waits can be given the code of the cell. */
  outdated: boolean;
}

/** A result that is not in the notebook, or may be lost. */
export interface IKept {
  key: string;
  cellId: string;
  text: string;
  /** What to show, if the server has it. */
  result: IResult | null;
}

/** What is asked of a notebook to describe its queue. */
export interface ICells {
  /** The place of a code cell, from 0; -1 when it has none. */
  indexOf(cellId: string): number;
  editState(cellId: string): EditState | null;
  executionCount(cellId: string): number | null;
}

/** The first line of a code that is not empty, cut to fit in a line. */
export function preview(source: string, max = PREVIEW_LENGTH): string {
  const line = source
    .split(/\r?\n/)
    .map(text => text.trim())
    .find(text => text.length > 0);
  if (!line) {
    return '(empty cell)';
  }
  // Characters, not halves of them.
  const chars = Array.from(line);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : line;
}

export function whereIs(index: number): string {
  return index >= 0 ? `Cell ${index + 1}` : 'A cell that was deleted';
}

const STATES: { [state in RequestState]?: [IRow['state'], string] } = {
  running: ['running', 'running'],
  waiting_input: ['input', 'waits for your input']
};

/** The lines of the list: what the server has, then what it may not have. */
export function rowsOf(queue: NotebookQueue, cells: ICells): IRow[] {
  const rows = (queue.queue?.requests ?? []).map((request): IRow => {
    const { request_id, cell_id, excerpt } = request;
    const [state, what] = STATES[request.state] ?? ['queued', 'queued'];
    const edit = state === 'queued' ? cells.editState(cell_id) : null;
    return {
      key: request_id,
      cellId: cell_id,
      state,
      where: whereIs(cells.indexOf(cell_id)),
      what: edit ? `${what}, ${EDIT_STATES[edit]}` : what,
      code: preview(excerpt),
      removable: state === 'queued' ? request_id : null,
      outdated: edit === 'refused' || edit === 'differs'
    };
  });
  queue.sending.forEach(({ cell_id, code }, index) => {
    rows.push({
      key: `sending-${index}-${cell_id}`,
      cellId: cell_id,
      state: 'sending',
      where: whereIs(cells.indexOf(cell_id)),
      what: queue.troubled ? 'not confirmed by the server' : 'being sent',
      code: preview(code),
      removable: null,
      outdated: false
    });
  });
  return rows;
}

/** The line above the list. */
export function summaryOf(rows: IRow[]): string {
  const count = (state: IRow['state']): number =>
    rows.filter(row => row.state === state).length;
  const parts = [
    count('running') ? `${count('running')} running` : '',
    count('input') ? '1 waiting for input' : '',
    count('queued') ? `${count('queued')} queued` : '',
    count('sending') ? `${count('sending')} not accepted yet` : ''
  ].filter(part => part);
  return parts.length > 0 ? `${parts.join(', ')}.` : 'No cell is queued.';
}

/** What to know before the page is closed or the kernel is stopped. */
export function notesOf(queue: NotebookQueue, pendingEdits: boolean): string[] {
  const notes: string[] = [];
  const known = queue.queue;
  const waiting = known?.requests.length ?? 0;
  if (queue.unsent > 0 || queue.changing > 0 || pendingEdits) {
    notes.push(
      'Keep this page open: the server does not have every change yet.'
    );
  } else if (waiting > 0) {
    notes.push('The server has these cells: this page can be closed.');
  }
  if (known?.other_execution_active) {
    notes.push('The same kernel runs something else now.');
  }
  if (waiting > 0) {
    notes.push(
      'Restarting, changing or shutting down the kernel ends these cells, and those of the other notebooks that use it.'
    );
  }
  if (known?.idle_shutdown) {
    notes.push(describeShutdown(known.idle_shutdown));
  }
  return notes;
}

function describeShutdown({ seconds, busy, connected }: IIdleShutdown): string {
  const time =
    seconds >= 120 ? `${Math.round(seconds / 60)} minutes` : `${seconds} s`;
  return (
    `This server shuts a kernel down after ${time} without activity` +
    `${connected ? '' : ' and without a page open'}` +
    `${busy ? ', even while a cell runs' : ''}. Its variables are lost then.`
  );
}

/** The results a user would not find in the notebook. */
export function keptOf(queue: NotebookQueue, cells: ICells): IKept[] {
  const kept: IKept[] = [];
  for (const result of queue.lastRuns) {
    const { request_id, cell_id, execution_count } = result;
    const index = cells.indexOf(cell_id);
    const shown =
      index >= 0 &&
      execution_count !== null &&
      cells.executionCount(cell_id) === execution_count &&
      // That may be the number of an execution before the kernel was restarted.
      !queue.isMissed(result);
    const texts: string[] = [];
    if (!shown && result.document_updated === false) {
      texts.push('has outputs that are not in the notebook');
    }
    if (result.save_problem) {
      const why =
        result.save_problem === 'low_space'
          ? 'the disk of the server is almost full'
          : 'it could not be written';
      texts.push(`has a result that is lost when the server stops: ${why}`);
    }
    if (texts.length > 0) {
      kept.push({
        key: request_id,
        cellId: cell_id,
        text: `${whereIs(index)} ${texts.join(', and ')}.`,
        result
      });
    }
  }
  for (const {
    request_id,
    cell_id,
    reason,
    document_updated
  } of queue.expired) {
    if (document_updated === false) {
      kept.push({
        key: request_id,
        cellId: cell_id,
        text:
          `${whereIs(cells.indexOf(cell_id))} had outputs that are gone: ` +
          `they were not in the notebook, and ${REMOVED[reason] ?? reason}.`,
        result: null
      });
    }
  }
  return kept;
}

/** How many results are gone that the notebook may still show, and why. */
export function expiredOf(queue: NotebookQueue): string[] {
  const counts = new Map<string, number>();
  for (const { reason, document_updated } of queue.expired) {
    if (document_updated !== false) {
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
  }
  return [...counts].map(
    ([reason, count]) =>
      `${count === 1 ? '1 older result is' : `${count} older results are`} ` +
      `not kept on the server any more: ${REMOVED[reason] ?? reason}.`
  );
}
