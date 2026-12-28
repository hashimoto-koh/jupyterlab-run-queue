import { expect, Page, test as base } from '@playwright/test';
import { Device, gate, mark, TestNotebook } from './helpers';

/*
 * With ipywidgets, jupyterlab-execute-time, jupyterlab-cell-flash,
 * jupyterlab-freeze and jupyterlab-unfold, when the environment variable is
 * set. With `standard` as its value the same is checked of JupyterLab's own
 * executor: what differs is told by OURS.
 */
const COMPANIONS = process.env.JUPYTER_UI_TEST_COMPANIONS;
const OURS = COMPANIONS !== 'standard';
const POLL = { timeout: 20_000 };

const test = base.extend<{ notebook: TestNotebook }>({
  notebook: async ({ request }, use) => {
    const notebook = new TestNotebook(request);
    await use(notebook);
    await notebook.release();
    await notebook.dispose();
  }
});
test.skip(!COMPANIONS);

const problemsOf = (page: Page): string[] => {
  const problems: string[] = [];
  page.on('pageerror', error => problems.push(String(error)));
  return problems;
};

test('the time of a cell is shown once, and a cell flashes at its end', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: gate('A'), B: mark('B') });
  let problems: string[] = [];
  const device = await Device.open(browser, notebook, async page => {
    problems = problemsOf(page);
    await page.addInitScript(() => {
      (window as any).flashed = [];
      document.addEventListener(
        'animationstart',
        event => {
          const cell = (event.target as Element).closest?.('.jp-CodeCell');
          if ((event.target as Element).classList?.contains('flash-effect')) {
            const cells = [...document.querySelectorAll('.jp-CodeCell')];
            (window as any).flashed.push(cells.indexOf(cell!));
          }
        },
        true
      );
    });
  });
  // Those of one frame start in any order.
  const flashed = (): Promise<number[]> =>
    device.page.evaluate(() => [...(window as any).flashed].sort());
  const times = device.page.locator('.jp-Notebook .execute-time');
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  await expect(device.cell(0).locator('.execute-time')).toContainText(
    'Execution started at'
  );
  expect(await flashed()).toEqual([]);
  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  await expect.poll(flashed, POLL).toEqual([0, 1]);
  await expect(times).toHaveCount(2);
  for (const index of [0, 1]) {
    await expect(device.cell(index).locator('.execute-time')).toContainText(
      /Last executed at .* in \d/
    );
  }
  expect(problems).toEqual([]);
  await device.close();
});

test('a frozen cell does not run, and keeps its outputs', async ({
  browser,
  notebook
}) => {
  await notebook.create({
    A: mark('A'),
    B: {
      source: mark('B'),
      metadata: { frozen: true, editable: false, deletable: false },
      execution_count: 7,
      outputs: [{ output_type: 'stream', name: 'stdout', text: 'old\n' }]
    },
    C: mark('C')
  });
  const device = await Device.open(browser, notebook);
  await expect(device.cell(1)).toHaveClass(/jp-mod-frozen/);
  await device.runAll();
  await expect(device.output(2)).toContainText('out-C', POLL);
  expect(await notebook.ran()).toBe('AC');
  await expect(device.output(1)).toContainText('old');
  await expect(device.prompt(1)).toHaveText('[7]:');
  await expect(device.prompt(2)).toHaveText('[2]:');

  // And runs once it is thawed.
  await device.select(1);
  await device.command('notebook:toggle-cell-freeze');
  await device.page.keyboard.press('Control+Enter');
  await expect(device.output(1)).toContainText('out-B', POLL);
  expect(await notebook.ran()).toBe('ACB');
  await device.close();
});

test('a widget of an open page follows its kernel', async ({
  browser,
  notebook
}) => {
  await notebook.create({
    A: 'from ipywidgets import IntSlider\ns = IntSlider(value=3)\ns',
    B: gate('B'),
    C: 'from tqdm.notebook import tqdm\nimport time\nfor i in tqdm(range(20)): time.sleep(0.02)',
    D: 'import ipywidgets as w\nout = w.Output()\nwith out: print("inside")\nout',
    E: 'print(s.value)'
  });
  const problems: string[] = [];
  const device = await Device.open(browser, notebook, async page => {
    page.on('pageerror', error => problems.push(String(error)));
  });
  await device.runAll();
  await notebook.release();
  await expect(device.output(0).locator('.widget-readout')).toHaveText(
    '3',
    POLL
  );
  await expect(device.output(2)).toContainText('20/20', POLL);
  await expect(device.output(3)).toContainText('inside', POLL);
  await expect(device.output(4)).toContainText('3', POLL);
  // What is done with it reaches the kernel.
  await device.output(0).locator('.noUi-handle').focus();
  await device.page.keyboard.press('ArrowRight');
  await expect(device.output(0).locator('.widget-readout')).toHaveText('4');
  await device.select(4);
  await device.page.keyboard.press('Control+Enter');
  await expect(device.output(4)).toContainText('4', POLL);
  expect(problems).toEqual([]);
  await device.close();
});

// JupyterLab runs nothing without a page.
(OURS ? test : test.skip)(
  'a widget that was made without a page',
  async ({ browser, notebook }) => {
    await notebook.create({
      A: gate('A'),
      B: 'from ipywidgets import IntSlider\nprint("before")\ns = IntSlider(value=3)\ns',
      C: 'from tqdm.notebook import tqdm\nfor i in tqdm(range(20)): pass',
      D: mark('D')
    });
    const first = await Device.open(browser, notebook);
    await first.runAll();
    await expect.poll(() => notebook.ran(), POLL).toBe('A');
    await first.close();
    await notebook.release();
    await expect.poll(() => notebook.ran(), POLL).toBe('AD');
    const second = await Device.open(browser, notebook);
    await expect(second.output(3)).toContainText('out-D');
    await expect(second.output(1)).toContainText('before');
    await expect(second.output(1).locator('.widget-readout')).toHaveText(
      '3',
      POLL
    );
    await expect(second.output(2)).toContainText('20/20', POLL);
    await second.close();
  }
);
