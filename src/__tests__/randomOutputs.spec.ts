/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

/*
 * Cells run and are cleared at random. The page writes their outputs in a
 * notebook that is not shared; else the server does, now and then it cannot, and
 * the pages lose the connection. Every output names its run. Whatever happens, a
 * cell shows one run, never an older one again, each output once and in order,
 * and in the end all of them, or it says that they did not come.
 *
 * SEEDS=2000 tries more of them, from FIRST=1 on; SEED=17 tries that one, and
 * tells its story.
 */

import { ISharedCodeCell, YCodeCell, YNotebook } from '@jupyter/ydoc';
import { showDialog } from '@jupyterlab/apputils';
import type { CodeCell } from '@jupyterlab/cells';
import { JSONExt } from '@lumino/coreutils';
import { Signal } from '@lumino/signaling';
import * as Y from 'yjs';
import { NotebookView } from '../notebookView';
import { correctCellChanges } from '../outputChanges';
import { normalizeServerOutputs } from '../outputReconciliation';
import { showResult } from '../resultDialog';
import { clearOutputs, fakeCell, fakePanel } from './fakeNotebook';
import { judgeNote } from './judgement';
import {
  advance,
  FATES,
  IDocument,
  Page,
  Random,
  seedAll,
  World
} from './simulation';

jest.mock('@jupyterlab/apputils', () => ({
  ...jest.requireActual('@jupyterlab/apputils'),
  showDialog: jest.fn()
}));
jest.mock('@jupyterlab/outputarea', () => ({
  ...jest.requireActual('@jupyterlab/outputarea'),
  // Nothing is rendered.
  SimplifiedOutputArea: class {
    model: any;
    options: any;
    constructor(options: any) {
      this.model = options.model;
      this.options = options.rendermime;
    }
    addClass(): void {
      // It has no node.
    }
  }
}));

const { env } = (globalThis as any).process;
const FIRST = Number(env.FIRST ?? 1);
const SEEDS = Number(env.SEEDS ?? 40);
const ONE = env.SEED;
const CELLS = ['A', 'B'];
const MARK = 'jupyterlab_run_queue';

/** The runs and the ranks of what a cell shows. */
function shown(cell: ISharedCodeCell): [string, number][] {
  const text = JSON.stringify(cell.getOutputs());
  return [...text.matchAll(/(r\d+)\.(\d+)/g)].map(m => [m[1], Number(m[2])]);
}

/** An empty notebook; Yjs settles by the ids who wins, and picks them at random. */
const emptyNotebook = (random: Random): YNotebook => {
  const notebook = new YNotebook({ disableDocumentWideUndoRedo: true });
  notebook.ydoc.clientID = random.below(2 ** 31);
  return notebook;
};

const createNotebook = (random: Random): YNotebook => {
  const notebook = emptyNotebook(random);
  notebook.setState('document_id', 'doc');
  notebook.insertCells(
    0,
    CELLS.map(id => ({ id, cell_type: 'code', source: id }) as any)
  );
  return notebook;
};

/** Whether a copy of the notebook says that it has the outputs of a run. */
const hasRun = (notebook: YNotebook, run: any): boolean =>
  !!run && notebook.getState(`${MARK}:${run.cell_id}`) === run.request_id;

const sharedModelOf = (cell: CodeCell): YNotebook =>
  (cell.model.sharedModel as YCodeCell).notebook as YNotebook;

/** A change that was made in a copy of the notebook. */
interface IChange {
  client: number;
  clock: number;
}

/** The last change that was made in a copy. */
const lastChange = ({ ydoc }: YNotebook): IChange => ({
  client: ydoc.clientID,
  clock: Y.getState(ydoc.store, ydoc.clientID)
});

/** Whether a copy has a change that was made in another one. */
const hasHeard = ({ ydoc }: YNotebook, { client, clock }: IChange): boolean =>
  Y.getState(ydoc.store, client) >= clock;

/** The connection of a page to the document. */
interface ILine {
  cut: boolean;
  mended: (() => void)[];
}

