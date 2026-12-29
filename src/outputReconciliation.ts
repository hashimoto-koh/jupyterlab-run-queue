/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { CodeCell, ICodeCellModel } from '@jupyterlab/cells';
import { JSONExt } from '@lumino/coreutils';

/** The text a stream shows once `\r` and `\b` are applied, as JupyterLab does. */
function displayedText(text: string): string {
  if (!/[\r\b]/.test(text)) {
    return text;
  }
  const shown: string[] = [];
  let cursor = 0;
  for (const char of text) {
    if (char === '\b') {
      if (cursor > 0 && shown[cursor - 1] !== '\n') {
        shown.splice(--cursor, 1);
      }
    } else if (char === '\r') {
      while (cursor > 0 && shown[cursor - 1] !== '\n') {
        cursor -= 1;
      }
    } else if (char === '\n') {
      cursor = shown.push(char);
    } else {
      shown[cursor++] = char;
    }
  }
  return shown.join('');
}

/** Parse server outputs and make one of the streams that follow each other. */
function mergeStreams(outputs: string | unknown[]): any[] {
  const rawOutputs = (
    typeof outputs === 'string' ? JSON.parse(outputs) : outputs
  ) as any[];
  return rawOutputs.reduce<any[]>((merged, output) => {
    const previous = merged[merged.length - 1];
    if (
      output.output_type === 'stream' &&
      previous?.output_type === 'stream' &&
      previous.name === output.name
    ) {
      const previousText = Array.isArray(previous.text)
        ? previous.text.join('')
        : (previous.text ?? '');
      const text = Array.isArray(output.text)
        ? output.text.join('')
        : (output.text ?? '');
      previous.text = previousText + text;
    } else {
      // What was given is not changed.
      merged.push({ ...output });
    }
    return merged;
  }, []);
}

/**
 * Parse server outputs and apply JupyterLab's rules for the streams: those that
 * follow each other are one, and it shows what a terminal would.
 */
export function normalizeServerOutputs(outputs: string | unknown[]): any[] {
  const outputsOnce = mergeStreams(outputs);
  for (const output of outputsOnce) {
    if (output.output_type === 'stream') {
      output.text = displayedText(streamText(output));
    }
  }
  return outputsOnce;
}

function streamText(output: any): string {
  return Array.isArray(output.text)
    ? output.text.join('')
    : (output.text ?? '');
}

function isStreamPrefix(prefix: any, output: any): boolean {
  return (
    prefix?.output_type === 'stream' &&
    output?.output_type === 'stream' &&
    prefix.name === output.name &&
    streamText(output).startsWith(streamText(prefix))
  );
}

/**
 * Whether every output in `prefix` is present at the beginning of `outputs`.
 * The final stream may contain a text prefix rather than the complete text.
 */
export function isOutputPrefix(prefix: any[], outputs: any[]): boolean {
  if (prefix.length > outputs.length) {
    return false;
  }
  return prefix.every((output, index) => {
    return (
      JSONExt.deepEqual(output, outputs[index]) ||
      (index === prefix.length - 1 && isStreamPrefix(output, outputs[index]))
    );
  });
}

/**
 * Whether a cell shows all the outputs of a run, and others beside them: that
 * is what is left when several pages wrote in it, and it all comes together.
 */
export function isMixed(shown: any[], outputs: any[]): boolean {
  return (
    !JSONExt.deepEqual(shown, outputs) &&
    shown.length > 0 &&
    outputs.every(output =>
      shown.some(
        other =>
          JSONExt.deepEqual(other, output) ||
          (other.output_type === 'stream' &&
            output.output_type === 'stream' &&
            other.name === output.name &&
            streamText(other).includes(streamText(output)))
      )
    )
  );
}

/**
 * How many outputs of a snapshot the cell already holds.
 *
 * The two views of one execution may differ on the last stream they share:
 * whichever of them read the kernel further has the longer text, and both are
 * the same output. Anything else — a different kind, a different name, a text
 * neither of which starts the other — ends the agreement.
 *
 * @returns The number of leading outputs the two agree on, or `-1` when they
 *   disagree on one of them
 */
function agreedOutputs(currentOutputs: any[], serverOutputs: any[]): number {
  const shared = Math.min(currentOutputs.length, serverOutputs.length);
  for (let index = 0; index < shared; index += 1) {
    const current = currentOutputs[index];
    const server = serverOutputs[index];
    if (JSONExt.deepEqual(current, server)) {
      continue;
    }
    const sameStream =
      current?.output_type === 'stream' &&
      server?.output_type === 'stream' &&
      current.name === server.name;
    if (!sameStream) {
      return -1;
    }
    const currentText = streamText(current);
    const serverText = streamText(server);
    if (
      !serverText.startsWith(currentText) &&
      !currentText.startsWith(serverText)
    ) {
      return -1;
    }
    // The last output they share may still be growing on either side; the
    // ones before it must be settled.
    if (index < shared - 1) {
      return -1;
    }
  }
  return shared;
}

