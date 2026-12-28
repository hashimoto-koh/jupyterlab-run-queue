/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { IRefused, NotebookQueue, Outcome } from '../notebookQueue';
import { KernelSubmissionQueue } from '../submissionQueue';
import { FakeServer, fakeSession, settle } from './fakeServer';

const MODEL: any = {
  collaborative: true,
  sharedModel: { getState: () => 'doc-1' }
};

let server: FakeServer;
let session: any;
let queue: NotebookQueue;
let refused: IRefused[];

function open(): NotebookQueue {
  const opened = new NotebookQueue(
    MODEL,
    session,
    server.settings,
    new KernelSubmissionQueue()
  );
  opened.refused.connect((_, args) => refused.push(args));
  return opened;
}

/** Ask for cells; what each came to is filled in when it is known. */
function run(...ids: string[]): (string | undefined)[] {
  const known: (string | undefined)[] = ids.map(() => undefined);
  const name = (o: Outcome) =>
    o.kind === 'ended' ? o.result.state : `refused: ${o.reason}`;
  queue
    .submit(
      ids.map(id => ({
        cell_id: id,
        code: `code ${id}`,
        tags: [],
        record_timing: false
      })),
      queue.gesture()
    )
    .forEach((outcome, i) => void outcome.then(o => (known[i] = name(o))));
  return known;
}

/** Lose the answers to the batches, whether the server gets them or not. */
function loseBatches(count: number, received: boolean): void {
  server.intercept = ({ method, path }, next) => {
    if (method === 'POST' && path.endsWith('/batches') && count-- > 0) {
      if (received) {
        next();
      }
      return 'lost';
    }
    return undefined;
  };
}

beforeEach(async () => {
  jest.useFakeTimers();
  server = new FakeServer();
  session = fakeSession();
  refused = [];
  queue = open();
  await settle(200);
});

afterEach(() => {
  queue.dispose();
  jest.useRealTimers();
});

