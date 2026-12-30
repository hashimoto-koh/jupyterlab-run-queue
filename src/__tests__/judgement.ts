/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

/*
 * What the random tests take for right. It is apart from them so that it can be
 * tried with what is wrong.
 */

import type { ChangeOutcome } from '../notebookQueue';
import { describeChange } from '../queueStatus';

const NOTES = {
  none: /^$/,
  /** The server could not write them. */
  kept: /^The outputs of the last execution are kept on the server, not in this notebook\. Show$/,
  /** The page could not get what the server wrote. */
  missed:
    /^The outputs of the last execution did not come to this page\. Reload it to see them\. Show$/,
  /** Nobody can tell whether the page wrote them: there is nothing to see. */
  maybe:
    /^(The outputs of the last execution are kept on the server, not in this notebook\. Show)?$/
};

/**
 * What is wrong in the note under a cell.
 *
 * @param note Its text, with the button at its end
 */
export function judgeNote(
  note: string,
  expected: keyof typeof NOTES
): string | null {
  // That may be told of a run whatever became of its outputs.
  const rest = note
    .replace(/It is not known how this execution ended\. ?/, '')
    .replace(/The code was changed after this execution started\. ?/, '');
  return NOTES[expected].test(rest) ? null : `says "${note}", not ${expected}`;
}

/** What is wrong in what is told of a change that is said to be done. */
export function judgeChange(
  kind: string,
  outcome: Extract<ChangeOutcome, { requests: string[] }>,
  truth: {
    /** The requests that it changed; undefined if it was not made. */
    made: string[] | undefined;
    /** Whether its id became too old before it was answered. */
    isExpired: boolean;
    /** Whether nothing that was meant still waited when it was told. */
    isNothing: boolean;
    /** Whether a request was taken out, by this or another change. */
    isCancelled: (id: string) => boolean;
  }
): string | null {
  const { requests: said, isPartial } = outcome;
  const { made, isExpired, isNothing, isCancelled } = truth;
  const wrong = `made for ${made}, and said for ${said}${isPartial ? ' or more' : ''}`;
  const isStop = kind === 'stop';
  const { text } = describeChange(
    kind === 'edit' ? 'edit' : isStop ? 'stop' : 'remove',
    outcome
  );
  if (/(was|were) taken out/.test(text) && said.length === 0) {
    return `${wrong}, and tells that some were taken out`;
  }
  const sorted = (items: string[]): string => [...items].sort().join();
  if (made && sorted(made) === sorted(said)) {
    return null;
  }
  if (said.length === 0 && !made) {
    // That there was nothing is a claim too; that nobody knows is none.
    const isKnown = !isPartial || /no cell/i.test(text);
    return (isKnown ? isNothing : isStop && isExpired) ? null : wrong;
  }
  // Once its id is too old, all that is known of requests to be taken out is
  // that they were, by it or by another page. One that ran was not.
  const areGone =
    kind !== 'edit' &&
    new Set(said).size === said.length &&
    said.every(isCancelled);
  const isSure = !!made || (isStop && !isExpired);
  if (!areGone || (!isExpired && isSure)) {
    return wrong;
  }
  // It has to tell that there may be more.
  return made?.some(id => !said.includes(id)) && !isPartial ? wrong : null;
}
