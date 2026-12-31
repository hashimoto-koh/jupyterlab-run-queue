/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 * Distributed under the terms of the Modified BSD License.
 */

import type { LoroNotebookProvider } from '@datalayer/loro-sync/jupyter';
import { Dialog, showDialog, showErrorMessage } from '@jupyterlab/apputils';
import type { NotebookPanel } from '@jupyterlab/notebook';
import { MessageLoop, type MessageHook } from '@lumino/messaging';
import { Widget } from '@lumino/widgets';
import type { ISaveStatus, LoroContentProvider } from './contentProvider';

export function saveLabel(status: ISaveStatus): string {
  if (status.failed) {
    return status.mode === 'manual' ? 'Draft save failed' : 'Autosave failed';
  }
  if (status.mode === 'auto') {
    return 'Server autosave';
  }
  if (status.conflict) {
    return 'File changed · Draft kept';
  }
  if (status.pending) {
    return 'Saving draft…';
  }
  return status.changed ? 'Draft · Manual save' : 'Manual save';
}

/** A shared draft outlives a tab. Closing a tab never discards it. */
export function followSaving(
  panel: NotebookPanel,
  provider: LoroNotebookProvider,
  contents: LoroContentProvider
): void {
  if (panel.isDisposed) {
    return;
  }
  const { context } = panel;
  const widget = new Widget();
  widget.addClass('jp-RunQueue-save');
  const label = document.createElement('span');
  label.setAttribute('role', 'status');
  label.textContent = 'Checking save mode…';
  const discard = document.createElement('button');
  discard.textContent = 'Discard draft…';
  discard.hidden = true;
  const hint = document.createElement('span');
  hint.className = 'jp-RunQueue-saveHint';
  discard.className = 'jp-RunQueue-button';
  widget.node.append(label, hint, discard);
  panel.contentHeader.addWidget(widget);

  let manual = false;
  let changed = false;
  let edits = 0;
  // A dirty JupyterLab model also gets saved on print and export. Track
  // draft changes on the tab so only an explicit Save publishes them.
  const mark = (dirty: boolean): void => {
    if (!dirty && !changed) {
      return;
    }
    changed = dirty;
    const title = panel.title;
    // Other tab extensions can move the dirty class to the first position.
    const classes = title.className.split(/\s+/).filter(Boolean);
    if (dirty !== classes.includes('jp-mod-dirty')) {
      title.className = dirty
        ? [...classes, 'jp-mod-dirty'].join(' ')
        : classes.filter(name => name !== 'jp-mod-dirty').join(' ');
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const refresh = async (): Promise<void> => {
    const request = ++generation;
    const before = edits;
    clearTimeout(timer);
    const room = provider.room;
    if (!room || !provider.synced) {
      label.textContent = 'Disconnected';
      hint.textContent = 'Keep this page open until it reconnects.';
      discard.disabled = true;
      return;
    }
    const path = context.localPath;
    try {
      const status = await contents.saveStatus(path, room.id);
      if (request !== generation || panel.isDisposed) {
        return;
      }
      manual = status.mode === 'manual';
      mark(
        manual &&
          !provider.readOnly &&
          (before !== edits ||
            status.pending ||
            status.changed ||
            status.failed ||
            status.conflict)
      );
      label.textContent = saveLabel(status);
      hint.textContent = status.conflict
        ? 'Save As to keep a copy, or discard to reload the file.'
        : manual
          ? 'Save writes all editors’ changes to .ipynb.'
          : '.ipynb is saved even when JupyterLab autosave is off.';
      widget.node.title = manual
        ? 'The server keeps a shared recovery draft, even after closing. Save writes changes from all editors to .ipynb. Save As makes a separate copy.'
        : 'The server automatically saves all edits and outputs to .ipynb, even when JupyterLab Autosave Documents is off.';
      widget.node.classList.toggle(
        'jp-mod-warning',
        status.failed || status.conflict
      );
      discard.hidden =
        !manual || provider.readOnly || !(status.changed || status.conflict);
      discard.disabled = status.pending;
      // Poll only while a draft can be changed or saved by another page.
      if (!manual && !status.failed) {
        return;
      }
    } catch {
      if (request !== generation || panel.isDisposed) {
        return;
      }
      label.textContent = 'Save status unknown';
      hint.textContent = '';
      discard.disabled = true;
    }
    timer = setTimeout(refresh, 2000);
  };

  const edited = (): void => {
    edits++;
    if (manual && !provider.readOnly) {
      mark(true);
    }
  };
  const beforeClose = (event: BeforeUnloadEvent): void => {
    if (manual && changed && !provider.readOnly) {
      event.preventDefault();
      event.returnValue = true;
    }
  };
  discard.onclick = async () => {
    const room = provider.room;
    if (!room || !provider.synced || provider.readOnly) {
      return;
    }
    const path = context.localPath;
    const frontiers = room.doc.frontiers();
    const answer = await showDialog({
      title: 'Discard shared draft?',
      body: 'Replace the shared draft with the current .ipynb file. Unsaved edits and outputs will be removed for everyone. Use Save As first to keep a copy.',
      buttons: [
        Dialog.cancelButton(),
        Dialog.warnButton({ label: 'Discard draft' })
      ]
    });
    if (
      !answer.button.accept ||
      panel.isDisposed ||
      path !== context.localPath
    ) {
      return;
    }
    try {
      await contents.draftAction('discard', path, room.id, frontiers);
    } catch (error) {
      await showErrorMessage('Discard draft', error as Error);
    }
    void refresh();
  };

  // JupyterLab's ordinary Discard on close only closes the tab. Give the
  // shared draft an unambiguous close action and wait for server receipt.
  let closing = false;
  let confirmed = false;
  const confirmClose = async (): Promise<void> => {
    closing = true;
    try {
      const answer = await showDialog({
        title: 'Close with a shared draft?',
        body: 'Keep the draft on the server without changing the .ipynb file. To remove it instead, cancel and choose Discard draft.',
        buttons: [
          Dialog.cancelButton(),
          Dialog.okButton({ label: 'Keep draft and close' })
        ]
      });
      if (!answer.button.accept || panel.isDisposed) {
        return;
      }
      const room = provider.room;
      if (!room || !provider.synced || provider.readOnly) {
        throw new Error('Reconnect first, or copy your edits before closing.');
      }
      const frontiers = room.doc.frontiers();
      const local = room.doc.version().get(room.doc.peerIdStr);
      await contents.draftAction('keep', context.localPath, room.id, frontiers);
      if (!panel.isDisposed) {
        if (
          provider.room !== room ||
          room.doc.version().get(room.doc.peerIdStr) !== local
        ) {
          throw new Error(
            'The notebook changed while closing. Check your latest edits and close again.'
          );
        }
        confirmed = true;
        panel.close();
        confirmed = false;
      }
    } catch (error) {
      await showErrorMessage('Keep draft', error as Error);
    } finally {
      closing = false;
    }
  };
  const onMessage: MessageHook = (_, message) => {
    if (message.type !== 'close-request' || !changed || confirmed) {
      return true;
    }
    if (!closing) {
      void confirmClose();
    }
    return false;
  };
  MessageLoop.installMessageHook(panel, onMessage);
  const update = (): void => {
    void refresh();
  };
  const off = provider.on('synced', update);
  const onError = provider.on('error', update);
  context.saveState.connect(update);
  context.model.contentChanged.connect(edited);
  window.addEventListener('beforeunload', beforeClose);
  panel.disposed.connect(() => {
    generation++;
    clearTimeout(timer);
    MessageLoop.removeMessageHook(panel, onMessage);
    off();
    onError();
    context.saveState.disconnect(update);
    context.model.contentChanged.disconnect(edited);
    window.removeEventListener('beforeunload', beforeClose);
    widget.dispose();
  });
  void context.ready.then(() => {
    if (!panel.isDisposed) {
      update();
    }
  });
}