describe('sending', () => {
  it('queues the cells of a gesture together and tells how each ended', async () => {
    const ended = run('A', 'B', 'C');
    expect(queue.unsent).toBe(3);
    expect(queue.cells().get('B')!.sending).toBe('sending');
    await settle(300);

    expect(server.submitted()).toEqual([['code A', 'code B', 'code C']]);
    expect(queue.unsent).toBe(0);
    // Accepted is not done.
    expect(ended).toEqual([undefined, undefined, undefined]);
    expect(queue.cells().get('A')!.active!.state).toBe('running');
    expect(queue.cells().get('B')).toMatchObject({ sending: null, queued: 1 });

    server.end('failed');
    server.end('skipped');
    server.end('skipped');
    await settle(1000);
    expect(ended).toEqual(['failed', 'skipped', 'skipped']);
    expect(queue.cells().size).toBe(0);
  });

  it('sends the next gesture once the one before is accepted', async () => {
    let answer = (): void => undefined;
    const held = new Promise<void>(resolve => (answer = resolve));
    server.intercept = async ({ method }, next) => {
      const reply = next();
      if (method === 'POST') {
        await held;
      }
      return reply;
    };
    run('A');
    run('B');
    await settle(1000);
    expect(server.submitted()).toEqual([['code A']]);
    expect(queue.unsent).toBe(2);

    answer();
    await settle(300);
    expect(server.submitted()).toEqual([['code A'], ['code B']]);
  });

  it.each([true, false])(
    'sends the same batch again when the answer is lost (received: %s)',
    async received => {
      loseBatches(2, received);
      const first = run('A');
      run('B');
      await settle(300);
      expect(queue.cells().get('A')!.sending).toBe('unconfirmed');
      expect(queue.troubled).toBe(true);
      await settle(5000);

      expect(queue.troubled).toBe(false);
      const ids = server.calls
        .filter(({ path }) => path.endsWith('/batches'))
        .map(({ body }) => body.batch_id);
      expect(new Set(ids.slice(0, 3)).size).toBe(1);
      expect(server.queued()).toEqual(['A', 'B']);
      server.end('succeeded');
      await settle(1000);
      expect(first).toEqual(['succeeded']);
    }
  );

  it('finds a batch by its requests when its id is too old', async () => {
    loseBatches(1, true);
    const ended = run('A');
    await settle(300);
    server.epoch = 'e2';
    server.batches.clear();
    await settle(3000);

    expect(queue.unsent).toBe(0);
    expect(server.active).toHaveLength(1);
    server.end('succeeded');
    await settle(1000);
    expect(ended).toEqual(['succeeded']);
  });

  it('holds what comes next until the user gives up on a batch nobody knows', async () => {
    loseBatches(1, false);
    const first = run('A');
    const second = run('B');
    await settle(300);
    server.epoch = 'e2';
    await settle(60_000);
    expect(server.active).toEqual([]);
    expect(first).toEqual([undefined]);

    queue.discardUnsent();
    await settle(300);
    expect(first).toEqual(['refused: unconfirmed']);
    expect(second).toEqual(['refused: discarded']);
    expect(server.active).toEqual([]);

    run('C');
    await settle(300);
    expect(server.queued()).toEqual(['C']);
  });

  it('refuses what was asked for after a batch the server has no room for', async () => {
    server.intercept = ({ method }) =>
      method === 'POST'
        ? {
            status: 429,
            body: { reason: 'queue_full', message: 'Full.', retry_after: 30 }
          }
        : undefined;
    const first = run('A');
    const second = run('B');
    await settle(300);

    expect(first).toEqual(['refused: limit']);
    expect(second).toEqual(['refused: behind']);
    expect(refused[0]).toMatchObject({
      reason: 'limit',
      cells: ['A'],
      error: { retryAfter: 30 }
    });
    server.intercept = null;
    run('C');
    await settle(300);
    expect(server.queued()).toEqual(['C']);
  });

  it('keeps the id of a batch that may be on its way when there is no room', async () => {
    let posts = 0;
    server.intercept = ({ method }) => {
      if (method !== 'POST') {
        return undefined;
      }
      posts += 1;
      return posts === 1
        ? 'lost'
        : posts === 2
          ? { status: 429, body: { reason: 'queue_full', retry_after: 5 } }
          : undefined;
    };
    run('A');
    await settle(2000);
    expect(posts).toBe(2);
    await settle(6000);
    expect(posts).toBe(3);
    expect(server.queued()).toEqual(['A']);
  });

  it('sends more cells than a batch holds in order', async () => {
    run(...Array.from({ length: 501 }, (_, i) => `c${i}`));
    await settle(300);
    expect(server.submitted().map(codes => codes.length)).toEqual([500, 1]);
  });
});

