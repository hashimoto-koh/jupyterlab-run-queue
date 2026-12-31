import { expect, Page, test as base } from '@playwright/test';
import { Device, gate, mark, TestNotebook } from './helpers';

const test = base.extend<{ notebook: TestNotebook }>({
  notebook: async ({ request }, use) => {
    const notebook = new TestNotebook(request);
    await use(notebook);
    await notebook.release();
    await notebook.dispose();
  }
});

const POLL = { timeout: 20_000 };
const old = (source: string) => ({
  source,
  execution_count: 7,
  outputs: [{ output_type: 'stream', name: 'stdout', text: 'old\n' }]
});

/** Note the changes of the queue a page asks for, and how they are answered. */
const changesOf = (page: Page): string[] => {
  const changes: string[] = [];
  page.on('response', response => {
    const [, path] = response.url().split('/run-queue/v1/kernels/');
    const method = response.request().method();
    if (path && method !== 'GET' && !/batches|input/.test(path)) {
      changes.push(`${method} ${response.status()}`);
    }
  });
  return changes;
};

/** Start A, which waits, and queue the others. */
async function start(device: Device, notebook: TestNotebook): Promise<void> {
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  await device.openPanel();
}

test('a cell is removed in the panel, and all the pages are closed', async ({
  browser,
  notebook,
  request
}) => {
  await notebook.create({ A: gate('A'), B: old(mark('B')), C: mark('C') });
  const first = await Device.open(browser, notebook);
  await start(first, notebook);
  await expect(first.panel.getByRole('status')).toHaveText(
    '1 running, 2 queued.'
  );
  await expect(first.rows).toHaveCount(3);
  await expect(first.rows.nth(0)).toContainText('Cell 1 · running');
  await expect(first.rows.nth(1)).toContainText('Cell 2 · queued');
  await expect(first.rows.nth(0).getByText('Remove')).toBeHidden();
  await expect(first.prompt(1)).toHaveText('[*]:');
  await first.panel
    .getByRole('button', { name: 'Remove Cell 2 from the queue' })
    .click();
  await expect(first.rows).toHaveCount(2);
  await expect(first.status(1)).toHaveText('');
  await expect(first.prompt(1)).toHaveText('[7]:');
  await expect(first.output(1)).toContainText('old');
  await expect(first.panel).toContainText('this page can be closed');
  await first.close();
  await expect
    .poll(async () => (await notebook.session()).kernel.connections, POLL)
    .toBe(0);
  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('AC');

  const second = await Device.open(browser, notebook);
  await second.openPanel();
  await expect(second.output(0)).toContainText('end-A');
  await expect(second.output(1)).toContainText('old');
  await expect(second.prompt(1)).toHaveText('[7]:');
  await expect(second.output(2)).toContainText('out-C');
  await expect(second.panel.getByRole('status')).toHaveText(
    'No cell is queued.'
  );
  await expect(second.rows).toHaveCount(0);
  await expect(second.page.locator('.jp-RunQueue-cell')).toHaveCount(0);
  expect(await notebook.ran()).toBe('AC');
  await second.close();
});

test('a stop lets the running cell end, and takes the next ones', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: gate('A'), B: old(mark('B')), C: mark('C') });
  const device = await Device.open(browser, notebook);
  await start(device, notebook);
  const stop = device.panel.getByRole('button', { name: /^Stop after/ });
  await expect(device.prompt(1)).toHaveText('[*]:');
  await expect(device.prompt(2)).toHaveText('[*]:');
  await stop.click();
  await expect(device.prompt(0)).toHaveText('[*]:');
  await expect(device.prompt(1)).toHaveText('[7]:');
  await expect(device.prompt(2)).toHaveText('[ ]:');
  await expect(device.rows).toHaveCount(1);
  await expect(stop).toBeDisabled();
  await expect(
    device.page.getByText('2 waiting cells were taken out').first()
  ).toBeVisible();
  // It is over: what is asked for next runs.
  await device.select(2);
  await device.page.keyboard.press('Control+Enter');
  await expect(device.rows).toHaveCount(2);
  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('AC');
  await expect(device.output(0)).toContainText('end-A');
  await expect(device.output(0)).not.toContainText('Interrupt');
  await expect(device.prompt(1)).toHaveText('[7]:');
  await expect(device.rows).toHaveCount(0);
  await device.close();
});

