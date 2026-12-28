/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { CodeCell } from '@jupyterlab/cells';
import { OutputPrompt, Stdin } from '@jupyterlab/outputarea';
import type { Kernel } from '@jupyterlab/services';
import { Panel } from '@lumino/widgets';

/** Milliseconds the input box stays after the answer; see below. */
const KEPT = 500;

/**
 * Show in a cell the input its execution waits for, as JupyterLab does.
 *
 * The answer is not written into the cell here: the server does it, so that
 * the outputs have one writer.
 *
 * @param send Gives the value to the server; nothing else is done with it
 */
export function showInput(
  cell: CodeCell,
  asked: { prompt: string; password: boolean },
  send: (value: string) => Promise<void>
): Panel {
  const panel = new Panel();
  panel.addClass('jp-OutputArea-child');
  panel.addClass('jp-OutputArea-stdin-item');
  const prompt = new OutputPrompt();
  prompt.addClass('jp-OutputArea-prompt');
  panel.addWidget(prompt);
  const input = new Stdin({
    future: Object.freeze({
      sendInputReply: (reply: { value: string }) => {
        void send(reply.value);
      }
    }) as unknown as Kernel.IShellFuture,
    parent_header: {} as any,
    password: asked.password,
    prompt: asked.prompt
  });
  input.addClass('jp-OutputArea-output');
  panel.addWidget(input);
  void input.value.then(() => {
    panel.addClass('jp-OutputArea-stdin-hiding');
    // Kept for a little while, with the focus: otherwise the editor of the
    // cell takes it, and what is typed next goes into the code.
    setTimeout(() => {
      const focused = document.activeElement;
      panel.dispose();
      if (focused instanceof HTMLElement) {
        focused.focus();
      }
    }, KEPT);
  });
  cell.outputArea.layout.addWidget(panel);
  return panel;
}
