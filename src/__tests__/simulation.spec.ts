/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { advance, FATES, IOptions, Page, Random, World } from './simulation';

const OPTIONS: IOptions = {
  faults: 0,
  readFaults: 0,
  fates: FATES.map(() => 0),
  epochLifetime: 100_000,
  limit: 1000,
  operations: 1000,
  undelivered: 0,
  inputs: 0,
  clears: 0,
  updates: 0,
  failures: 0,
  forgotten: 0
};

/** What a route of the server of a world answers, as a status and its body. */
function get(world: World, ...path: string[]): [number, any] {
  try {
    const query = new URLSearchParams();
    return [200, world['_answer']('GET', path, undefined, query)];
  } catch (refusal) {
    const { status, reason } = refusal as any;
    return [status, reason];
  }
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

// As `test_an_operation_id_is_good_for_a_while` has it of the server.
describe('what is kept of a batch', () => {
  const EXPIRED = [404, 'unknown_operation'];

  it.each<[string, boolean, boolean, string]>([
    ['all of it', false, false, 'ended'],
    ['the result and not the operation', true, false, 'ended'],
    ['the operation and not the result', false, true, 'unconfirmed'],
    ['nothing', true, true, 'unconfirmed']
  ])('%s', async (_, expired, forgotten, outcome) => {
    const lost = FATES.map(fate => Number(fate === 'the answer is lost'));
    const world = new World(new Random(1), {
      ...OPTIONS,
      faults: 1,
      fates: lost,
      forgotten: Number(forgotten)
    });
    const page = new Page('p1', world);
    await advance(500);
    // The server gets the batch, and the page hears nothing from then on.
    page.submit([['A', 'a']]);
    while (world.requests.length === 0) {
      await advance(50);
    }
    world.options.readFaults = 1;
    await advance(expired ? 200_000 : 20_000);
    const [request] = world.requests;
    expect(world.requests).toHaveLength(1);
    expect(request.state).toBe('succeeded');
    expect(page.asked[0].outcomes).toEqual([undefined]);

    const { batch_id, request_id } = request;
    for (const kind of ['batches', 'operations']) {
      const [status, body] = get(world, 'kernels', 'k', kind, batch_id);
      expect([status, status === 200 ? '' : body]).toEqual(
        expired ? EXPIRED : [200, '']
      );
    }
    const result = get(world, 'documents', 'doc', 'results', request_id);
    expect(result[0]).toBe(forgotten ? 410 : 200);

    world.faulty = false;
    await advance(60_000);
    // It ran once, whatever became known of it.
    expect(world.executions).toEqual(['a']);
    const end = (): string | undefined => {
      const [known] = page.asked[0].outcomes as any[];
      return known?.reason ?? known?.kind;
    };
    if (expired && forgotten) {
      // Nobody can tell: it is up to the user.
      expect(end()).toBeUndefined();
      page.giveUp();
      await advance(1000);
    }
    expect(end()).toBe(outcome);
  });

  it('there is no room for more operations than are known', async () => {
    const world = new World(new Random(1), { ...OPTIONS, operations: 4 });
    world.faulty = false;
    const page = new Page('p1', world);
    await advance(500);
    for (const name of 'abcd') {
      page.submit([['A', name]]);
      await advance(3000);
    }
    // One of the places is kept for what takes requests out.
    expect(world.executions).toEqual(['a', 'b', 'c']);
    expect(page.asked[3].refusal).toBe('too_many_operations');
    expect(page.asked[3].outcomes).toMatchObject([{ reason: 'limit' }]);
    // It has nothing to do with how many wait.
    expect(world.active).toEqual([]);
    page.stop();
    await advance(1);
    await advance(3000);
    expect(page.asked[4].outcomes).toEqual([{ requests: [] }]);
    // Until they are not known any more.
    await advance(100_000);
    page.submit([['A', 'e']]);
    await advance(3000);
    expect(world.executions).toEqual(['a', 'b', 'c', 'e']);
  });
});
