import { expect, test as base } from '@playwright/test';
import { Device, gate, mark, TestNotebook } from './helpers';

/*
 * The notebooks whose outputs the page writes. Without a shared document that
 * is every one: `yjs` as the backend, and no `jupyter-collaboration`. The
 * environment variable says that the tests run so.
 */
const NOT_SHARED = !!process.env.JUPYTER_UI_TEST_NOT_SHARED;
const SETTINGS =
  '/lab/api/settings/jupyterlab-run-queue:notebook-cell-executor';
const POLL = { timeout: 20_000 };

const test = base.extend<{ notebook: TestNotebook }>({
  notebook: async ({ request }, use) => {
    const notebook = new TestNotebook(request);
    await use(notebook);
    await notebook.release();
    await notebook.dispose();
  }
});

const progress =
  "import sys\nfor i in range(3): print(f'{i}%', end='\\r')\nprint('done')\n";
const old = (source: string) => ({
  source,
  execution_count: 7,
  outputs: [
    { output_type: 'stream', name: 'stdout', text: 'out-A\nand more\n' }
  ]
});

test.describe('a notebook that is not shared', () => {
  test.skip(!NOT_SHARED);

  test('gets its outputs as they come', async ({ browser, notebook }) => {
    await notebook.create({ A: old(gate('A')), B: progress, C: '1/0' });
    const device = await Device.open(browser, notebook);
    await device.runAll();
    await expect(device.prompt(0)).toHaveText('[*]:', POLL);
    await expect(device.output(0)).toHaveText(/^\s*out-A\s*$/);
    await expect(device.status(1)).toHaveText('Queued');
    await notebook.release();
    await expect(device.output(2)).toContainText('ZeroDivisionError', POLL);
    await expect(device.output(0)).toHaveText(/^\s*out-A\s+end-A\s*$/);
    await expect(device.output(1)).toHaveText(/^\s*done\s*$/);
    for (const index of [0, 1, 2]) {
      await expect(device.prompt(index)).toHaveText(`[${index + 1}]:`);
      await expect(device.note(index)).toHaveCount(0);
    }
    await device.command('docmanager:save');
    await expect
      .poll(async () => (await notebook.saved()).slice(0, 2), POLL)
      .toEqual(['out-A\nend-A\n', 'done\n']);
    await device.close();
  });

  test('offers what ended while it was closed', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: gate('A'), B: mark('B') });
    const first = await Device.open(browser, notebook);
    await first.runAll();
    await expect.poll(() => notebook.ran(), POLL).toBe('A');
    await expect(first.status(1)).toHaveText('Queued');
    await first.close();
    // It still runs: another page shows it.
    const second = await Device.open(browser, notebook);
    await expect(second.output(0)).toContainText('out-A', POLL);
    await second.close();
    await notebook.release();
    await expect.poll(() => notebook.ran(), POLL).toBe('AB');

    const third = await Device.open(browser, notebook);
    await expect(third.note(1)).toContainText('kept on the server', POLL);
    await third.note(1).getByRole('button').click();
    await third.page
      .locator('.jp-Dialog')
      .getByRole('button', { name: 'Put in the cell' })
      .click();
    await expect(third.output(1)).toContainText('out-B');
    await expect(third.prompt(1)).toHaveText('[2]:');
    await expect(third.note(1)).toHaveCount(0);
    await third.close();
  });

  test('has its queue in the panel, and sends its edits', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: gate('A'), B: mark('B'), C: old(mark('C')) });
    const device = await Device.open(browser, notebook);
    await device.runAll();
    await expect.poll(() => notebook.ran(), POLL).toBe('A');
    await device.openPanel();
    await expect(device.rows).toHaveCount(3);
    await device.edit(1);
    await device.page.keyboard.type("\nprint('more')");
    await expect(device.rows.nth(1)).toHaveText(/Cell 2 · queued(?!,)/);
    await device.panel.getByRole('button', { name: /^Remove Cell 3/ }).click();
    await expect(device.rows).toHaveCount(2);
    await device.select(1);
    await device.command('notebook:move-cell-up');
    await expect(device.rows.nth(1)).toContainText('Cell 1 · queued');
    await notebook.release();
    await expect.poll(() => notebook.ran(), POLL).toBe('AB');
    await expect(device.output(0)).toHaveText(/^\s*out-B\s+more\s*$/);
    await expect(device.note(0)).toHaveCount(0);
    await expect(device.output(2)).toContainText('and more');
    await expect(device.rows).toHaveCount(0);
    await device.close();
  });
});

test.describe('a shared notebook', () => {
  test.skip(NOT_SHARED);

  test('the recovery setting does not double the outputs', async ({
    browser,
    notebook,
    request
  }) => {
    const set = async (raw: string) =>
      expect((await request.put(SETTINGS, { data: { raw } })).ok()).toBe(true);
    await set('{"outputRecovery": true}');
    try {
      await notebook.create({ A: old(gate('A')), B: progress });
      const device = await Device.open(browser, notebook);
      await device.runAll();
      await expect(device.output(0)).toHaveText(/^\s*out-A\s*$/, POLL);
      await notebook.release();
      await expect(device.output(1)).toHaveText(/^\s*done\s*$/, POLL);
      await expect(device.output(0)).toHaveText(/^\s*out-A\s+end-A\s*$/);
      await expect
        .poll(() => notebook.saved(), POLL)
        .toEqual(['out-A\nend-A\n', 'done\n']);
      await device.close();
    } finally {
      await set('{}');
    }
  });
});
