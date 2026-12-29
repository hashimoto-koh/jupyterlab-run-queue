/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

/*
 * Cells run and are cleared at random. The page writes their outputs in a
 * notebook that is not shared, and in a shared one with the recovery setting;
 * else the server does, and the pages lose the connection now and then.
 * Every output names its run. Whatever happens, a cell shows one run, never an
 * older one again, each output once and in order, and in the end all of them.
 * With the recovery setting there are several who write, and the end counts.
 *
 * SEEDS=2000 tries more of them, from FIRST=1 on; SEED=17 tries that one, and
 * tells its story.
 */

import { ISharedCodeCell, YCodeCell, YNotebook } from '@jupyter/ydoc';
import type { CodeCell } from '@jupyterlab/cells';
import { JSONExt } from '@lumino/coreutils';
import { Signal } from '@lumino/signaling';
import * as Y from 'yjs';
import { NotebookView } from '../notebookView';
import { correctCellChanges } from '../outputChanges';
import { normalizeServerOutputs } from '../outputReconciliation';
import { setOutputRecoveryEnabled } from '../settings';
import { clearOutputs, fakeCell, fakePanel } from './fakeNotebook';
import {
  advance,
  FATES,
  IDocument,
  Page,
  Random,
  seedAll,
  World
} from './simulation';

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
  notebook.insertCells(
    0,
    CELLS.map(id => ({ id, cell_type: 'code', source: id }) as any)
  );
  return notebook;
};

