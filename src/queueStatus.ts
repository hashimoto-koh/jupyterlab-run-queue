/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { Notification } from '@jupyterlab/apputils';
import { ISignal, Signal } from '@lumino/signaling';
import { Widget } from '@lumino/widgets';
import type { ChangeOutcome, IRefused, NotebookQueue } from './notebookQueue';

/** Milliseconds without the server before the user is told. */
const PATIENCE = 3000;

/** What the server has of a notebook, in one line of the status bar. */
export class QueueStatus extends Widget {
  constructor(open: () => void = () => undefined) {
    super({ node: document.createElement('button') });
    (this.node as HTMLButtonElement).type = 'button';
    this.addClass('jp-RunQueue-statusItem');
    this.node.addEventListener('click', open);
  }

  get activeChanged(): ISignal<this, void> {
    return this._activeChanged;
  }

  get isEmpty(): boolean {
    return this.node.textContent === '';
  }

  set queue(queue: NotebookQueue | null) {
    if (this._queue !== queue) {
      this._queue?.changed.disconnect(this._draw, this);
      this._queue = queue;
      queue?.changed.connect(this._draw, this);
    }
    this._draw();
  }

  private _draw(): void {
    const { text, title } = describeQueue(this._queue);
    if (this.node.textContent !== text) {
      this.node.textContent = text;
      this.node.title = title;
      this._activeChanged.emit();
    }
  }

  private _queue: NotebookQueue | null = null;
  private _activeChanged = new Signal<this, void>(this);
}

/** The line of the status bar for a queue; it is empty when nothing goes on. */
export function describeQueue(queue: NotebookQueue | null): {
  text: string;
  title: string;
} {
  if (!queue || queue.isDisposed) {
    return { text: '', title: '' };
  }
  const { unsent, changing, troubled } = queue;
  const requests = queue.queue?.requests ?? [];
  const queued = requests.filter(({ state }) => state === 'queued').length;
  const running = requests.find(({ state }) => state !== 'queued');
  const parts: string[] = [];
  if (unsent) {
    parts.push(`${unsent} ${troubled ? 'not confirmed' : 'being sent'}`);
  }
  if (changing && troubled) {
    parts.push(
      queue.answering ? 'an input not confirmed' : 'a change not confirmed'
    );
  }
  if (running) {
    parts.push(
      running.state === 'waiting_input' ? 'waiting for input' : '1 running'
    );
  }
  if (queued) {
    parts.push(`${queued} queued`);
  }
  if (queue.queue?.other_execution_active) {
    parts.push('the kernel runs another notebook');
  }
  return {
    text: parts.length > 0 ? `Run Queue: ${parts.join(', ')}` : '',
    title:
      unsent || changing
        ? 'Keep this page open: the server does not have every change yet.'
        : requests.length > 0
          ? 'The server has these cells. They run even if this page is closed.'
          : ''
  };
}

/** Tells the user what became of cells that were not queued. */
export class QueueNotifier {
  constructor(private readonly _queue: NotebookQueue) {
    _queue.refused.connect(this._onRefused, this);
    _queue.changed.connect(this._onChanged, this);
    // `dispose` of the queue drops the signals; not what is on screen.
    _queue.sessionContext.disposed.connect(this._dismiss, this);
  }

  private _onChanged(): void {
    const { troubled } = this._queue;
    if (!troubled) {
      this._dismiss();
    } else if (!this._timer && !this._shown) {
      this._timer = setTimeout(() => {
        this._timer = undefined;
        this._shown = Notification.warning(
          this._queue.answering
            ? 'It is not known whether the kernel got the input. ' +
                'Answer again if the cell still asks for it: what you did after it waits.'
            : this._queue.unsent > 0
              ? `${cells(this._queue.unsent)} not confirmed by the server. ` +
                'They are sent again, once each, until it answers.'
              : 'A change of the queue is not confirmed by the server. ' +
                'It is sent again, and made once, until it answers.',
          {
            autoClose: false,
            actions: [
              {
                label: 'Give up',
                caption: 'Do not send it any more',
                callback: () => this._queue.discardUnsent()
              }
            ]
          }
        );
      }, PATIENCE);
    }
  }

  private _dismiss(): void {
    clearTimeout(this._timer);
    this._timer = undefined;
    if (this._shown) {
      Notification.dismiss(this._shown);
      this._shown = undefined;
    }
  }

  private _onRefused(_sender: NotebookQueue, refused: IRefused): void {
    const message = describeRefusal(refused);
    if (message) {
      Notification.warning(message, { autoClose: false });
    }
  }

