/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { Notification } from '@jupyterlab/apputils';
import { ISignal, Signal } from '@lumino/signaling';
import { Widget } from '@lumino/widgets';
import type { IRefused, NotebookQueue } from './notebookQueue';

/** Milliseconds without the server before the user is told. */
const PATIENCE = 3000;

/** What the server has of a notebook, in one line of the status bar. */
export class QueueStatus extends Widget {
  constructor() {
    super();
    this.addClass('jp-RunQueue-statusItem');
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
  const { unsent, troubled } = queue;
  const requests = queue.queue?.requests ?? [];
  const queued = requests.filter(({ state }) => state === 'queued').length;
  const running = requests.find(({ state }) => state !== 'queued');
  const parts: string[] = [];
  if (unsent) {
    parts.push(`${unsent} ${troubled ? 'not confirmed' : 'being sent'}`);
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
    title: unsent
      ? 'Keep this page open: the server does not have every cell yet.'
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
          `${cells(this._queue.unsent)} not confirmed by the server. ` +
            'They are sent again, once each, until it answers.',
          {
            autoClose: false,
            actions: [
              {
                label: 'Give up',
                caption: 'Do not send them any more',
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
      return `${were} not queued. ${error?.message ?? ''}`.trim();
    case 'behind':
      return `${were} not queued either, being asked for after it.`;
    case 'unconfirmed':
      return `It is not known whether ${
        length === 1 ? '1 cell was' : `${length} cells were`
      } queued. Look at the outputs before running again.`;
    default:
      return '';
  }
}