/** The connection of a page to the document. */
interface ILine {
  cut: boolean;
  mended: (() => void)[];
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
    request.broken = this._random.chance(this._broken);
    this.notebook.transact(() => {
      cell.setOutputs([]);
      cell.execution_count = null;
      cell.executionState = 'running';
      cell.setMetadata(MARK, { requestId: request.request_id });
    }, false);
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
      request.emptied += Number(current.length > 0);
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
    }, false);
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
  setOutputRecoveryEnabled(false);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function play(
  seed: number,
  collaborative: boolean,
  recovery: boolean
): Promise<string[]> {
  jest.clearAllTimers();
  const random = new Random(seed);
  const broken = recovery ? random.pick([0, 0.3]) : 0;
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
  setOutputRecoveryEnabled(recovery);
  const document = new SharedDocument(random, broken);
  if (collaborative) {
    world.document = document;
  }

  const devices = (collaborative ? ['p1', 'p2'] : ['p1']).map(name => {
    const line: ILine = { cut: false, mended: [] };
    const notebook = collaborative
      ? document.open(line)
      : createNotebook(random);
    correctCellChanges(notebook);
    const model: any = {
      collaborative,
      sharedModel: { getState: () => 'doc' }
    };
    const page = new Page(name, world, model);
    const cells = notebook.cells.map(cell => fakeCell(cell as YCodeCell));
    const panel = fakePanel(model, cells);
    const edits: any = { watch: () => undefined, stateOf: () => null };
    edits.changed = new Signal(edits);
    new NotebookView(panel, page.queue, edits);
    return { name, page, cells, panel, line };
  });
  /** What the user cleared, and when they last did, by cell. */
  const cleared = new Set<string>();
  let wasCut = false;
  const clearedAt = new Map<string, number>();
  // Cleared where the server did not hear of it yet, it comes back.
  // A page that clears it may not have heard yet that it was written again.
  const rewritten = new Map<string, number>();
  document.onRewrite = items =>
    items.forEach(item => {
      cleared.delete(item.join('.'));
      rewritten.set(item.join('.'), Date.now());
    });
  for (const { name, cells } of devices) {
    for (const { model } of cells) {
      const id = model.sharedModel.getId();
      let newest = 0;
      let before = '';
      /** What was here and went, for good if the user cleared it. */
      const gone = new Set<string>();
      let had: string[] = [];
      const look = (): void => {
        const all = shown(model.sharedModel);
        const now = all.map(item => item.join('.')).join(' ');
        if (now === before) {
          return;
        }
        before = now;
        tell(`${name} ${id} shows ${now}`);
        const runs = new Set(all.map(([run]) => run));
        if (recovery) {
          // The page writes, and so do the server and the other page. What two
          // do at once may show for a while: only the end is sure.
          return;
        }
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
        const back = items.find(item => gone.has(item) && cleared.has(item));
        if (back) {
          wrong.add(`${name} ${id} shows ${back} again, which was cleared`);
        }
        had.filter(item => !items.includes(item)).forEach(i => gone.add(i));
        had = items;
      };
      model.sharedModel.changed.connect(look);
      // What the page writes itself is only told by the outputs.
      model.outputs.changed.connect(look);
    }
  }
  await advance(500);

  let names = 0;
  const taste = random.taste(4);
  for (let turn = 0; turn < 15; turn++) {
    const { name, page, cells, panel, line } = random.pick(devices);
    const any: CodeCell = random.pick(cells);
    const running = cells.find(
      ({ model }) => model.executionState === 'running'
    );
    const what = random.weighted(
      ['submit', 'clear', 'stop', 'restart', 'cut'],
      [5, ...taste.slice(0, 2), taste[2] / 10, collaborative ? taste[3] : 0]
    );
    // What a running cell printed is what may come back.
    const cell =
      what === 'clear' && running && random.chance(0.7) ? running : any;
    const id = cell.model.sharedModel.getId();
    switch (what) {
      case 'submit':
        page.submit([[id, `c${++names}`]]);
        break;
      case 'clear':
        tell(`${name} clears ${id}`);
        clearedAt.set(id, Date.now());
        if (line.cut) {
          // The others hear of it later, and it holds against what came since.
          line.mended.push(() => clearedAt.set(id, Date.now()));
        }
        if (!recovery || devices.every(device => !device.line.cut)) {
          // Else a page that writes does not hear of it, and may bring it back.
          shown(cell.model.sharedModel)
            .map(item => item.join('.'))
            .filter(
              item =>
                !rewritten.has(item) ||
                (!line.cut && Date.now() - rewritten.get(item)! > 2000)
            )
            .forEach(item => cleared.add(item));
        }
        clearOutputs(panel, cell);
        break;
      case 'stop':
        page.stop();
        break;
      case 'cut':
        tell(`${name} is ${line.cut ? 'connected again' : 'cut'}`);
        line.cut = !line.cut;
        wasCut = true;
        if (!line.cut) {
          mend(line);
        }
        break;
      default:
        tell(`${name} restarts the kernel`);
        void page.restart();
    }
    await advance(random.delay(2_000));
  }
  world.faulty = false;
  world.pace = 1;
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
      const { sharedModel, outputs } = cells[CELLS.indexOf(id)].model;
      const now = shown(sharedModel).map(item => item.join('.'));
      const where = `${name} ${id}, last ${last?.request_id}`;
      const seen = shown({ getOutputs: () => outputs.toJSON() } as any);
      if (seen.map(item => item.join('.')).join() !== now.join()) {
        wrong.add(`${where}: has ${now}, and the page shows ${seen}`);
      }
      if (sharedModel.executionState !== 'idle') {
        wrong.add(`${where}: still shown as running`);
      }
      const isCleared = (clearedAt.get(id) ?? 0) >= last?.startedAt;
      if (recovery && isCleared && wasCut) {
        // A page that wrote meanwhile brings back what it had.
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
        const back = now.filter(item => cleared.has(item));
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
          .replace(collaborative ? /^$/ : /~\d+/g, '');
      if (texts(sharedModel.getOutputs()) !== texts(last?.outputs ?? [])) {
        wrong.add(
          `${where}: shows ${texts(sharedModel.getOutputs())} and not ${texts(last?.outputs ?? [])}`
        );
      }
      if (now.join() !== all.join()) {
        wrong.add(`${where}: shows ${now} and not ${all}`);
      }
      const { execution_count } = sharedModel;
      // One that shows nothing may as well be one that was cleared.
      const isBlank = recovery && now.length === 0 && execution_count === null;
      if (last && !isBlank && execution_count !== last.execution_count) {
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
  return [...wrong];
}

it.each([
  ['is not shared', false, false],
  ['is shared', true, false],
  ['is shared, with the recovery setting,', true, true]
])(
  'the outputs in a notebook that %s are those of its cells',
  async (_, shared, recovery) => {
    const wrong: string[] = [];
    const seeds = ONE
      ? [Number(ONE)]
      : Array.from({ length: SEEDS }, (_, index) => FIRST + index);
    for (const seed of seeds) {
      wrong.push(
        ...(await play(seed, shared, recovery)).map(
          what =>
            `seed ${seed}: ${recovery ? 'recovery' : shared ? 'shared' : 'own'}: ${what}`
        )
      );
    }
    expect(wrong).toEqual([]);
  },
  600_000
);