/** What a user does. */
type Act = 'submit' | 'clear' | 'stop' | 'restart' | 'cut' | 'put';

/** A page of the notebook. */
interface IDevice {
  name: string;
  page: Page;
  notebook: YNotebook;
  cells: CodeCell[];
  panel: any;
  line: ILine;
}

function mend(line: ILine): void {
  line.cut = false;
  line.mended.forEach(done => done());
}

/** A notebook that the server writes, and copies of it on the pages. */
class SharedDocument implements IDocument {
  constructor(
    private readonly _random: Random,
    /** How often it stops to be written while a cell runs. */
    private readonly _broken: number
  ) {
    this.notebook = createNotebook(_random);
  }

  readonly notebook: YNotebook;
  /** Whether nothing is written of the next run. */
  breaks = false;
  /** Called once the start of a run has been written. */
  onStart: ((request: any) => void) | null = null;
  /** Called as the last of a run is written. */
  onEnd: ((request: any) => void) | null = null;
  /** Called with what is written again in place of itself. */
  onRewrite: ((items: [string, number][]) => void) | null = null;

  /**
   * A copy that follows, after a while each time, and in order. While it is not
   * connected it does not, and then gets all it missed as one change.
   */
  open(line: ILine): YNotebook {
    const copy = emptyNotebook(this._random);
    Y.applyUpdate(copy.ydoc, Y.encodeStateAsUpdate(this.notebook.ydoc), this);
    const link = (from: Y.Doc, to: Y.Doc): void => {
      let free = 0;
      let missed: Uint8Array[] = [];
      const send = (update: Uint8Array): void => {
        free = Math.max(free, Date.now() + this._random.delay(60));
        setTimeout(() => {
          try {
            Y.applyUpdate(to, update, from);
          } catch (error) {
            // It is applied. The model of a cell throws when two set the same
            // state at once, and a provider goes on to the next update.
            if (!(error instanceof TypeError)) {
              throw error;
            }
          }
        }, free - Date.now());
      };
      line.mended.push(() => {
        if (missed.length > 0) {
          send(Y.mergeUpdates(missed));
          missed = [];
        }
      });
      from.on('update', (update: Uint8Array, origin: unknown) => {
        // What came from there is known there.
        if (origin === to) {
          return;
        }
        if (line.cut) {
          missed.push(update);
        } else {
          send(update);
        }
      });
    };
    link(this.notebook.ydoc, copy.ydoc);
    link(copy.ydoc, this.notebook.ydoc);
    return copy;
  }

  start(request: any): void {
    const cell = this._cell(request);
    request.broken = this.breaks || this._random.chance(this._broken);
    this.breaks = false;
    this.notebook.transact(() => {
      cell.setOutputs([]);
      cell.execution_count = null;
      cell.executionState = 'running';
      cell.setMetadata(MARK, { requestId: request.request_id });
    }, false);
    this.onStart?.(request);
  }

  write(request: any): void {
    const cell = this._cell(request);
    if (request.broken) {
      return;
    }
    const output = request.outputs[request.outputs.length - 1];
    const current = cell.getOutputs();
    const last = current[current.length - 1];
    if (!output) {
      cell.setOutputs([]);
    } else if (output.name && output.name === last?.name) {
      cell.appendStreamOutput(current.length - 1, output.text);
    } else {
      cell.updateOutputs(current.length, current.length, [output]);
    }
  }

  update(request: any, index: number, before: any): void {
    const cell = this._cell(request);
    const outputs = cell.getOutputs();
    // It is elsewhere where streams became one, or not there any more.
    const place = outputs.findIndex(o => JSONExt.deepEqual(o as any, before));
    if (place >= 0) {
      this.onRewrite?.(shown(cell));
      // JupyterLab puts what is new at the end: what follows is written again.
      cell.updateOutputs(place, outputs.length, [
        request.outputs[index],
        ...outputs.slice(place + 1)
      ]);
    }
  }

