/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

/*
 * Two pages do things at random, over a network that loses, delays and repeats.
 * Whatever happens, a cell runs once, what a page asks for happens in order,
 * and the page tells the truth about it.
 *
 * SEEDS=2000 tries more of them, from FIRST=1 on; SEED=17 tries that one, and tells its story.
 */

import { judgeChange } from './judgement';
import {
  advance,
  FATES,
  IAsked,
  Page,
  Random,
  seedAll,
  World
} from './simulation';

const { env } = (globalThis as any).process;
const FIRST = Number(env.FIRST ?? 1);
const SEEDS = Number(env.SEEDS ?? 150);
const ONE = env.SEED;
const THINGS = [
  'submit',
  'stop',
  'remove',
  'removeCells',
  'edit',
  'answer',
  'giveUp',
  'restart'
] as const;
/** What a change ended with that tells that it was not made. */
const REFUSED = [
  'restarted',
  'limit',
  'error',
  'discarded',
  'behind',
  'started',
  'changed',
  'late'
];

/** What an answer to an input ended with when its fate is known. */
const KNOWN: unknown[] = ['given', 'input_not_sent', 'no_pending_input'].concat(
  REFUSED,
  'closed'
);

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function play(seed: number): Promise<string[]> {
  jest.clearAllTimers();
  const random = new Random(seed);
  seedAll(random);
  const world = new World(random, {
    faults: random.pick([0, 0.2, 0.4, 0.7]),
    readFaults: random.pick([0, 0, 0.2, 0.5]),
    fates: random.taste(FATES.length),
    epochLifetime: random.pick([4_000, 20_000, 600_000]),
    limit: random.pick([4, 1000, 1000]),
    operations: random.pick([8, 1000, 1000, 1000]),
    undelivered: 0.05,
    inputs: random.pick([0, 0.3]),
    clears: 0,
    updates: 0,
    failures: 0.1,
    forgotten: random.pick([0, 0, 0.1])
  });
  const pages = [new Page('p1', world), new Page('p2', world)];
  const wrong: string[] = [];
  const story: string[] = [];
  const tell = (what: string): void => {
    story.push(`${Date.now() - start} ${what}`);
  };
  const start = Date.now();

  for (const page of pages) {
    page.onOutcome = ({ kind, index, outcomes }) => {
      tell(`${page.name} #${index} ${kind} -> ${JSON.stringify(outcomes)}`);
      if (kind === 'stop' && outcomes[0].requests) {
        // Stop removes waiting requests at the server. A submission the
        // page gave up retrying can first reach it after that instant.
        const stopped = world.effects.findIndex(
          e => e.asked === page.asked[index]
        );
        const left = world.active.filter(
          r =>
            r.state === 'queued' &&
            r.asked.page === page.name &&
            r.asked.index < index &&
            !(
              stopped >= 0 &&
              r.asked.abandoned &&
              r.asked.outcomes.every((o: any) => o?.reason === 'unconfirmed') &&
              world.effects.findIndex(e => e.asked === r.asked) > stopped
            )
        );
        if (left.length > 0) {
          wrong.push(
            `${page.name} #${index} stopped, and ${left[0].name} waits`
          );
        }
      }
    };
  }
  // What comes after an input waits until the kernel has it, or cannot.
  world.onEffect = ({ page: name, index }) => {
    const page = pages.find(p => p.name === name)!;
    const waits = page.asked.find(
      ({ kind, inputId, outcomes: [outcome], abandoned, index: before }) =>
        kind === 'input' &&
        before < index &&
        !abandoned &&
        world.active[0]?.input_id === inputId &&
        !KNOWN.includes(outcome)
    );
    if (waits) {
      wrong.push(`${name} #${index} came before the input #${waits.index}`);
    }
  };
  await advance(500);

  let names = 0;
  // There is always something to run.
  const taste = random.taste(THINGS.length);
  taste[0] = Math.max(1, ...taste);
  /** The ids of a stop become too old just as another page runs more. */
  const stopLate = async (): Promise<void> => {
    const [one, other] = random.chance(0.5) ? pages : [...pages].reverse();
    const cells = (): [string, string][] => [
      ['A', `c${++names}`],
      ['B', `c${++names}`]
    ];
    one.submit(cells());
    const left = world.epochEnd() - Date.now() - random.below(400);
    await advance(Math.max(0, Math.min(left, 20_000)));
    tell(`${one.name} #${one.asked.length} stop, late`);
    one.stop();
    await advance(random.below(400));
    tell(`${other.name} #${other.asked.length} submit`);
    other.submit(cells());
    await advance(random.delay(1_500));
  };
  const late = random.below(50);
  for (let turn = 0; turn < 25; turn++) {
    if (turn === late) {
      await stopLate();
    }
    const page = random.pick(pages);
    const waiting = page.queue.queue?.requests.filter(
      r => r.state === 'queued'
    );
    const { length } = page.asked;
    switch (random.weighted(THINGS, taste)) {
      case 'submit':
        page.submit(
          Array.from({ length: 1 + random.below(3) }, (): [string, string] => [
            random.pick(['A', 'B', 'C']),
            `c${++names}`
          ])
        );
        break;
      case 'stop':
        page.stop();
        break;
      case 'remove':
        if (waiting?.length) {
          page.remove(random.pick(waiting).request_id);
        }
        break;
      case 'removeCells':
        page.removeCells(random.pick([['A'], ['B', 'C']]));
        break;
      case 'edit':
        if (waiting?.length) {
          const ids = [...new Set(waiting.map(({ cell_id }) => cell_id))];
          const some = ids.filter(() => random.chance(0.6));
          page.edit(
            (some.length > 0 ? some : ids).map(id => [id, `e${++names}`])
          );
        }
        break;
      case 'answer':
        page.answer(`v${++names}`);
        break;
      case 'giveUp':
        if (page.queue.troubled || random.chance(0.1)) {
          tell(`${page.name} gives up`);
          page.giveUp();
        }
        break;
      case 'restart':
        if (random.chance(0.2)) {
          tell(`${page.name} restarts the kernel`);
          void page.restart();
        }
    }
    const last = page.asked[length];
    if (last) {
      tell(`${page.name} #${last.index} ${last.kind} ${last.names}`);
    }
    await advance(random.delay(1_500));
  }

  // Then all goes well, and the user answers what is asked.
  world.faulty = false;
  for (let i = 0; i < 60; i++) {
    await advance(3_000);
    if (world.active[0]?.input_id) {
      // One whose answer may be lost is asked again.
      pages.some(
        page =>
          (page.sending?.kind === 'input' ||
            page.pending.every(({ kind }) => kind !== 'input')) &&
          page.answer(`v${++names}`)
      );
    }
  }
  const held = pages.flatMap(({ sending }) => sending ?? []);
  for (const asked of held) {
    const { page, index, kind, refusal } = asked;
    // It is left to the user when nobody can tell its fate any more, or when
    // it waits for room, which an input behind it may be needed to make.
    const full =
      (refusal === 'queue_full' && !!world.active[0]?.input_id) ||
      refusal === 'too_many_operations';
    const known = world.effects
      .filter(effect => effect.asked === asked)
      .flatMap(({ ids }) => ids)
      .some(id => !world.ended.get(id)?.forgotten);
    if (
      !full &&
      (refusal !== 'epoch_expired' || (kind === 'submit' && known))
    ) {
      wrong.push(`${page} #${index} ${kind} hangs (${refusal})`);
    }
  }
  if (held.length === 0 && pages.some(({ pending }) => pending.length > 0)) {
    wrong.push('something hangs, and nothing is being sent');
  }
  pages.forEach(page => page.sending && page.giveUp());
  for (let i = 0; i < 20; i++) {
    await advance(5_000);
    pages[0].answer(`v${++names}`);
  }
  for (const { name, queue, pending } of pages) {
    if (pending.length > 0) {
      wrong.push(`${name} #${pending[0].index} never ends`);
    }
    if (queue.changing + queue.unsent > 0 || queue.troubled) {
      wrong.push(`${name} is not at rest`);
    }
  }
  if (world.active.length > 0) {
    wrong.push(`${world.active[0].name} does not end`);
  }

  // What happened on the server.
  const twice = (items: string[]): string[] =>
    items.filter((item, index) => items.indexOf(item) !== index);
  twice(world.requests.map(r => r.name)).forEach(name =>
    wrong.push(`${name} was queued twice`)
  );
  twice(world.sentInputs).forEach(value =>
    wrong.push(`${value} was sent twice`)
  );
  const made = new Map<IAsked, string[]>();
  const last = new Map<string, number>();
  for (const { asked, ids } of world.effects) {
    tell(`effect ${asked.page} #${asked.index} ${asked.kind} ${ids}`);
    if (made.has(asked)) {
      wrong.push(`${asked.page} #${asked.index} ${asked.kind} was made twice`);
    }
    made.set(asked, ids);
    // An answer is for one input, whenever it comes.
    if (asked.abandoned || asked.kind === 'input') {
      continue;
    }
    if (asked.index <= (last.get(asked.page) ?? -1)) {
      wrong.push(
        `${asked.page} #${asked.index} ${asked.kind} came after #${last.get(asked.page)}`
      );
    }
    last.set(asked.page, asked.index);
  }
  // What the pages said.
  for (const asked of pages.flatMap(page => page.asked)) {
    const { kind, outcomes, names: codes, index, page } = asked;
    const which = `${page} #${index} ${kind}`;
    outcomes.forEach((outcome, i) => {
      if (outcome === undefined) {
        return;
      }
      if (kind === 'submit') {
        const request = world.requests.find(r => r.name === codes[i]);
        if (outcome.kind === 'ended') {
          if (outcome.result.request_id !== request?.request_id) {
            wrong.push(`${which}: ${codes[i]} got the result of another`);
          }
        } else if (REFUSED.includes(outcome.reason) && request) {
          wrong.push(`${which}: ${codes[i]} ${outcome.reason}, and was queued`);
        }
      } else if (
        REFUSED.includes(outcome.reason) &&
        made.has(asked) &&
        // Made, and then another page made it something else.
        !(outcome.reason === 'changed' && asked.expired)
      ) {
        wrong.push(`${which}: ${outcome.reason}, and was made`);
      } else if (outcome.requests) {
        const isCancelled = (id: string): boolean =>
          world.ended.get(id)?.state === 'cancelled';
        const what = judgeChange(kind, outcome, {
          made: made.get(asked),
          isExpired: asked.expired,
          isNothing:
            kind === 'edit'
              ? !!asked.isNothing
              : asked.meant.every(({ leftAt }) => leftAt <= asked.toldAt),
          isCancelled
        });
        if (what) {
          wrong.push(`${which}: ${what}`);
        }
      } else if (outcome === 'given' && !world.inputs.includes(codes[0])) {
        wrong.push(`${which}: said to be given, and was not`);
      }
    });
  }
  pages.forEach(page => page.close());
  await advance(60_000);
  if (ONE) {
    console.log(story.join('\n'));
  }
  return wrong;
}

it('what the pages do at random is done once, in order, and told as it is', async () => {
  const wrong: string[] = [];
  const seeds = ONE
    ? [Number(ONE)]
    : Array.from({ length: SEEDS }, (_, index) => FIRST + index);
  if (!ONE && !env.FIRST && !env.SEEDS) {
    seeds.push(1411410);
  }
  for (const seed of seeds) {
    wrong.push(...(await play(seed)).map(what => `seed ${seed}: ${what}`));
  }
  expect(wrong).toEqual([]);
}, 600_000);
