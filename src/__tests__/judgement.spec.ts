/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { judgeChange, judgeNote } from './judgement';

/* The random tests are of no use if they take what is wrong for right. */

const KEPT =
  'The outputs of the last execution are kept on the server, not in this notebook. Show';
const ELSEWHERE =
  'The outputs of the last execution did not come to this page. Reload it to see them. Show';
const GONE =
  'The outputs of the last execution did not come, and the server does not keep them any more.';
const UNSURE =
  'It is not known whether the cell shows the outputs of the last execution. Show';
const LOST = 'It is not known how this execution ended.';

describe('a note under a cell', () => {
  it.each([
    ['', 'none', true],
    [LOST, 'none', true],
    [KEPT, 'none', false],
    [ELSEWHERE, 'none', false],
    [KEPT, 'kept', true],
    [`${LOST} ${KEPT}`, 'kept', true],
    // The other one, none, and one without its button.
    [ELSEWHERE, 'kept', false],
    [GONE, 'kept', false],
    ['', 'kept', false],
    [KEPT.replace(' Show', ''), 'kept', false],
    [ELSEWHERE, 'missed', true],
    ['', 'missed', false],
    [KEPT, 'missed', false],
    [UNSURE, 'missed', false],
    [UNSURE, 'none', false],
    [KEPT, 'maybe', true],
    [ELSEWHERE, 'maybe', false]
  ] as const)('%j where %s is right: %s', (note, expected, isRight) => {
    expect(judgeNote(note, expected) === null).toBe(isRight);
  });
});

describe('a change of the queue', () => {
  const judge = (
    kind: string,
    said: string[],
    isPartial: boolean,
    made: string[] | undefined,
    isExpired: boolean,
    isNothing = false
  ): boolean =>
    judgeChange(
      kind,
      { requests: said, ...(isPartial && { isPartial }) },
      {
        ...{ made, isExpired, isNothing },
        isCancelled: id => id.startsWith('c')
      }
    ) === null;

  it.each([
    ['is told as it is', 'stop', ['c1', 'c2'], false, ['c2', 'c1'], false],
    ['took out some at least', 'stop', ['c1'], true, ['c1', 'c2'], true],
    ['is not known to have done any', 'stop', [], true, undefined, true],
    ['did what another did', 'removeCells', ['c1'], false, undefined, true]
  ] as const)('that %s', (_, kind, said, isPartial, made, isExpired) => {
    expect(
      judge(kind, [...said], isPartial, made && [...made], isExpired)
    ).toBe(true);
  });

  it.each([
    ['none, with nothing that tells', 'stop', [], false, undefined, true],
    ['none, when it was not made', 'stop', [], true, undefined, false],
    ['none, when one still waits', 'removeCells', [], false, undefined, false],
    ['none of an edit', 'edit', [], false, undefined, true],
    ['one twice', 'stop', ['c1', 'c1'], false, ['c1', 'c2'], true],
    ['less, as if it was all', 'stop', ['c1'], false, ['c1', 'c2'], true],
    ['one that ran', 'stop', ['r1'], true, undefined, true],
    ['others, while its id is good', 'stop', ['c1'], true, ['c2'], false]
  ] as const)('is not said for %s', (_, kind, said, isPartial, made, isOld) => {
    expect(judge(kind, [...said], isPartial, made && [...made], isOld)).toBe(
      false
    );
  });

  it('may find nothing to change', () => {
    expect(judge('edit', [], false, undefined, false, true)).toBe(true);
    expect(judge('removeCells', [], false, undefined, false, true)).toBe(true);
  });
});