  end(request: any): void {
    const cell = this._cell(request);
    if (request.broken) {
      return;
    }
    this.notebook.transact(() => {
      cell.execution_count = request.execution_count;
      cell.executionState = 'idle';
      cell.deleteMetadata(MARK);
      this.notebook.setState(`${MARK}:${request.cell_id}`, request.request_id);
    }, false);
    this.onEnd?.(request);
  }

  has(request: any): boolean {
    return hasRun(this.notebook, request);
  }

  private _cell({ cell_id }: any): YCodeCell {
    return this.notebook.cells.find(
      cell => cell.getId() === cell_id
    ) as YCodeCell;
  }
}

beforeEach(() => {
  jest.useFakeTimers();
  // Each takes longer to print than a story to play.
  jest.spyOn(console, 'debug').mockReturnValue();
  jest.spyOn(console, 'warn').mockReturnValue();
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function play(
  seed: number,
  collaborative: boolean,
  /** Whether the server fails to write some of the runs. */
  fails: boolean
): Promise<string[]> {
  jest.clearAllTimers();
  const random = new Random(seed);
  const broken = fails ? 0.3 : 0;
  seedAll(random);
  const world = new World(random, {
    faults: 0,
    readFaults: random.pick([0, 0.2, 0.5]),
    fates: random.taste(FATES.length),
    epochLifetime: 600_000,
    limit: 1000,
    operations: 1000,
    undelivered: random.pick([0, 0.2]),
    inputs: 0,
    clears: random.pick([0, 0.3]),
    updates: random.pick([0, 0, 0.3]),
    failures: 0.1,
    forgotten: 0
  });
  world.pace = random.pick([1, 5]);
  const wrong = new Set<string>();
  const story: string[] = [];
  const begin = Date.now();
  const tell = (what: string): void => {
    story.push(`${Date.now() - begin} ${what}`);
  };
  const document = new SharedDocument(random, broken);
  const { notebook: shared } = document;
  if (collaborative) {
    world.document = document;
  }

  // Two pages of a notebook that is not shared have a copy each.
  const devices: IDevice[] = [];
  /** The runs that a page of a notebook that is not shared has shown. */
  const came = new Set<string>();
  /** Those that were written while a page was not connected. */
  const lacks = new Set<string>();
  document.onEnd = ({ request_id }) =>
    devices
      .filter(({ line }) => line.cut)
      .forEach(({ name }) => lacks.add(`${name} ${request_id}`));
  /** The last run of a cell, once the kernel has it. */
  const lastOf = (id: string): any =>
    world.requests.filter(r => r.cell_id === id && r.delivered).slice(-1)[0];
  /** What the user cleared, and when they last did, by cell. */
  const cleared = new Set<string>();
  const clearedAt = new Map<string, number>();
  /** Each page of a notebook that is not shared is cleared by itself. */
  const placeOf = (name: string, what: string): string =>
    collaborative ? what : `${name} ${what}`;
  // Cleared where the server did not hear of it yet, it comes back.
  // A page that clears it may not have heard yet that it was written again.
  const rewritten = new Map<string, number>();
  document.onRewrite = items =>
    items.forEach(item => {
      cleared.delete(item.join('.'));
      rewritten.set(item.join('.'), Date.now());
    });
  /** What users put in the cells of the shared notebook. */
  const wasPut: { id: string; run: string; change: IChange }[] = [];
  /**
   * What two did to a cell at once: neither had heard of the other. A run, and
   * the ones that were put there, or the same one if two put it there.
   */
  const mixed = new Map<string, Set<string>>();
  const mix = (run: string, other: string): void => {
    mixed.set(run, (mixed.get(run) ?? new Set()).add(other));
  };
  const isMixed = (id: string): boolean => mixed.has(lastOf(id)?.request_id);
  const starts = new Map<string, IChange>();
  document.onStart = ({ cell_id, request_id }) => {
    starts.set(request_id, lastChange(shared));
    wasPut
      .filter(({ id, change }) => id === cell_id && !hasHeard(shared, change))
      // They are still on their way to the server.
      .forEach(({ run }) => mix(request_id, run));
  };
  /** Called as a page puts outputs in a cell, before anybody hears of it. */
  const isPut = (
    { name, notebook }: Pick<IDevice, 'name' | 'notebook'>,
    id: string,
    run: string
  ): void => {
    // What was cleared of it is put there again.
    [...cleared]
      .filter(item => item.startsWith(placeOf(name, `${run}.`)))
      .forEach(item => cleared.delete(item));
    tell(`${name} puts ${run} in ${id}`);
    if (!collaborative) {
      return;
    }
    const last = lastOf(id)?.request_id;
    if (last !== run) {
      const start = starts.get(last);
      if (!start || hasHeard(notebook, start)) {
        wrong.add(`${name} puts ${run} in ${id} after receiving ${last}`);
      } else {
        mix(last, run);
      }
    }
    wasPut
      .filter(put => put.id === id && !hasHeard(notebook, put.change))
      .forEach(put => mix(last, put.run));
    wasPut.push({ id, run, change: lastChange(notebook) });
  };
  const open = (name: string): void => {
    const line: ILine = { cut: false, mended: [] };
    const notebook = collaborative
      ? document.open(line)
      : createNotebook(random);
    correctCellChanges(notebook);
    const model: any = { collaborative, sharedModel: notebook };
    const page = new Page(name, world, model);
    const cells = notebook.cells.map(cell => fakeCell(cell as YCodeCell));
    const panel = fakePanel(model, cells);
    const edits: any = { watch: () => undefined, stateOf: () => null };
    edits.changed = new Signal(edits);
    new NotebookView(panel, page.queue, edits);
    // It is told as soon as they are there.
    page.queue.wasPut.connect((_, { cell_id, request_id }) =>
      isPut({ name, notebook }, cell_id, request_id)
    );
    devices.push({ name, page, notebook, cells, panel, line });
    tell(`${name} is opened`);
    for (const { model } of cells) {
      const id = model.sharedModel.getId();
      let newest = 0;
      let before = '';
      /** What was here and went, for good if the user cleared it. */
      const gone = new Set<string>();
      let had: string[] = [];
      const look = (): void => {
        // A page of a notebook that is not shared: it has what it shows.
        const written = lastOf(id);
        const count = model.sharedModel.execution_count;
        if (!collaborative && written?.ended) {
          const [[run] = [null]] = shown(model.sharedModel);
          // The number alone may be that of a run before a restart.
          if (
            run
              ? // Not what was there of it when the user cleared the cell.
                run === written.request_id && count === written.execution_count
              : count !== null && count === written.execution_count
          ) {
            came.add(`${name} ${written.request_id}`);
          }
        }
        const all = shown(model.sharedModel);
        const now = all.map(item => item.join('.')).join(' ');
        if (now === before) {
          return;
        }
        before = now;
        tell(`${name} ${id} shows ${now}`);
        if (isMixed(id)) {
          return;
        }
        const runs = new Set(all.map(([run]) => run));
        if (runs.size > 1) {
          wrong.add(`${name} ${id} shows two runs: ${now}`);
        }
        if (all.some(([, rank], i) => i > 0 && rank <= all[i - 1][1])) {
          wrong.add(`${name} ${id} shows outputs twice: ${now}`);
          tell(JSON.stringify(model.sharedModel.getOutputs()));
        }
        for (const run of runs) {
          const seq = Number(run.slice(1));
          if (seq < newest) {
            wrong.add(`${name} ${id} shows ${run} after r${newest}`);
          }
          newest = Math.max(newest, seq);
        }
        const items = all.map(item => item.join('.'));
        const back = items.filter(item => gone.has(item));
        // Once this change is over: it is told then whether a user put it there.
        void Promise.resolve().then(() =>
          back
            .filter(item => cleared.has(placeOf(name, item)))
            .forEach(item =>
              wrong.add(`${name} ${id} shows ${item} again, which was cleared`)
            )
        );
        had.filter(item => !items.includes(item)).forEach(i => gone.add(i));
        had = items;
      };
      model.sharedModel.changed.connect(look);
      // What the page writes itself is only told by the outputs.
      model.outputs.changed.connect(look);
    }
  };
  open('p1');
  open('p2');
  await advance(500);

  let names = 0;
  const noteOf = ({ node }: CodeCell): string =>
    Array.from(node.children)
      .filter(child => child.className === 'jp-RunQueue-note')
      .map(child => child.textContent)
      .join();
  // A dialog is open for as long as the user likes.
  (showDialog as jest.Mock).mockImplementation(async ({ title, body }: any) => {
    if (title === 'Result kept on the server') {
      await new Promise(resolve => setTimeout(resolve, random.delay(12_000)));
    } else {
      tell(`${title}: ${body}`);
    }
    return { button: { accept: !body.options || body.options.accepts() } };
  });
  const put = async (
    { name, page, line }: IDevice,
    cell: CodeCell,
    run: string
  ): Promise<void> => {
    const id = cell.model.sharedModel.getId();
    tell(`${name} looks at ${run} of ${id}`);
    /** What the server said to this dialog, of the cell being run again. */
    let superseded: boolean | undefined;
    const answers: Partial<typeof page.queue> = {
      client: async () => {
        const client = await page.queue.client();
        const result: typeof client.result = async (...asked) => {
          const answer = await client.result(...asked);
          if (asked[0] === run && asked[1] === 'none') {
            ({ superseded } = answer);
          }
          return answer;
        };
        return Object.create(client, { result: { value: result } });
      },
      tellPut: result => {
        if (superseded !== false) {
          wrong.add(`${name} puts ${run} in ${id}, which was run again`);
        }
        page.queue.tellPut(result);
      }
    };
    await showResult(
      new Proxy(page.queue, {
        get: (queue: any, key) => {
          const value = (answers as any)[key] ?? queue[key];
          return typeof value === 'function' ? value.bind(queue) : value;
        }
      }),
      page.queue.lastDelivered(id)!,
      // As the page is not connected, both a run and this could come there.
      { accepts: () => !line.cut } as any,
      cell
    );
  };
  const act = (what: Act, device: IDevice, cell: CodeCell): void => {
    const { name, page, panel, line } = device;
    const id = cell.model.sharedModel.getId();
    switch (what) {
      case 'submit':
        page.submit([[id, `c${++names}`]]);
        break;
      case 'clear':
        tell(`${name} clears ${id}`);
        clearedAt.set(placeOf(name, id), Date.now());
        if (line.cut) {
          // The others hear of it later, and it holds against what came since.
          line.mended.push(() => void clearedAt.set(id, Date.now()));
        }
        shown(cell.model.sharedModel)
          .map(item => item.join('.'))
          .filter(
            item =>
              !rewritten.has(item) ||
              (!line.cut && Date.now() - rewritten.get(item)! > 2000)
          )
          .forEach(item => cleared.add(placeOf(name, item)));
        clearOutputs(panel, cell);
        break;
      case 'stop':
        page.stop();
        break;
      case 'put': {
        const last = page.queue.lastDelivered(id);
        // Of others the user is told that they may be there twice.
        if (last && !line.cut && /are kept on the server/.test(noteOf(cell))) {
          void put(device, cell, last.request_id);
        }
        break;
      }
      case 'cut':
        tell(`${name} is ${line.cut ? 'connected again' : 'cut'}`);
        line.cut = !line.cut;
        if (!line.cut) {
          mend(line);
          CELLS.map(lastOf).forEach(run =>
            lacks.delete(`${name} ${run?.request_id}`)
          );
        }
        break;
      default:
        tell(`${name} restarts the kernel`);
        void page.restart();
    }
  };
  /** Wait until the kernel has a run of a cell, or for long enough. */
  const untilStarted = async (id: string, after: any): Promise<void> => {
    for (let i = 0; i < 40 && lastOf(id) === after; i++) {
      await advance(250);
    }
  };
  /** What is rare by chance, with some chance between. */
  const scripts = {
    'the same number again': async (id: string) => {
      // The outputs are as long as well, and of another run.
      const [one, two] = devices;
      const [cell] = one.cells.filter(c => c.model.sharedModel.getId() === id);
      act('submit', one, cell);
      await advance(8000 + random.delay(2000));
      if (collaborative && !two.line.cut) {
        act('cut', two, cell);
      }
      act('restart', one, cell);
      await advance(random.delay(500));
      act('submit', one, cell);
      await advance(random.delay(15_000));
    },
    'a restart as a page is opened': async (id: string) => {
      const [one] = devices;
      const [cell] = one.cells.filter(c => c.model.sharedModel.getId() === id);
      open('p3');
      await advance(random.delay(300));
      act('restart', one, cell);
      await advance(random.delay(300));
      act('submit', one, cell);
      if (collaborative && random.chance(0.5)) {
        await advance(random.delay(300));
        act('cut', devices[2], cell);
      }
      await advance(random.delay(10_000));
    },
    'cleared by the code and by users': async (id: string) => {
      const [one, two] = devices;
      const of = ({ cells }: IDevice): CodeCell =>
        cells.find(c => c.model.sharedModel.getId() === id)!;
      const before = lastOf(id);
      act('submit', one, of(one));
      await untilStarted(id, before);
      world.options.clears = 0.5;
      for (let i = 0; i < 3; i++) {
        await advance(random.delay(1000));
        if (collaborative && random.chance(0.6)) {
          act('cut', two, of(two));
        }
        const who = random.pick([one, two]);
        act('clear', who, of(who));
      }
      await advance(random.delay(4000));
    },
    'a cell without outputs is cleared and the kernel goes': async (
      id: string
    ) => {
      const [one] = devices;
      const [cell] = one.cells.filter(c => c.model.sharedModel.getId() === id);
      const before = lastOf(id);
      act('submit', one, cell);
      await untilStarted(id, before);
      act('clear', one, cell);
      // What the code prints comes, and the number does not.
      await advance(random.delay(1500));
      act('restart', one, cell);
      await advance(random.delay(10_000));
    },
    'an old result is put in a cell': async (id: string) => {
      const [one] = devices;
      const [cell] = one.cells.filter(c => c.model.sharedModel.getId() === id);
      const before = lastOf(id);
      document.breaks = true;
      act('submit', one, cell);
      await untilStarted(id, before);
      await advance(6000);
      act('put', one, cell);
      await advance(random.delay(3000));
      act('submit', random.pick(devices), cell);
      await advance(random.delay(15_000));
      act('put', one, cell);
      await advance(random.delay(15_000));
    },
    'an old result is put in a cell as another run comes and goes': async (
      id: string
    ) => {
      const [one, two] = devices;
      const [cell] = one.cells.filter(c => c.model.sharedModel.getId() === id);
      const { pace } = world;
      // In a notebook that is not shared, the page has not seen it either.
      world.pace = collaborative ? pace : 0.01;
      const before = lastOf(id);
      document.breaks = true;
      act('submit', collaborative ? one : two, cell);
      await untilStarted(id, before);
      await advance(12_000);
      const first = lastOf(id);
      world.pace = 0.01;
      act('put', one, cell);
      await advance(random.delay(8000));
      act('submit', two, cell);
      await untilStarted(id, first);
      await advance(random.delay(12_000));
      world.pace = pace;
    },
    'the server cannot tell at times what its document has': async (
      id: string
    ) => {
      const [one, two] = devices;
      const [cell] = one.cells.filter(c => c.model.sharedModel.getId() === id);
      world.isUnread = true;
      if (collaborative && !two.line.cut) {
        act('cut', two, cell);
      }
      act('submit', one, cell);
      await advance(random.delay(30_000));
      world.isUnread = false;
      await advance(random.delay(30_000));
    },
    'the clock is set back, and a page is opened that waits long': async (
      id: string
    ) => {
      const [one] = devices;
      const [cell] = one.cells.filter(c => c.model.sharedModel.getId() === id);
      act('submit', one, cell);
      await advance(random.delay(8000));
      world.behind = 3600;
      world.lag = 9000;
      open('p3');
      await advance(random.delay(5000));
      act('submit', one, cell);
      await advance(random.delay(5000));
      if (collaborative) {
        act('cut', devices[2], cell);
      }
      await advance(10_000);
      world.lag = 0;
    }
  };
  const script = random.pick(Object.keys(scripts) as (keyof typeof scripts)[]);
  const scripted = random.below(20);
  tell(`${script} at ${scripted}`);

  const taste = random.taste(4);
  const puts = random.pick([0, 2, 6]);
  const third = random.below(30);
  for (let turn = 0; turn < 15; turn++) {
    if (turn === third && devices.length < 3) {
      open('p3');
    }
    if (turn === scripted) {
      // The third page may be there already.
      if (!/is opened/.test(script) || devices.length < 3) {
        tell(`now ${script}`);
        await scripts[script](random.pick(CELLS));
      }
    }
    const device = random.pick(devices);
    const any: CodeCell = random.pick(device.cells);
    const running = device.cells.find(
      ({ model }) => model.executionState === 'running'
    );
    const what = random.weighted(
      ['submit', 'clear', 'stop', 'restart', 'cut', 'put'] as const,
      [
        5,
        ...taste.slice(0, 2),
        taste[2] / 10,
        collaborative ? taste[3] : 0,
        puts
      ]
    );
    act(
      what,
      device,
      // What a running cell printed is what may come back.
      what === 'clear' && running && random.chance(0.7) ? running : any
    );
    await advance(random.delay(2_000));
  }
  world.faulty = false;
  world.pace = 1;
  if (random.chance(0.5)) {
    // For so long that a page tells what it could not get.
    await advance(120_000);
    for (const { name, cells, line } of devices) {
      for (const cell of line.cut ? cells : []) {
        const last = lastOf(cell.model.sharedModel.getId());
        const isMissed = lacks.has(`${name} ${last?.request_id}`);
        // Another page may have put them there since.
        const isKept = last?.broken && !hasRun(sharedModelOf(cell), last);
        const why = judgeNote(
          noteOf(cell),
          isKept ? 'kept' : isMissed ? 'missed' : 'none'
        );
        if (why) {
          wrong.add(`${name}, last ${last?.request_id}: not connected, ${why}`);
        }
      }
    }
  }
  for (const { line } of devices) {
    mend(line);
  }
  await advance(120_000);

  // At rest, every cell shows its last run.
  for (const id of CELLS) {
    const [last] = world.requests
      .filter(r => r.cell_id === id && r.delivered)
      .slice(-1);
    for (const { name, cells } of devices) {
      const { model } = cells[CELLS.indexOf(id)];
      const { sharedModel, outputs } = model;
      const now = shown(sharedModel).map(item => item.join('.'));
      const where = `${name} ${id}, last ${last?.request_id}`;
      const seen = shown({ getOutputs: () => outputs.toJSON() } as any);
      if (seen.map(item => item.join('.')).join() !== now.join()) {
        wrong.add(`${where}: has ${now}, and the page shows ${seen}`);
      }
      if (sharedModel.executionState !== 'idle') {
        wrong.add(`${where}: still shown as running`);
      }
      const isKept = last?.broken && !document.has(last);
      if (isMixed(id)) {
        // The outputs of both may be there, and nothing else.
        const both = mixed.get(last.request_id)!;
        const others = now.filter(item => {
          const [run] = item.split('.');
          return run !== last.request_id && !both.has(run);
        });
        if (others.length > 0) {
          wrong.add(`${where}: shows ${others}, of neither run`);
        }
        const note = noteOf(cells[CELLS.indexOf(id)]);
        const why = judgeNote(note, isKept ? 'kept' : 'none');
        if (why) {
          wrong.add(`${where}: at once with another, ${why}`);
        }
        continue;
      }
      const isCleared =
        (clearedAt.get(placeOf(name, id)) ?? 0) >= last?.startedAt;
      const key = `${name} ${last?.request_id}`;
      const expected = (): Parameters<typeof judgeNote>[1] => {
        if (collaborative) {
          return isKept ? 'kept' : 'none';
        }
        // It wrote the outputs, or offers them.
        const { execution_count } = sharedModel;
        const isEmpty = last?.outputs.length === 0 && now.length === 0;
        const items = shown({ getOutputs: () => last?.outputs ?? [] } as any);
        if (
          last?.execution_count === null &&
          // All of it is there, or was cleared by the user.
          items
            .map(item => item.join('.'))
            .every(i => now.includes(i) || cleared.has(placeOf(name, i)))
        ) {
          return 'maybe';
        }
        if (!last || came.has(key)) {
          return 'none';
        }
        return isEmpty && execution_count === last.execution_count
          ? 'none'
          : 'kept';
      };
      const why = judgeNote(noteOf(cells[CELLS.indexOf(id)]), expected());
      if (why) {
        wrong.add(`${where}: shows ${now}, and ${why}`);
      }
      if (isKept) {
        // Its start came, and what a user clears then is not there either.
        if (now.length > 0) {
          wrong.add(`${where}: shows ${now}`);
        }
        continue;
      }
      if (!collaborative && last && !came.has(key)) {
        // It came and went while the page did not look: what was there stays.
        continue;
      }
      const all = shown({ getOutputs: () => last?.outputs ?? [] } as any).map(
        item => item.join('.')
      );
      if (now.some((item, i) => all.indexOf(item) <= all.indexOf(now[i - 1]))) {
        // Of another run, twice, or not in order.
        wrong.add(`${where}: shows ${now}`);
      }
      if (isCleared) {
        const back = now.filter(item => cleared.has(placeOf(name, item)));
        if (back.length > 0) {
          wrong.add(`${where}: shows ${back} again, which was cleared`);
        }
        const { execution_count } = sharedModel;
        if (![null, last.execution_count].includes(execution_count)) {
          wrong.add(`${where}: has the number ${execution_count}`);
        }
        continue;
      }
      const texts = (outputs: any[]): string =>
        normalizeServerOutputs(outputs)
          .map(({ data, text }) => data?.['text/plain'] ?? text.trim())
          .join()
          // What changes later does not reach a notebook that is not shared.
          // Nor what was put there by a user.
          .replace(collaborative && !last?.broken ? /^$/ : /~\d+/g, '');
      if (texts(sharedModel.getOutputs()) !== texts(last?.outputs ?? [])) {
        wrong.add(
          `${where}: shows ${texts(sharedModel.getOutputs())} and not ${texts(last?.outputs ?? [])}`
        );
      }
      if (now.join() !== all.join()) {
        wrong.add(`${where}: shows ${now} and not ${all}`);
      }
      const { execution_count } = sharedModel;
      if (last && execution_count !== last.execution_count) {
        wrong.add(
          `${where}: has the number ${sharedModel.execution_count}, not ${last.execution_count}`
        );
      }
    }
  }
  for (const { page, panel } of devices) {
    panel.disposed.emit(undefined);
    page.close();
  }
  for (const r of world.requests) {
    tell(
      `${r.request_id} ${r.cell_id} ${r.state} [${r.execution_count}] delivered ${r.delivered} broken ${r.broken} clears ${r.clears}`
    );
  }
  await advance(60_000);
  if (ONE) {
    console.log(story.join('\n'));
  }
  // Which sequence was in it helps to tell what a failure is about.
  const how = scripted < 15 ? ` (${script})` : '';
  return [...wrong].map(what => what + how);
}

it.each([
  ['is not shared', false, false],
  ['is shared', true, false],
  ['is shared, and that the server fails to write at times,', true, true]
])(
  'the outputs in a notebook that %s are those of its cells',
  async (_, shared, fails) => {
    const wrong: string[] = [];
    const seeds = ONE
      ? [Number(ONE)]
      : Array.from({ length: SEEDS }, (_, index) => FIRST + index);
    if (!ONE && !env.FIRST && !env.SEEDS) {
      seeds.push(1410045);
    }
    for (const seed of seeds) {
      wrong.push(
        ...(await play(seed, shared, fails)).map(
          what =>
            `seed ${seed}: ${fails ? 'fails' : shared ? 'shared' : 'own'}: ${what}`
        )
      );
    }
    expect(wrong).toEqual([]);
  },
  600_000
);
