/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

/*
 * A dialog shows a result for as long as the user likes. What is put in the cell
 * then must still be its last run.
 */

import { ISharedCodeCell, YNotebook } from '@jupyter/ydoc';
import { showDialog } from '@jupyterlab/apputils';
import type { CodeCell } from '@jupyterlab/cells';
import { lastRunOf, setLastRun } from '../executionMetadata';
import { NotebookQueue } from '../notebookQueue';
import { showResult } from '../resultDialog';
import { KernelSubmissionQueue } from '../submissionQueue';
import { fakeCell } from './fakeNotebook';
import { FakeServer, fakeSession, settle } from './fakeServer';

jest.mock('@jupyterlab/apputils', () => ({
  ...jest.requireActual('@jupyterlab/apputils'),
  showDialog: jest.fn()
}));
jest.mock('@jupyterlab/outputarea', () => ({
  ...jest.requireActual('@jupyterlab/outputarea'),
  // Nothing is rendered.
  SimplifiedOutputArea: class {
    model: any;
    constructor(options: any) {
      this.model = options.model;
    }
    addClass(): void {
      // It has no node.
    }
  }
}));

const print = (text: string): any => ({
  output_type: 'stream',
  name: 'stdout',
  text
});

let server: FakeServer;
let queue: NotebookQueue;
let notebook: YNotebook;
let shared: ISharedCodeCell;
let cell: CodeCell;
/** What the dialogs said, and how to answer the first. */
let titles: string[];
let bodies: any[];
let answer: (isAccepted: boolean) => void;

async function open(collaborative = true): Promise<void> {
  server = new FakeServer();
  notebook = new YNotebook();
  notebook.setState('document_id', 'doc-1');
  shared = notebook.insertCell(0, {
    cell_type: 'code',
    id: 'A',
    source: 'code A'
  }) as unknown as ISharedCodeCell;
  cell = fakeCell(shared);
  queue = new NotebookQueue(
    { collaborative, sharedModel: notebook } as any,
    fakeSession(),
    server.settings,
    new KernelSubmissionQueue()
  );
  await settle(300);
  server.add([{ cell_id: 'A', code: 'code A' }]);
  server.end('succeeded', {
    outputs: [print('10%\r'), print('kept\n')],
    execution_count: 7,
    document_updated: false
  });
  await queue.review();
}

/** Show the result, and accept it once something else happened. */
async function put(meanwhile: () => unknown = () => undefined): Promise<any> {
  const done = showResult(queue, queue.lastDelivered('A')!, {} as any, cell);
  await settle(100);
  expect(titles).toEqual(['Result kept on the server']);
  await meanwhile();
  answer(true);
  await settle(1000);
  if (titles.length > 1) {
    // The one that tells why not.
    answer(true);
  }
  return done;
}

const shows = (): any[] => [
  shared
    .getOutputs()
    .map(({ text }: any) => text)
    .join(''),
  shared.execution_count,
  lastRunOf(notebook, 'A')
];

beforeEach(async () => {
  jest.useFakeTimers();
  [titles, bodies] = [[], []];
  (showDialog as jest.Mock).mockImplementation(({ title, body }: any) => {
    titles.push(title);
    bodies.push(body);
    return new Promise(resolve => {
      answer = accept => resolve({ button: { accept } });
    });
  });
  await open();
});
afterEach(() => {
  queue.dispose();
  jest.useRealTimers();
});

it('puts the outputs, their number and whose they are in one change', async () => {
  let updates = 0;
  notebook.ydoc.on('update', () => (updates += 1));
  expect(await put()).toBe(true);
  expect(shows()).toEqual(['kept\n', 7, 'r1']);
  expect(cell.model.outputs.toJSON()).toEqual(shared.getOutputs());
  expect(updates).toBe(1);
  expect(titles).toHaveLength(1);
});

it('shows a superseded result as view only from the start', async () => {
  const old = queue.lastDelivered('A')!;
  server.add([{ cell_id: 'A', code: 'code A' }]);
  const done = showResult(queue, old, {} as any, cell);
  await settle(100);
  expect(titles[0]).toMatch(/View only/);
  const { buttons } = (showDialog as jest.Mock).mock.calls.at(-1)[0];
  expect(buttons.map((button: any) => button.label)).toEqual(['Close']);
  // Even a synthetic acceptance must not put the old result in the cell.
  answer(true);
  expect(await done).toBe(false);
  expect(shows()).toEqual(['', null, null]);
});