test('the selected cells are removed, by the menu and the keyboard', async ({
  browser,
  notebook
}) => {
  await notebook.create({
    A: gate('A'),
    B: mark('B'),
    C: mark('C'),
    D: mark('D'),
    E: mark('E')
  });
  const device = await Device.open(browser, notebook);
  await start(device, notebook);
  await device.select(0, 2);
  await device.panel
    .getByRole('button', { name: 'Remove selected cells' })
    .click();
  await expect(device.rows).toHaveCount(3);
  await expect(device.status(0)).toHaveText('');
  await expect(device.status(3)).toHaveText('Queued');

  await device.select(3);
  await device.cell(3).locator('.jp-InputPrompt').click({ button: 'right' });
  await device.page
    .locator('.lm-Menu')
    .getByText('Remove Selected Cells From Run Queue')
    .click();
  await expect(device.rows).toHaveCount(2);

  // The keyboard goes on from the next line, or the list.
  const remove = device.panel.getByRole('button', { name: /^Remove Cell 5/ });
  await remove.focus();
  await device.page.keyboard.press('Enter');
  await expect(device.rows).toHaveCount(1);
  await expect(
    device.panel.getByRole('button', { name: /^Go to Cell 1/ })
  ).toBeFocused();
  await notebook.release();
  await expect(device.rows).toHaveCount(0, POLL);
  await expect(device.panel.locator('ol')).toBeFocused();
  expect(await notebook.ran()).toBe('A');
  await device.close();
});

test('a cell that waits runs the code it was given, from one page', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: gate('A'), B: mark('B'), C: mark('C') });
  const first = await Device.open(browser, notebook);
  const second = await Device.open(browser, notebook);
  const changes = [changesOf(first.page), changesOf(second.page)];
  await start(first, notebook);
  await second.openPanel();
  await expect(second.rows).toHaveCount(3, POLL);
  // Of a cell that runs, only what it shows is another matter.
  await first.edit(0);
  await first.page.keyboard.type('\n# later');
  await expect(first.note(0)).toContainText('code was changed');

  await first.edit(1);
  await first.page.keyboard.type("\nprint('mo", { delay: 30 });
  await expect(first.rows.nth(1)).toContainText('edit not sent yet');
  await first.page.keyboard.type("re')", { delay: 30 });
  await expect(first.rows.nth(1)).toHaveText(/Cell 2 · queued(?!,)/, POLL);
  await expect(first.status(1)).toHaveText('Queued');
  await expect(second.cell(1)).toContainText('more');
  // The page that edited sent it; the other had nothing to say.
  await expect(second.rows.nth(1)).toHaveText(/Cell 2 · queued(?!,)/);
  await second.page.waitForTimeout(3000);
  await expect(second.rows.nth(1)).toHaveText(/Cell 2 · queued(?!,)/);
  expect(new Set(changes[0])).toEqual(new Set(['PATCH 200']));
  expect(changes[1]).toEqual([]);

  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('ABC');
  await expect(second.output(1)).toContainText('more');
  await expect(second.note(1)).toHaveCount(0);
  await expect(second.note(0)).toContainText('code was changed');
  await expect(second.cell(0)).toContainText('# later');
  await first.close();
  await second.close();
});

test('an edit that comes too late does not change what runs', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: gate('A'), B: mark('B') });
  let release = (): void => undefined;
  const held = new Promise<void>(resolve => (release = resolve));
  const device = await Device.open(browser, notebook, page =>
    page.route(/\/queued(\?|$)/, async route => {
      await held;
      await route.continue();
    })
  );
  await start(device, notebook);
  await device.edit(1);
  await device.page.keyboard.type("\nprint('more')");
  await expect(device.rows.nth(1)).toContainText('sending the edit');
  await expect(device.panel).toContainText('Keep this page open');
  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  release();
  await expect(device.note(1)).toContainText('code was changed', POLL);
  await expect(device.output(1)).toHaveText(/^\s*out-B\s*$/);
  await expect(device.cell(1)).toContainText("print('more')");
  await expect(device.rows).toHaveCount(0);
  await expect(device.panel).not.toContainText('Keep this page open');
  await device.close();
});