describe('restarts', () => {
  const restart = async (status = 'restarting'): Promise<void> => {
    session.isRestarting = true;
    session.statusChanged.emit(status);
    await settle(100);
    server.restart();
    session.isRestarting = false;
    session.statusChanged.emit('idle');
  };

  it('runs in the new kernel what is asked for after a restart', async () => {
    const before = run('A', 'B');
    await settle(300);
    await restart();
    // The queue of the new kernel is not known yet.
    const after = run('A', 'B');
    await settle(1000);

    expect(before).toEqual(['lost', 'cancelled']);
    expect(server.active.map(r => r.cell_id)).toEqual(['A', 'B']);
    server.end('succeeded');
    server.end('succeeded');
    await settle(1000);
    expect(after).toEqual(['succeeded', 'succeeded']);
    expect(refused).toEqual([]);
  });

  it('does not take to the new kernel what waited to be sent', async () => {
    server.intercept = ({ path }) =>
      path.endsWith('/queue') ? 'lost' : undefined;
    const before = run('A');
    await settle(300);
    await restart();
    server.intercept = null;
    await settle(5000);
    expect(before).toEqual(['refused: restarted']);
    expect(server.active).toEqual([]);

    run('B');
    await settle(300);
    expect(server.queued()).toEqual(['B']);
  });

  it('does not hold the new kernel for a batch the older one may have had', async () => {
    loseBatches(1, false);
    const before = run('A');
    await settle(200);
    await restart();
    const after = run('B');
    await settle(2000);

    expect(before).toEqual(['refused: unconfirmed']);
    expect(server.active.map(r => r.cell_id)).toEqual(['B']);
    server.end('succeeded');
    await settle(1000);
    expect(after).toEqual(['succeeded']);
  });

  it('does not run in a kernel another page has just restarted', async () => {
    server.restart();
    expect(run('A')).toEqual([undefined]);
    await settle(300);
    expect(refused).toMatchObject([{ reason: 'restarted', cells: ['A'] }]);
    expect(server.active).toEqual([]);
    // The user knows now.
    run('A');
    await settle(300);
    expect(server.queued()).toEqual(['A']);
  });

  it('drops an answer that is older than the restart', async () => {
    run('A');
    await settle(300);
    let answer = (): void => undefined;
    const held = new Promise<void>(resolve => (answer = resolve));
    server.intercept = async ({ path }, next) => {
      const reply = next();
      if (path.endsWith('/queue')) {
        await held;
      }
      return reply;
    };
    await settle(1000);
    server.intercept = null;
    await restart();
    answer();
    await settle(0);
    expect(queue.queue?.generation).not.toBe('g2');
    await settle(1000);
    expect(queue.queue!.generation).toBe('g2');
    expect(queue.queue!.requests).toEqual([]);
  });

  it('settles the cells of a kernel that is shut down', async () => {
    const ended = run('A', 'B');
    await settle(300);
    server.end('lost');
    server.end('cancelled');
    server.intercept = ({ path }) =>
      path.endsWith('/queue')
        ? { status: 404, body: { reason: 'not_attached', message: '' } }
        : undefined;
    await settle(2000);
    expect(ended).toEqual(['lost', 'cancelled']);
  });
});

describe('following', () => {
  it('shows the requests of another page and how they ended', async () => {
    const other = queue;
    const states: string[] = [];
    queue = open();
    queue.ended.connect((_, result) => states.push(result.state));
    await settle(200);
    other.submit(
      [{ cell_id: 'A', code: 'a', tags: [], record_timing: false }],
      other.gesture()
    );
    await settle(6000);
    expect(queue.cells().get('A')!.active!.state).toBe('running');
    server.end('succeeded');
    await settle(2000);
    expect(states).toEqual(['succeeded']);
    expect(queue.lastRun('A')!.state).toBe('succeeded');
    other.dispose();
  });

  it('does not take a cancelled request for the last execution', async () => {
    run('A', 'A2');
    await settle(300);
    server.end('succeeded');
    server.end('cancelled', { started: null });
    await settle(1000);
    expect(queue.lastRun('A')!.state).toBe('succeeded');
    expect(queue.lastRun('A2')).toBeUndefined();
  });

  it('reads less often with nothing to follow, and not once closed', async () => {
    await settle(5000);
    const reads = () =>
      server.calls.filter(({ path }) => path.endsWith('/queue')).length;
    let before = reads();
    await settle(20_000);
    expect(reads() - before).toBeLessThanOrEqual(4);

    const ended = run('A');
    await settle(300);
    before = reads();
    queue.dispose();
    await settle(20_000);
    expect(reads()).toBe(before);
    expect(ended).toEqual(['refused: closed']);
    // Closing is not cancelling.
    expect(server.active).toHaveLength(1);
  });

  it('reads less and less often while the server is away, then settles', async () => {
    const ended = run('A');
    await settle(300);
    server.intercept = () => 'lost';
    const before = server.calls.length;
    await settle(60_000);
    expect(server.calls.length - before).toBeLessThan(12);
    server.intercept = null;
    server.end('succeeded');
    queue.retry();
    await settle(1000);
    expect(ended).toEqual(['succeeded']);
  });
});