it('puts nothing when the dialog is closed', async () => {
  const done = showResult(queue, queue.lastDelivered('A')!, {} as any, cell);
  await settle(100);
  answer(false);
  expect(await done).toBe(false);
  expect(shows()).toEqual(['', null, null]);
});

it('does so although the cell waits to run again', async () => {
  const again = (): unknown => {
    server.add([
      { cell_id: 'B', code: 'code B' },
      { cell_id: 'A', code: 'code A' }
    ]);
    expect(server.waiting()).toEqual(['A: code A']);
    return undefined;
  };
  expect(await put(again)).toBe(true);
  expect(shows()).toEqual(['kept\n', 7, 'r1']);
});

it('puts nothing when the cell ran again before the answer came', async () => {
  // Whatever else the page asks then, that is what counts.
  const done = put(() => {
    server.intercept = ({ path }) => {
      if (path.endsWith('/results/r1')) {
        server.intercept = null;
        server.add([{ cell_id: 'A', code: 'code A' }]);
        server.end('succeeded', {
          outputs: [print('new')],
          execution_count: 8
        });
        shared.setOutputs([print('new')]);
        shared.execution_count = 8;
      }
      return undefined;
    };
  });
  expect(await done).toBe(false);
  expect(shows()).toEqual(['new', 8, null]);
  expect(bodies[1]).toMatch(/was run again since/);
});

describe.each([true, false])('when it is too late (shared: %s)', isShared => {
  beforeEach(async () => {
    queue.dispose();
    await open(isShared);
  });

  const starts = (): unknown => server.add([{ cell_id: 'A', code: 'code A' }]);
  it.each([
    ['the cell runs again', starts, /was run again since/],
    [
      'the cell ran again, and nothing is kept of it',
      () => {
        starts();
        server.end('succeeded', { outputs: [print('new')] });
        server.forget('r2');
      },
      /was run again since/
    ],
    [
      'the cell ran again, and the server keeps neither',
      () => {
        starts();
        server.end('succeeded', { outputs: [print('new')] });
        server.forget('r1');
        server.forget('r2');
      },
      /not known whether .* does not keep this result any more\.$/
    ],
    [
      'the page is that of another notebook',
      () => {
        notebook.setState('document_id', 'doc-2');
      },
      /another notebook/
    ],
    [
      'the cell ran again',
      () => {
        starts();
        server.end('succeeded', { outputs: [print('new')] });
        shared.setOutputs([print('new')]);
      },
      /was run again since/
    ],
    [
      'the notebook has a later run that the queue does not tell of',
      () => setLastRun(notebook, 'A', 'r2'),
      /was run again since/
    ],
    [
      'the notebook has them',
      () => setLastRun(notebook, 'A', 'r1'),
      /came to the cell meanwhile/
    ],
    [
      'the notebook tells that the cell runs',
      () => shared.setMetadata('jupyterlab_run_queue', { requestId: 'r2' }),
      /runs again/
    ],
    [
      'the cell is gone',
      () => Object.defineProperty(cell, 'isDisposed', { value: true }),
      /not in the notebook any more/
    ],
    [
      'the notebook is not to be changed',
      () => Object.defineProperty(cell, 'readOnly', { value: true }),
      /cannot be changed/
    ],
    [
      'the server cannot be asked',
      () => {
        server.intercept = () => 'lost';
      },
      /not known whether/
    ]
  ] as [string, () => unknown, RegExp][])(
    'says so and puts nothing: %s',
    async (_, meanwhile, reason) => {
      let before: any[] = [];
      const done = await put(() => {
        meanwhile();
        before = shows();
      });
      expect(titles).toEqual([
        'Result kept on the server',
        'Not put in the cell'
      ]);
      expect(bodies[1]).toMatch(reason);
      expect(shows()).toEqual(before);
      expect(done).toBe(false);
    }
  );
});
