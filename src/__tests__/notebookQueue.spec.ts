/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import {
  IRefused,
  matchRequests,
  NotebookQueue,
  Outcome,
  seenCell
} from '../notebookQueue';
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

function open(submissions = new KernelSubmissionQueue()): NotebookQueue {
  const opened = new NotebookQueue(
    MODEL,
    session,
    server.settings,
    submissions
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
  it('retries after a busy notebook index and submits once', async () => {
    let busy = true;
    server.intercept = () => (busy ? { status: 503 } : undefined);
    run('A');
    await settle(300);
    expect(server.submitted()).toEqual([]);
    busy = false;
    await settle(5000);
    expect(server.submitted()).toEqual([['code A']]);
    expect(refused).toEqual([]);
  });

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

  it('tells once that a cell ended whose batch is answered after that', async () => {
    let answer = (): void => undefined;
    const held = new Promise<void>(resolve => (answer = resolve));
    server.intercept = async ({ method }, next) => {
      const reply = next();
      if (method === 'POST') {
        await held;
      }
      return reply;
    };
    const told: string[] = [];
    queue.ended.connect((_, { request_id }) => told.push(request_id));
    const ended = run('A');
    await settle(300);
    queue.refresh();
    await settle(300);
    expect(queue.cells().get('A')!.active!.state).toBe('running');
    server.end('succeeded');
    queue.refresh();
    await settle(2000);
    expect(told).toEqual(['r1']);
    expect(ended).toEqual([undefined]);

    answer();
    await settle(2000);
    expect(ended).toEqual(['succeeded']);
    expect(told).toEqual(['r1']);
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

  it('does not refuse a batch that it could not look for', async () => {
    let failing = true;
    server.intercept = ({ method, path }, next) => {
      if (method === 'POST' && failing) {
        // It is there, and the server fails to say so.
        next();
        return { status: 500 };
      }
      return failing && /batches|results/.test(path) ? 'lost' : undefined;
    };
    const ended = run('A');
    await settle(2000);
    expect([ended, refused]).toEqual([[undefined], []]);
    failing = false;
    await settle(2000);
    server.end('succeeded');
    await settle(2000);
    expect(ended).toEqual(['succeeded']);
    expect(server.queued()).toEqual(['A']);
  });

  it.each([
    [false, 'error'],
    [true, 'unconfirmed']
  ])(
    'tells how a stop that failed ended (kernel restarted since: %s)',
    async (restarted, reason) => {
      server.intercept = ({ method, path }, next) => {
        if (method !== 'POST' || !path.endsWith('/stop-after-current')) {
          return undefined;
        }
        if (restarted) {
          // It is done, and the server fails to say so. Then it forgets it.
          next();
          server.restart();
        }
        return { status: 500 };
      };
      const outcome = queue.stopAfterCurrent();
      await settle(2000);
      expect(await outcome).toMatchObject({ reason });
    }
  );

  it.each([1, 2])(
    'does not refuse a batch of which %s ended while it was looked for',
    async count => {
      // It is there; its answer cannot be had, and its id is not known any more.
      let failing = true;
      const seen: string[] = [];
      server.intercept = async ({ method, path }, next) => {
        if (method === 'POST' && path.endsWith('/batches')) {
          const reply = next();
          return failing ? { status: 500 } : reply;
        }
        if (path.includes('/batches/')) {
          return { status: 404, body: { reason: 'unknown_operation' } };
        }
        const question = /(queue|results)$/.exec(path)?.[1];
        if (question && failing && server.queued().length > 0) {
          if (question === 'queue') {
            // It takes longer on its way.
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          // As the one that comes first sees them, and then they end.
          const reply = JSON.parse(JSON.stringify(next()));
          seen.push(question);
          if (seen.length === 1) {
            for (let i = 0; i < count; i++) {
              server.end('succeeded');
            }
          }
          return reply;
        }
        return next();
      };
      const ended = run('A', 'B');
      await settle(2000);
      expect(seen.slice(0, 2)).toEqual(['queue', 'results']);
      failing = false;
      while (server.active.length > 0) {
        server.end('succeeded');
      }
      await settle(5000);
      expect([ended, refused]).toEqual([['succeeded', 'succeeded'], []]);
      expect(server.queued()).toEqual(['A', 'B']);
    }
  );

  it('sends a batch again when it is not sure that the server has none', async () => {
    let failures = 0;
    server.intercept = ({ method, path }) => {
      if (method === 'POST' && failures++ === 0) {
        return { status: 500 };
      }
      return path.includes('/batches/') ? { status: 503 } : undefined;
    };
    const ended = run('A');
    await settle(3000);
    expect([ended, refused]).toEqual([[undefined], []]);
    expect(server.queued()).toEqual(['A']);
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

/** Hold the answers of the server to some calls, until it is told to go on. */
function hold(which: (call: { method: string; path: string }) => boolean) {
  let go = (): void => undefined;
  const held = new Promise<void>(resolve => (go = resolve));
  server.intercept = async (call, next) => {
    if (!which(call)) {
      return next();
    }
    const reply = next();
    await held;
    return reply;
  };
  return () => go();
}

describe('the order of what the user does', () => {
  const posts = (): string[] =>
    server.calls
      .filter(({ method }) => method === 'POST')
      .map(({ path }) => path.split('/').pop()!);

  it('an answer to an input does not overtake a stop', async () => {
    run('A', 'B');
    await settle(300);
    Object.assign(server.active[0], { state: 'waiting_input', input_id: 'i1' });
    await settle(2000);
    const go = hold(({ path }) => path.endsWith('/queue'));
    const stop = queue.stopAfterCurrent();
    let answered = false;
    void queue
      .sendInput(queue.queue!.requests[0], 'secret')
      .then(() => (answered = true));
    await settle(2000);
    expect(posts()).toEqual(['batches']);
    expect(answered).toBe(false);

    go();
    await settle(300);
    expect(posts()).toEqual(['batches', 'stop-after-current', 'input']);
    expect(await stop).toEqual({ requests: ['r2'] });
    expect(answered).toBe(true);
    expect(server.calls.pop()!.path).not.toContain('secret');
  });

  describe('after the answer to an input is lost', () => {
    let failed: unknown;
    let late: (() => void) | undefined;
    const taken = (): void => {
      Object.assign(server.active[0], { state: 'running', input_id: null });
    };
    const answer = (value: string): Promise<void> =>
      queue.sendInput(queue.queue!.requests[0], value);

    beforeEach(async () => {
      failed = late = undefined;
      run('A');
      await settle(300);
      Object.assign(server.active[0], {
        state: 'waiting_input',
        input_id: 'i1'
      });
      await settle(2000);
      server.intercept = ({ path }) => {
        if (path.endsWith('/input') && !late) {
          late = taken;
          return 'lost';
        }
        return undefined;
      };
      answer('secret').catch(error => (failed = error));
      run('B');
      await settle(20_000);
      expect(failed).toBeDefined();
      expect(String(failed)).not.toContain('secret');
      // The kernel may still get it.
      expect(posts()).toEqual(['batches', 'input']);
      expect(queue.troubled).toBe(true);
      expect([queue.changing, queue.unsent]).toEqual([1, 1]);
    });

    it('what comes next is sent once the kernel has it', async () => {
      late!();
      await settle(35_000);
      expect(posts()).toEqual(['batches', 'input', 'batches']);
      expect([queue.changing, queue.unsent]).toEqual([0, 0]);
      expect(queue.troubled).toBe(false);
    });

    it('the user can answer again, before what waits', async () => {
      let answered = false;
      void answer('again').then(() => (answered = true));
      await settle(300);
      expect(answered).toBe(true);
      expect(posts()).toEqual(['batches', 'input', 'input', 'batches']);
      const values = server.calls
        .filter(({ path }) => path.endsWith('/input'))
        .map(({ body }) => body.value);
      expect(values).toEqual(['secret', 'again']);
    });

    it('an answer typed while the page finds out that none is needed ends', async () => {
      let asked = false;
      let last: any;
      server.intercept = ({ path }) => {
        if (path.endsWith('/input')) {
          asked = true;
          return { status: 500, body: { reason: 'input_not_sent' } };
        }
        if (path.endsWith('/queue') && asked && !last) {
          // The first one got there after all.
          taken();
          last = 'typed';
          answer('third').catch(error => (last = error.reason));
        }
        return undefined;
      };
      answer('again').catch(() => undefined);
      await settle(35_000);
      expect(last).toBe('no_pending_input');
      expect(posts()).toEqual(['batches', 'input', 'input', 'batches']);
    });

    it('an answer typed while another is on its way ends', async () => {
      let go = (): void => undefined;
      const held = new Promise<void>(resolve => (go = resolve));
      server.intercept = async ({ path }, next) => {
        if (path.endsWith('/input')) {
          await held;
        }
        return next();
      };
      const known: string[] = [];
      // The notebook is open in two views.
      for (const view of ['one', 'other']) {
        void answer(view).then(
          () => known.push(`${view}: given`),
          ({ reason }) => known.push(`${view}: ${reason}`)
        );
        await settle(300);
      }
      go();
      await settle(300);
      expect(known).toEqual(['one: given', 'other: no_pending_input']);
    });

    it('a second answer that comes too late tells that the first was taken', async () => {
      server.intercept = ({ path }) =>
        path.endsWith('/input')
          ? { status: 409, body: { reason: 'no_pending_input' } }
          : undefined;
      let refusedAgain: any;
      answer('again').catch(error => (refusedAgain = error));
      await settle(300);
      expect(refusedAgain.reason).toBe('no_pending_input');
      expect(posts()).toEqual(['batches', 'input', 'input', 'batches']);
    });

    it('a second answer that was not sent settles nothing', async () => {
      server.intercept = ({ path }) =>
        path.endsWith('/input')
          ? { status: 500, body: { reason: 'input_not_sent' } }
          : undefined;
      let failedAgain = false;
      answer('again').catch(() => (failedAgain = true));
      await settle(20_000);
      expect(failedAgain).toBe(true);
      expect(posts()).toEqual(['batches', 'input', 'input']);
    });

    it('the user can give up on what waits', async () => {
      queue.discardUnsent();
      await settle(300);
      expect(posts()).toEqual(['batches', 'input']);
      expect([queue.changing, queue.unsent]).toEqual([0, 0]);
    });
  });

  it('an answer the server says was not sent holds nothing', async () => {
    run('A');
    await settle(300);
    Object.assign(server.active[0], { state: 'waiting_input', input_id: 'i1' });
    await settle(2000);
    server.intercept = ({ path }) =>
      path.endsWith('/input')
        ? { status: 500, body: { reason: 'input_not_sent' } }
        : undefined;
    queue.sendInput(queue.queue!.requests[0], 'secret').catch(() => undefined);
    run('B');
    await settle(300);
    expect(posts()).toEqual(['batches', 'input', 'batches']);
  });

  it.each(['given up', 'closed', 'on another kernel'])(
    'a change is not sent when it is %s while the queue is read',
    async how => {
      const submissions = new KernelSubmissionQueue();
      queue.dispose();
      const other = new NotebookQueue(
        MODEL,
        fakeSession(),
        server.settings,
        submissions
      );
      queue = open(submissions);
      await settle(300);
      run('A', 'B', 'C');
      await settle(300);
      let reads = 0;
      let go = (): void => undefined;
      const held = new Promise<void>(resolve => (go = resolve));
      let stopping = true;
      server.intercept = async ({ method, path }, next) => {
        if (!stopping || method !== 'GET' || !path.endsWith('/queue')) {
          return next();
        }
        if (++reads <= 2) {
          return 'lost';
        }
        const reply = next();
        await held;
        return reply;
      };
      const changes = [
        queue.stopAfterCurrent(),
        queue.removeCells(['B']),
        queue.remove('r2'),
        queue.edit(now => [{ ...seenCell(now, 'B'), code: 'new', tags: [] }])
      ];
      await settle(3000);
      expect(queue.troubled).toBe(true);
      if (how === 'given up') {
        queue.discardUnsent();
      } else if (how === 'closed') {
        queue.dispose();
      } else {
        session.session.kernel = { id: 'k2', status: 'idle' };
        session.kernelChanged.emit({});
      }
      stopping = false;
      go();
      await settle(2000);
      for (const change of changes) {
        expect(await change).toHaveProperty('reason');
      }
      expect(server.changes()).toEqual([]);
      // Nothing holds the other notebook.
      const stop = other.stopAfterCurrent();
      await settle(300);
      expect(await stop).toEqual({ requests: ['r2', 'r3'] });
      other.dispose();
    }
  );

  it('is kept between two notebooks of a kernel', async () => {
    queue.dispose();
    const submissions = new KernelSubmissionQueue();
    const [first, second] = [open(submissions), open(submissions)];
    await settle(200);
    const go = hold(({ path }) => path.endsWith('/batches'));
    const ask = (from: NotebookQueue, id: string): void => {
      queue = from;
      run(id);
    };
    ask(first, 'A1');
    await settle(300);
    ask(first, 'A2');
    ask(second, 'B1');
    const stop = first.stopAfterCurrent();
    ask(second, 'B2');
    await settle(2000);
    expect(server.queued()).toEqual(['A1']);

    go();
    await settle(1000);
    expect(server.queued()).toEqual(['A1', 'A2', 'B1', 'B2']);
    // B2 was asked for after it.
    expect(await stop).toEqual({ requests: ['r2', 'r3'] });
    first.dispose();
  });

  it.each(['closed', 'given up'])(
    'a notebook that is %s does not hold the other one',
    async how => {
      queue.dispose();
      const submissions = new KernelSubmissionQueue();
      const [first, second] = [open(submissions), open(submissions)];
      await settle(200);
      loseBatches(Infinity, false);
      queue = first;
      const ended = run('A1');
      const next = run('A2');
      queue = second;
      run('B1');
      await settle(3000);
      server.intercept = null;
      if (how === 'closed') {
        first.dispose();
      } else {
        first.discardUnsent();
      }
      await settle(1000);
      expect(ended.concat(next)).toEqual(
        how === 'closed'
          ? ['refused: closed', 'refused: closed']
          : ['refused: unconfirmed', 'refused: discarded']
      );
      expect(server.queued()).toEqual(['B1']);
      first.dispose();
    }
  );
});

describe('a cell that is there twice in a batch', () => {
  it('ends twice, each time as its request did', async () => {
    const ended = run('A', 'B', 'A');
    await settle(300);
    server.end('succeeded');
    server.end('failed');
    server.end('cancelled', { started: null });
    await settle(1000);
    expect(ended).toEqual(['succeeded', 'failed', 'cancelled']);
  });

  it('is told apart by the order when only the requests are found', async () => {
    loseBatches(1, true);
    const ended = run('A', 'B', 'A');
    await settle(100);
    server.epoch = 'e2';
    server.batches.clear();
    // Some ended before they are looked for.
    server.end('succeeded');
    server.end('failed');
    await settle(3000);
    server.end('skipped', { started: null });
    await settle(1000);
    expect(ended).toEqual(['succeeded', 'failed', 'skipped']);
  });

  it('is not guessed at when a request is missing', () => {
    const cells = ['A', 'B', 'A'].map(cell_id => ({ cell_id }));
    const found = (...ids: [string, string, number][]) =>
      matchRequests(
        cells,
        ids.map(([cell_id, request_id, seq]) => ({ cell_id, request_id, seq }))
      );
    expect(found(['A', 'r3', 3], ['A', 'r1', 1], ['B', 'r2', 2])).toEqual([
      ...['r1', 'r2', 'r3']
    ]);
    // Both in the queue and in the results.
    expect(found(['A', 'r3', 3], ['B', 'r2', 2], ['A', 'r3', 3])).toEqual([
      ...[null, 'r2', null]
    ]);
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

  it('drops an answer that is older than one it had', async () => {
    run('A');
    await settle(500);
    const ended = jest.fn();
    queue.ended.connect(ended);
    let reach = (): void => undefined;
    let answer = (): void => undefined;
    let reads = 0;
    server.intercept = async ({ path }, next) => {
      if (!path.endsWith('/queue')) {
        return next();
      }
      reads += 1;
      if (reads === 1) {
        // This one is long on its way to the server,
        await new Promise<void>(resolve => (reach = resolve));
        return next();
      }
      // and the answer to the next one on its way back.
      const reply = next();
      await new Promise<void>(resolve => (answer = resolve));
      return reply;
    };
    const first = queue['_read']();
    const second = queue['_read']();
    await settle(0);
    expect(reads).toBe(2);
    server.end('succeeded');
    reach();
    await first;
    await settle(0);
    expect(ended).toHaveBeenCalledTimes(1);
    answer();
    await second;
    expect(queue.cells().get('A')?.active ?? null).toBeNull();
    server.intercept = null;
    await settle(5000);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('takes the newer of two answers, whichever was asked for first', async () => {
    run('A');
    await settle(500);
    const held: (() => void)[] = [];
    server.intercept = async ({ path }, next) => {
      if (!path.endsWith('/queue')) {
        return next();
      }
      // The server gets the first one last, and both answers come in time.
      const reply = held.length === 0 ? null : next();
      await new Promise<void>(resolve => held.push(resolve));
      return reply ?? next();
    };
    const first = queue['_read']();
    const second = queue['_read']();
    await settle(0);
    server.end('succeeded');
    held[1]();
    await second;
    expect(queue.queue!.requests).toHaveLength(1);
    held[0]();
    expect((await first).requests).toEqual([]);
    expect(queue.queue!.requests).toEqual([]);
  });

  describe('a run that began and ended between two looks at the queue', () => {
    /** Another page asks for these. */
    const others = (...cells: string[]): any[] =>
      server.add(cells.map(cell_id => ({ cell_id, code: '' })));
    const reviews = (): number =>
      server.calls.filter(
        ({ path, query }: any) =>
          path.endsWith('/results') && query.length === 0
      ).length;

    it('is found although the next one takes long', async () => {
      run('Z');
      await settle(500);
      server.end('succeeded', { outputs: [] });
      await settle(10_000);
      const [{ request_id }] = others('A', 'B');
      server.end('succeeded');
      const before = reviews();
      await settle(20_000);
      expect(queue.queue!.requests.map(r => r.cell_id)).toEqual(['B']);
      expect(queue.lastDelivered('A')?.request_id).toBe(request_id);
      expect(reviews() - before).toBeLessThan(4);
    });

    it('is not looked for when there is none', async () => {
      for (let i = 0; i < 3; i++) {
        run('Z');
        await settle(500);
        const before = reviews();
        await settle(20_000);
        expect(reviews()).toBe(before);
        server.end('succeeded', { execution_count: i + 1 });
        await settle(20_000);
        expect(reviews()).toBe(before + 1);
      }
    });

    it('is found although the server fails once', async () => {
      await settle(10_000);
      const [{ request_id }] = others('A');
      server.end('succeeded');
      let failures = 0;
      server.intercept = ({ path }) =>
        path.endsWith('/results') && failures++ === 0 ? 'lost' : undefined;
      const before = reviews();
      await settle(30_000);
      expect(failures).toBeGreaterThan(0);
      expect(queue.lastDelivered('A')?.request_id).toBe(request_id);
      expect(reviews() - before).toBeLessThan(4);
    });

    it('is found although the first look at the queue fails', async () => {
      queue.dispose();
      server = new FakeServer();
      let failures = 0;
      server.intercept = ({ path }) =>
        path.endsWith('/queue') && failures++ === 0 ? 'lost' : undefined;
      queue = open();
      await settle(500);
      expect(queue.loaded).toBe(true);
      const [{ request_id }] = server.add([{ cell_id: 'A', code: '' }]);
      server.end('succeeded', { document_updated: false });
      await settle(20_000);
      expect(failures).toBeGreaterThan(1);
      expect(queue.lastDelivered('A')?.request_id).toBe(request_id);
      expect(queue.isNew(queue.lastDelivered('A')!)).toBe(true);
    });

    it('is found although the kernel was restarted since', async () => {
      await settle(10_000);
      const [{ request_id }] = others('A');
      server.end('succeeded');
      server.restart();
      await settle(20_000);
      expect(queue.queue!.generation).toBe('g2');
      expect(queue.lastDelivered('A')?.request_id).toBe(request_id);
    });

    it('is not looked for when another notebook uses the kernel', async () => {
      await settle(10_000);
      const before = reviews();
      const { intercept } = server;
      let seq = 100;
      server.intercept = ({ path }, next) => {
        const reply = next();
        if (path.endsWith('/queue')) {
          reply.body.last_seq = seq += 1;
          reply.body.revision = seq;
          reply.body.other_execution_active = true;
        }
        return reply;
      };
      await settle(60_000);
      expect(reviews()).toBe(before);
      server.intercept = intercept;
    });

    it('is found while others come and go all the time', async () => {
      await settle(10_000);
      others('A');
      server.end('succeeded');
      let found = 0;
      for (let i = 0; i < 60 && !found; i++) {
        run('Z');
        await settle(700);
        server.end('succeeded', { execution_count: i + 2 });
        await settle(300);
        found = queue.lastDelivered('A') ? i : 0;
      }
      expect(found).toBeGreaterThan(0);
      expect(found).toBeLessThan(20);
    });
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

  it('asks again for how a request ended when the server fails', async () => {
    const ended = run('A');
    await settle(300);
    let failures = 0;
    server.intercept = ({ path }) =>
      path.endsWith('/results') && failures++ < 3 ? { status: 500 } : undefined;
    server.end('succeeded');
    await settle(10_000);
    expect(ended).toEqual(['succeeded']);
  });

  it.each([500, 502, 503, 504])(
    'tells how the others ended while the server fails for some: %s',
    async status => {
      const ids = Array.from({ length: 51 }, (_, i) => `c${i}`);
      const ended = run(...ids);
      await settle(300);
      let failures = 0;
      server.intercept = ({ path, query }: any) => {
        if (path.endsWith('/results') && query.includes('r1')) {
          failures += 1;
          return { status };
        }
        return undefined;
      };
      ids.forEach(() => server.end('succeeded'));
      await settle(1500);
      expect(ended[50]).toBe('succeeded');
      expect(ended[0]).toBeUndefined();
      await settle(120_000);
      expect(failures).toBe(10);
      expect(ended[0]).toBe('refused: unconfirmed');
    }
  );

  it('tells how the others ended when no answer comes about some', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `c${i}`);
    const ended = run(...ids);
    await settle(300);
    server.intercept = ({ path, query }: any) =>
      path.endsWith('/results') && query.includes('r1') ? 'lost' : undefined;
    ids.forEach(() => server.end('succeeded'));
    await settle(10_000);
    expect(ended[50]).toBe('succeeded');
    server.intercept = null;
    await settle(10_000);
    expect(ended[0]).toBe('succeeded');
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