test('cells deleted, converted, split or merged do not run', async ({
  browser,
  notebook
}) => {
  await notebook.create({
    A: gate('A'),
    B: mark('B'),
    C: mark('C'),
    D: `${mark('D')}\nlast = 1`,
    E: mark('E'),
    F: mark('F'),
    G: mark('G')
  });
  const device = await Device.open(browser, notebook);
  const other = await Device.open(browser, notebook);
  const theirs = changesOf(other.page);
  await start(device, notebook);
  await expect(device.rows).toHaveCount(7);
  const { keyboard } = device.page;

  await device.select(1);
  await keyboard.press('d');
  await keyboard.press('d');
  await expect(device.rows).toHaveCount(6);
  // It moved up, and is still the third line of the list.
  await expect(device.rows.nth(1)).toContainText('Cell 2 · queued');
  await device.command('notebook:undo-cell-action');
  await expect(device.cell(1)).toContainText("'B'");

  await device.select(2);
  await keyboard.press('m');
  await expect(device.rows).toHaveCount(5);

  // The code cells are now A, B, D, E, F and G.
  await device.cell(2).locator('.cm-content').click();
  await keyboard.press('Control+End');
  await keyboard.press('Home');
  await device.command('notebook:split-cell-at-cursor');
  await expect(device.rows).toHaveCount(4);

  // Among all the cells, the Markdown one included.
  await device.select(5, 6);
  await device.command('notebook:merge-cells');
  await expect(device.rows).toHaveCount(2);
  await expect(device.rows.nth(1)).toContainText("'G'");
  await device.page.waitForTimeout(1500);
  await expect(device.rows).toHaveCount(2);

  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('AG');
  await expect(device.rows).toHaveCount(0);
  await expect(device.page.locator('.jp-RunQueue-cell')).toHaveCount(0);
  // The other page saw all of it, and changed nothing.
  expect(theirs).toEqual([]);
  expect(await notebook.ran()).toBe('AG');
  await other.close();
  await device.close();
});

test('the panel goes to a cell that moved, and shows code as text', async ({
  browser,
  notebook
}) => {
  const html = '# <img src=x onerror="window.hacked = 1"><b>bold</b>';
  await notebook.create({
    A: gate('A'),
    B: `${html}\n${mark('B')}`,
    C: mark('C'),
    D: mark('D')
  });
  const device = await Device.open(browser, notebook);
  await start(device, notebook);
  await expect(device.rows.nth(1).locator('code')).toHaveText(html);
  await expect(device.panel.locator('img, b')).toHaveCount(0);
  await device.select(1);
  await device.command('notebook:move-cell-down');
  await expect(device.rows.nth(1)).toContainText('Cell 3 · queued');
  await device.select(0);
  await device.panel.getByRole('button', { name: /^Go to Cell 3/ }).focus();
  await device.page.keyboard.press('Enter');
  await expect(device.cell(2)).toHaveClass(/jp-mod-active/);
  expect(await device.page.evaluate(() => (window as any).hacked)).toBe(
    undefined
  );
  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('ABCD');
  await device.close();
});

test('another notebook on the kernel is only said to run', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: gate('A'), B: mark('B') });
  const device = await Device.open(browser, notebook);
  await start(device, notebook);
  // The same id as a cell of the first one.
  const other = await notebook.another({ B: mark('X') });
  const second = await Device.open(browser, other);
  await second.openPanel();
  await expect(second.panel).toContainText(
    'The same kernel runs something else now.'
  );
  await expect(second.rows).toHaveCount(0);
  await expect(second.panel).not.toContainText('out-A');
  await second.select(0);
  await second.page.keyboard.press('Control+Enter');
  await expect(second.rows).toHaveCount(1);
  await expect(device.rows).toHaveCount(2);
  await second.panel.getByRole('button', { name: /^Stop after/ }).click();
  await expect(second.rows).toHaveCount(0);
  await expect(device.rows).toHaveCount(2);

  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  await expect(second.panel).not.toContainText('something else');
  await second.close();
  await device.close();
});

test('two views of a notebook show the same queue', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: gate('A'), B: mark('B') });
  const device = await Device.open(browser, notebook);
  const changes = changesOf(device.page);
  await start(device, notebook);
  await device.page.evaluate(() => {
    const app = (window as any).jupyterapp;
    const { currentWidget } = app.shell;
    (window as any).firstView = currentWidget;
    const { path } = currentWidget.context;
    void app.commands.execute('docmanager:clone', { path });
  });
  await expect(device.page.locator('.jp-NotebookPanel')).toHaveCount(2);
  await device.page.evaluate(() => (window as any).firstView.dispose());
  await expect(device.page.locator('.jp-NotebookPanel')).toHaveCount(1);
  await expect(device.rows).toHaveCount(2);
  await expect(device.status(1)).toHaveText('Queued');
  await expect(device.prompt(1)).toHaveText('[*]:');
  await device.select(1);
  await device.page.keyboard.press('d');
  await device.page.keyboard.press('d');
  await expect(device.rows).toHaveCount(1);
  expect(changes).toEqual(['POST 200']);
  await notebook.release();
  await expect(device.rows).toHaveCount(0, POLL);
  await expect(device.prompt(0)).toHaveText('[1]:');
  await device.close();
});