  private _timer: ReturnType<typeof setTimeout> | undefined;
  private _shown: string | undefined;
}

function cells(count: number): string {
  return count === 1 ? '1 cell is' : `${count} cells are`;
}

/** What to tell the user; nothing when they know or are told elsewhere. */
export function describeRefusal(
  { reason, error, cells: { length } }: IRefused,
  now: Date = new Date()
): string {
  const were = length === 1 ? '1 cell was' : `${length} cells were`;
  switch (reason) {
    case 'restarted':
      return `${were} not run: the kernel was restarted or changed. Run again what is needed.`;
    case 'limit': {
      const again = error?.retryAfter
        ? ` Try again after ${new Date(
            now.getTime() + error.retryAfter * 1000
          ).toLocaleTimeString()}.`
        : ' Try again when some of the queue has run.';
      return `${were} not queued: ${
        error?.reason === 'queue_full'
          ? 'the queue of this kernel is full.'
          : 'the server has no room for more operations.'
      }${again}`;
    }
    case 'error':
      if (error?.status === 404 && error.reason === 'unexpected') {
        return `${were} not queued. Run Queue API not found (404). Check the server extension and reload after restarting Jupyter Server.`;
      }
      return `${were} not queued. ${error?.message ?? ''}`.trim();
    case 'behind':
      return `${were} not queued either, being asked for after it.`;
    case 'unconfirmed':
      return (
        `It is not known whether ${were} queued. Check outputs before rerunning. ` +
        'Requests can arrive after Stop After Current Cell.'
      );
    default:
      return '';
  }
}

/** A change of what waits, by who asked for it. */
export type Change =
  /** Stop after the current cell. */
  | 'stop'
  /** Taken out by the user. */
  | 'remove'
  /** Taken out because its cell was deleted, split, merged or converted. */
  | 'delete'
  /** Given the code of its cell. */
  | 'edit';

/** What to tell of a change of the queue; nothing when it shows already. */
export function describeChange(
  change: Change,
  outcome: ChangeOutcome,
  now: Date = new Date()
): { text: string; done: boolean } {
  if ('requests' in outcome) {
    const { length } = outcome.requests;
    const waiting =
      length === 1 ? '1 waiting cell was' : `${length} waiting cells were`;
    if (change === 'edit' || (change === 'delete' && length === 0)) {
      return { text: '', done: true };
    }
    if (length === 0 && !outcome.isPartial) {
      return { text: 'No cell was waiting.', done: true };
    }
    if (outcome.isPartial && length === 0) {
      return {
        text: 'It is not known whether this took any cell out of the queue.',
        done: true
      };
    }
    if (outcome.isPartial) {
      // Those are the ones the server still tells of.
      return {
        text: {
          stop: 'The waiting cells were taken out of the queue. A cell that runs goes on.',
          remove: 'The cells were taken out of the queue.',
          delete:
            'The cells were taken out of the queue: they were deleted, split, merged or converted.'
        }[change],
        done: true
      };
    }
    const text = {
      stop: `${waiting} taken out of the queue. A cell that runs goes on.`,
      remove: `${waiting} taken out of the queue.`,
      delete: `${waiting} taken out of the queue: the cell was deleted, split, merged or converted.`
    }[change];
    return { text, done: true };
  }
  const { reason, error } = outcome;
  const failed =
    change === 'edit'
      ? 'Waiting cells were not given their new code'
      : 'The cells were not taken out of the queue';
  const why = ((): string => {
    switch (reason) {
      case 'started':
        return 'The cell does not wait any more: it runs, or ran. To stop it, interrupt the kernel.';
      case 'changed':
        return `${failed}: another page changes the queue too. Try again.`;
      case 'late':
        return `${failed}: the server did not answer for too long. Try again.`;
      case 'unconfirmed':
        return 'It is not known whether the queue was changed. Look at the list of the Run Queue.';
      case 'limit':
        return `${failed}: the server has no room for it. Try again after ${new Date(
          now.getTime() + (error?.retryAfter ?? 5) * 1000
        ).toLocaleTimeString()}.`;
      case 'error':
        return `${failed}. ${error?.message ?? ''}`.trim();
      default:
        // The kernel and what waited for it are gone, or the user gave up.
        return '';
    }
  })();
  return { text: why, done: false };
}

/** Tell the user what became of a change of the queue. */
export function tellChange(change: Change, outcome: ChangeOutcome): void {
  const { text, done } = describeChange(change, outcome);
  if (text) {
    Notification.emit(text, done ? 'info' : 'warning', {
      autoClose: done ? 4000 : false
    });
  }
}
