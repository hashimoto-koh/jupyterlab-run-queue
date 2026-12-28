/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import type { IRefused, NotebookQueue } from '../notebookQueue';
import { describeQueue, describeRefusal } from '../queueStatus';
import { QueueClient, RequestError } from '../requestServer';
import { FakeServer } from './fakeServer';

jest.mock('@jupyterlab/apputils', () => ({ Notification: {} }));

const queue = (states: string[], other = false, more: object = {}) =>
  ({
    isDisposed: false,
    unsent: 0,
    troubled: false,
    queue: {
      other_execution_active: other,
      requests: states.map(state => ({ state }))
    },
    ...more
  }) as unknown as NotebookQueue;

describe('the line of the status bar', () => {
  it.each([
    [queue([]), ''],
    [queue(['running', 'queued', 'queued']), '1 running, 2 queued'],
    [queue(['waiting_input']), 'waiting for input'],
    [queue(['queued'], true), '1 queued, the kernel runs another notebook'],
    [queue([], true), 'the kernel runs another notebook'],
    [queue(['running'], false, { unsent: 3 }), '3 being sent, 1 running'],
    [queue([], false, { unsent: 3, troubled: true }), '3 not confirmed']
  ])('%#', (shown, text) => {
    expect(describeQueue(shown).text).toBe(text && `Run Queue: ${text}`);
  });

  it('says whether the page can be closed', () => {
    expect(describeQueue(queue(['queued'])).title).toMatch(/even if.*closed/);
    expect(
      describeQueue(queue(['queued'], false, { unsent: 1 })).title
    ).toMatch(/Keep this page open/);
    expect(describeQueue(null)).toEqual({ text: '', title: '' });
  });
});

describe('what a refusal says', () => {
  const refused = (reason: string, error?: RequestError): IRefused =>
    ({ reason, error, cells: ['A', 'B'] }) as IRefused;

  it('when to try again', () => {
    const now = new Date(2026, 0, 1, 12, 0, 0);
    const full = new RequestError(429, 'queue_full', '', 90);
    expect(describeRefusal(refused('limit', full), now)).toBe(
      '2 cells were not queued: the queue of this kernel is full. ' +
        `Try again after ${new Date(2026, 0, 1, 12, 1, 30).toLocaleTimeString()}.`
    );
    const many = new RequestError(429, 'too_many_operations', '');
    expect(describeRefusal(refused('limit', many))).toContain('no room');
  });

  it.each([
    ['restarted', /not run: the kernel was restarted/],
    ['behind', /not queued either/],
    ['unconfirmed', /not known whether 2 cells/]
  ])('that cells were %s', (reason, text) => {
    expect(describeRefusal(refused(reason))).toMatch(text);
  });

  it('nothing to a user who gave up or closed the notebook', () => {
    expect(describeRefusal(refused('discarded'))).toBe('');
    expect(describeRefusal(refused('closed'))).toBe('');
  });
});

describe('an error of a request', () => {
  it.each([
    'lost' as const,
    { status: 500, body: undefined },
    { status: 409, body: { reason: 'no_pending_input', message: 'No.' } }
  ])('does not hold the input that was sent: %j', async reply => {
    const server = new FakeServer();
    server.intercept = () => reply;
    const client = new QueueClient(server.settings, 'doc');
    const error: any = await client
      .sendInput('k1', 'g1', 'r1', 'i1', 'dummy-secret')
      .catch(reason => reason);

    expect(server.calls[0].body.value).toBe('dummy-secret');
    const everything = [
      String(error),
      error.stack,
      JSON.stringify(error, Object.getOwnPropertyNames(error))
    ];
    expect(everything.join()).not.toContain('dummy-secret');
  });
});