test('results that are gone or may be lost are told', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: mark('A'), B: mark('B') });
  const device = await Device.open(browser, notebook, async page => {
    await page.route(/results\?.*latest=1/, async route => {
      const response = await route.fetch();
      const body = await response.json();
      for (const result of body.results) {
        result.save_problem = result.cell_id === 'A' ? 'low_space' : null;
      }
      body.expired = [
        { request_id: 'x', cell_id: 'B', reason: 'too_old' },
        {
          request_id: 'y',
          cell_id: 'gone',
          reason: 'kernel_limit',
          document_updated: false
        }
      ];
      await route.fulfill({ response, json: body });
    });
    await page.route(/\/queue\?/, async route => {
      const response = await route.fetch();
      const body = await response.json();
      body.idle_shutdown = { seconds: 7200, busy: false, connected: true };
      await route.fulfill({ response, json: body });
    });
  });
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  await device.openPanel();
  const { panel } = device;
  await expect(panel).toContainText('shuts a kernel down after 120 minutes');
  await expect(panel).toContainText(
    'Cell 1 has a result that is lost when the server stops: the disk'
  );
  await expect(panel).toContainText('1 older result is not kept');
  await expect(panel).toContainText(
    'A cell that was deleted had outputs that are gone'
  );
  await panel.getByRole('button', { name: /^Show the result: Cell 1/ }).click();
  await expect(device.page.locator('.jp-Dialog')).toContainText('out-A');
  await device.close();
});

test('two pages edit, answer and stop at the same time', async ({
  browser,
  notebook
}) => {
  await notebook.create({
    A: `${mark('A')}\nname = input('Your name: ')`,
    B: mark('B'),
    C: mark('C')
  });
  const first = await Device.open(browser, notebook);
  const second = await Device.open(browser, notebook);
  await first.runAll();
  await first.openPanel();
  await second.openPanel();
  for (const device of [first, second]) {
    await expect(device.rows.nth(0)).toContainText(
      'Cell 1 · waits for your input',
      POLL
    );
  }
  // Both edits are in the cell, and what waits has both.
  await first.edit(1);
  await second.edit(1);
  await Promise.all([
    first.page.keyboard.type("\nprint('one')", { delay: 20 }),
    second.page.keyboard.type("\nprint('two')", { delay: 20 })
  ]);
  for (const device of [first, second]) {
    await expect(device.cell(1)).toContainText('one');
    await expect(device.cell(1)).toContainText('two');
    await expect(device.rows.nth(1)).toHaveText(/Cell 2 · queued(?!,)/, POLL);
  }
  // The same cell, from both: it is taken out once.
  await Promise.all(
    [first, second].map(device =>
      device.panel
        .getByRole('button', { name: /^Remove Cell 3/ })
        .click()
        .catch(() => undefined)
    )
  );
  for (const device of [first, second]) {
    await expect(device.rows).toHaveCount(2);
  }
  await second.input(0).fill('Ada');
  await second.input(0).press('Enter');
  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  for (const device of [first, second]) {
    await expect(device.rows).toHaveCount(0);
    await expect(device.note(1)).toHaveCount(0);
  }
  await first.close();
  await second.close();
});

test('a stop asked for without the network is made when it is back', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: gate('A'), B: mark('B'), C: mark('C') });
  const device = await Device.open(browser, notebook);
  await start(device, notebook);
  await device.disconnect();
  await device.panel.getByRole('button', { name: /^Stop after/ }).click();
  await expect(device.panel).toContainText('Keep this page open');
  await device.reconnect();
  await expect(device.rows).toHaveCount(1, POLL);
  await expect(device.panel).toContainText('this page can be closed');
  await notebook.release();
  await expect(device.rows).toHaveCount(0, POLL);
  expect(await notebook.ran()).toBe('A');
  await device.close();
});