/**
 * Append the part of a server snapshot missing from the output-area model.
 * Using the output-area API preserves the existing stream widget and lets the
 * cell model translate the append into a Y.Text insertion.
 */
function appendOutputSuffix(
  cell: CodeCell,
  /** The leading outputs the cell and the snapshot agree on. */
  appliedOutputs: any[],
  serverOutputs: any[]
): void {
  let nextOutput = appliedOutputs.length;
  if (
    appliedOutputs.length > 0 &&
    serverOutputs.length >= appliedOutputs.length
  ) {
    const lastIndex = appliedOutputs.length - 1;
    const current = appliedOutputs[lastIndex];
    const server = serverOutputs[lastIndex];
    if (!JSONExt.deepEqual(current, server)) {
      // Only the text the cell is missing: what it already shows is never
      // written twice, and what it holds beyond the snapshot is never cut.
      const text = streamText(server).slice(streamText(current).length);
      if (text) {
        cell.outputArea.model.add({ ...server, text });
      }
    }
  }

  while (nextOutput < serverOutputs.length) {
    cell.outputArea.model.add(serverOutputs[nextOutput]);
    nextOutput += 1;
  }
}

/**
 * Reconcile one pending output snapshot without allowing an older snapshot to
 * replace newer collaborative output.
 */
export function reconcileOutputSnapshot(
  cell: CodeCell,
  serverOutputs: any[],
  previousServerOutputs?: any[]
): void {
  const sharedCodeCell = (cell.model as ICodeCellModel).sharedModel;
  const currentOutputs = sharedCodeCell.getOutputs();
  if (JSONExt.deepEqual(currentOutputs, serverOutputs)) {
    return;
  }

  // An initial empty snapshot can arrive after a collaborative output update.
  // Never let that older snapshot erase output already visible in the cell.
  // A transition from non-empty to empty, however, represents clear_output.
  if (serverOutputs.length === 0) {
    if (previousServerOutputs?.length && currentOutputs.length) {
      cell.outputArea.model.clear();
    }
    return;
  }

  // The collaborative path may be ahead of this HTTP response. Applying the
  // older snapshot would make output disappear and then reappear on the next
  // poll, so leave the newer model untouched.
  if (isOutputPrefix(serverOutputs, currentOutputs)) {
    return;
  }

  console.debug('[jupyterlab-run-queue] Applying pending output snapshot', {
    cellId: sharedCodeCell.getId(),
    outputCount: serverOutputs.length
  });
  /*
   * What the two agree on stays, and the rest is appended.
   *
   * The cell may hold more of a stream than the snapshot does — it read the
   * kernel further, or the snapshot was taken before the last chunk — and the
   * snapshot may hold outputs the cell has not seen, which is the case an
   * interrupt makes: the cell shows the stream, the snapshot ends with the
   * error that stopped it. Replacing everything with the snapshot would throw
   * the stream away, so only what follows the agreement is added.
   */
  const agreed = agreedOutputs(currentOutputs, serverOutputs);
  if (agreed >= 0) {
    appendOutputSuffix(cell, currentOutputs.slice(0, agreed), serverOutputs);
  } else {
    // Non-monotonic output changes (for example update_display_data) cannot be
    // represented as an append and still require authoritative replacement.
    // One change, so that nobody sees the cell empty in between. JupyterLab
    // follows it as `tellRemovedFirst` tells it.
    sharedCodeCell.setOutputs(serverOutputs);
  }
}

/**
 * Tells when the shared document no longer brings the outputs to a cell.
 *
 * The server's answer is often a little ahead of the document. Written into
 * the cell then, the outputs would be there twice once the document has them.
 */
export class StalledOutputs {
  /** @param _patience Milliseconds without a change before it is stalled */
  constructor(private readonly _patience: number) {}

  /** Whether the cell lacks outputs of the server that nothing brings. */
  check(current: any[], server: any[], now = Date.now()): boolean {
    const there = server.length
      ? isOutputPrefix(server, current)
      : current.length === 0;
    if (there || !JSONExt.deepEqual(current, this._outputs)) {
      this.wrote(current, there ? null : now);
      return false;
    }
    this._since ??= now;
    return now - this._since >= this._patience;
  }

  /** The cell holds these outputs, which did not come from the document. */
  wrote(outputs: any[], since = this._since): void {
    this._outputs = JSONExt.deepCopy(outputs);
    this._since = since;
  }

  private _outputs: any[] = [];
  private _since: number | null = null;
}

/** Wait until the notebook shows an execution; it may never. */
export async function untilShown(
  cell: CodeCell,
  { execution_count }: { execution_count: number | null },
  timeout: number
): Promise<void> {
  const { model } = cell;
  if (execution_count === null || model.executionCount === execution_count) {
    return;
  }
  await new Promise<void>(resolve => {
    const done = (): void => {
      clearTimeout(timer);
      model.sharedModel.changed.disconnect(check);
      resolve();
    };
    const check = (): void => {
      if (cell.isDisposed || model.executionCount === execution_count) {
        done();
      }
    };
    const timer = setTimeout(done, timeout);
    model.sharedModel.changed.connect(check);
  });
}
