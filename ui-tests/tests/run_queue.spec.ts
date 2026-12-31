import { expect, test as base } from '@playwright/test';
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
const BATCHES = /\/api\/run-queue\/v1\/kernels\/[^/]+\/batches(\?|$)/;
const INPUT =
  /\/api\/run-queue\/v1\/kernels\/[^/]+\/requests\/[^/]+\/input(\?|$)/;

/** A cell that ran before, in another kernel. */
const old = (source: string) => ({
  source,
  execution_count: 7,
  outputs: [{ output_type: 'stream', name: 'stdout', text: 'old\n' }]
});

test('a waiting cell shows a star on both pages and keeps its old output', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: gate('A'), B: old(mark('B')), C: old(mark('C')) });
  const device = await Device.open(browser, notebook);
  const other = await Device.open(browser, notebook);
  await device.runAll();
  await device.runAll();

  for (const { status, prompt, output, page } of [device, other].map(d => ({
    status: d.status(1),
    prompt: d.prompt(1),
    output: d.output(1),
    page: d.page
  }))) {
    await expect(status).toHaveText('Queued (2)', POLL);
    await expect(status).toHaveClass(/jp-mod-queued/);
    await expect(prompt).toHaveText('[*]:');
    await expect(output).toContainText('old');
    await expect(page.locator('.jp-RunQueue-statusItem')).toHaveText(
      'Run Queue: 1 running, 5 queued'
    );
  }
  await expect(device.prompt(0)).toHaveText('[*]:');
  await device.page.evaluate(async () => {
    await (window as any).jupyterapp.commands.execute('docmanager:save');
  });
  expect((await notebook.cells())[1].execution_count).toBe(7);

  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('ABCABC');
  for (const { page } of [device, other]) {
    await expect(page.locator('.jp-RunQueue-cell')).toHaveCount(0);
    await expect(page.locator('.jp-RunQueue-note')).toHaveCount(0);
    await expect(page.locator('.jp-RunQueue-statusItem')).toHaveText('');
  }
  for (const [index, name] of ['A', 'B', 'C'].entries()) {
    await expect(device.prompt(index)).toHaveText(`[${index + 4}]:`);
    await expect(device.output(index)).toContainText(`out-${name}`);
    await expect(device.output(index)).not.toContainText('old');
  }
  await Promise.all([device.close(), other.close()]);
});

test('a waiting cell scrolled into view after reopening shows its star', async ({
  browser,
  notebook
}) => {
  const cells: Record<string, string | object> = { A: gate('A') };
  for (let i = 1; i < 60; i++) {
    cells[`cell-${i}`] = '1 + 1';
  }
  cells.last = old(mark('last'));
  await notebook.create(cells);
  const first = await Device.open(browser, notebook);
  await first.runAll();
  await expect(first.page.locator('.jp-RunQueue-statusItem')).toHaveText(
    'Run Queue: 1 running, 60 queued',
    POLL
  );
  await first.close();

  const second = await Device.open(browser, notebook);
  await expect(second.status(1)).toHaveText('Queued', POLL);
  await second.page.evaluate(async () => {
    const { content } = (window as any).jupyterapp.shell.currentWidget;
    await content.scrollToItem(content.widgets.length - 1);
  });
  const last = second.page.locator('.jp-Notebook .jp-CodeCell').last();
  await expect(last).toContainText('out-last');
  await expect(last.locator('.jp-RunQueue-status')).toHaveText('Queued');
  await expect(last.locator('.jp-InputPrompt')).toHaveText('[*]:');
  await second.command('run-queue:stop-after-current');
  await expect(last.locator('.jp-InputPrompt')).toHaveText('[7]:');
  await expect(last.locator('.jp-Cell-outputArea')).toContainText('old');
  await notebook.release();
  await expect(second.page.locator('.jp-RunQueue-statusItem')).toHaveText(
    '',
    POLL
  );
  expect(await notebook.ran()).toBe('A');
  await second.close();
});

test('a page knows that a run came, whatever was cleared of it', async ({
  browser,
  notebook
}) => {
  test.setTimeout(90_000);
  await notebook.create({
    A: mark('A'),
    B: "from IPython.display import clear_output\nprint('1')\nclear_output()\nprint('2')"
  });
  const devices = [
    await Device.open(browser, notebook),
    await Device.open(browser, notebook)
  ];
  const named = ({ page }: Device): Promise<unknown[]> =>
    page.evaluate(() => {
      const { sharedModel } = (window as any).jupyterapp.shell.currentWidget
        .content.model;
      return sharedModel.cells.map((cell: any) =>
        sharedModel.getState(`jupyterlab_run_queue:${cell.getId()}`)
      );
    });
  await devices[0].runAll();
  for (const device of devices) {
    await expect(device.output(1)).toHaveText('2', POLL);
    await expect
      .poll(async () => (await named(device)).filter(Boolean).length, POLL)
      .toBe(2);
  }
  const first = await named(devices[0]);
  expect(await named(devices[1])).toEqual(first);
  // One clears it for both.
  await devices[1].command('notebook:clear-all-cell-outputs');
  await expect(devices[0].output(1)).toHaveText('', POLL);
  // For longer than a page waits for the outputs.
  await devices[0].page.waitForTimeout(13_000);
  for (const { page } of devices) {
    await expect(page.locator('.jp-RunQueue-note')).toHaveCount(0);
  }
  // It is about the document, not a part of the notebook.
  await devices[0].command('docmanager:save');
  await expect
    .poll(async () => (await notebook.saved()).join(), POLL)
    .not.toContain('2');
  expect(JSON.stringify(await notebook.cells())).not.toContain(
    first[0] as string
  );
  await Promise.all(devices.map(device => device.close()));
});

test('a cell that runs again is shown as running, on every page', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: old(gate('A')) });
  const devices = [
    await Device.open(browser, notebook),
    await Device.open(browser, notebook)
  ];
  for (const [index, gateFile] of ['go', 'go2', 'go3'].entries()) {
    await devices[index % 2].setSource(
      0,
      gate('A').replace("'go'", `'${gateFile}'`)
    );
    await devices[index % 2].runAll();
    await expect.poll(() => notebook.ran(), POLL).toBe('A'.repeat(index + 1));
    for (const device of devices) {
      await expect(device.prompt(0)).toHaveText('[*]:', POLL);
      await expect(device.output(0)).toHaveText(/^\s*out-A\s*$/, POLL);
      await expect(device.prompt(0)).toHaveText('[*]:');
    }
    await notebook.release(gateFile);
    for (const device of devices) {
      await expect(device.prompt(0)).toHaveText(`[${index + 1}]:`, POLL);
    }
  }
  await Promise.all(devices.map(device => device.close()));
});

test('a copy made while a cell runs does not run it', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: gate('A') });
  const device = await Device.open(browser, notebook);
  await device.runAll();
  const marked = async (of: TestNotebook): Promise<boolean> =>
    JSON.stringify(await of.cells()).includes('requestId');
  await expect.poll(() => marked(notebook), POLL).toBe(true);
  const copy = await notebook.copy();
  expect(await marked(copy)).toBe(true);

  const other = await Device.open(browser, copy);
  await expect.poll(() => marked(copy), POLL).toBe(false);
  await expect(other.status(0)).toHaveCount(0);
  await expect(other.prompt(0)).toHaveText('[ ]:');
  await expect(device.prompt(0)).toHaveText('[*]:');
  expect(await marked(notebook)).toBe(true);
  await notebook.release();
  await expect(device.prompt(0)).toHaveText('[1]:', POLL);
  await expect(other.output(0)).not.toContainText('end-A');
  expect(await notebook.ran()).toBe('A');
  await Promise.all([device.close(), other.close()]);
});

test('a failure stops what waits, and leaves it as it was', async ({
  browser,
  notebook
}) => {
  await notebook.create({
    A: {
      source: `${mark('A')}\n1/0`,
      metadata: { tags: ['raises-exception'] }
    },
    B: `${gate('B')}\n1/0`,
    C: old(mark('C'))
  });
  const device = await Device.open(browser, notebook);
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  await expect(device.output(0)).toContainText('ZeroDivisionError');
  await expect(device.status(2)).toHaveText('Queued');
  await notebook.release();

  await expect(device.output(1)).toContainText('ZeroDivisionError', POLL);
  await expect(device.page.locator('.jp-RunQueue-cell')).toHaveCount(0, POLL);
  await expect(device.prompt(2)).toHaveText('[7]:');
  await expect(device.output(2)).toHaveText(/old/);
  await expect(device.page.locator('.jp-Dialog')).toHaveCount(0);
  await expect(
    device.page.locator('.jp-InputPrompt', { hasText: '*' })
  ).toHaveCount(0);
  expect(await notebook.ran()).toBe('AB');
  await device.close();
});

test('the keys and the selection run the cells in order, once', async ({
  browser,
  notebook
}) => {
  await notebook.create({
    A: gate('A'),
    M: { cell_type: 'markdown', source: '# Title', outputs: undefined },
    B: mark('B'),
    E: '',
    C: mark('C')
  });
  const batches: string[][] = [];
  const device = await Device.open(browser, notebook, page =>
    page.route(BATCHES, route => {
      const { cells } = route.request().postDataJSON();
      batches.push(cells.map((cell: any) => cell.cell_id));
      return route.continue();
    })
  );
  await device.select(0);
  for (let i = 0; i < 3; i++) {
    await device.page.keyboard.press('Shift+Enter');
  }
  await device.select(2, 4);
  await device.page.keyboard.press('Control+Enter');
  await expect.poll(() => batches, POLL).toEqual([['A'], ['B'], ['B', 'C']]);
  await notebook.release();

  await expect.poll(() => notebook.ran(), POLL).toBe('ABBC');
  await expect(device.page.locator('.jp-RunQueue-cell')).toHaveCount(0);
  await expect(
    device.page.locator('.jp-InputPrompt', { hasText: '*' })
  ).toHaveCount(0);
  await device.close();
});

for (const { command, ran } of [
  { command: 'notebook:restart-run-all', ran: 'AABC' },
  { command: 'notebook:restart-and-run-to-selected', ran: 'AAB' }
]) {
  test(`${command} runs in the new kernel only`, async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: gate('A'), B: mark('B'), C: old(mark('C')) });
    const device = await Device.open(browser, notebook);
    await device.runAll();
    await expect.poll(() => notebook.ran(), POLL).toBe('A');
    await expect(device.status(2)).toHaveText('Queued');

    await device.select(1);
    await device.command(command);
    await device.page.locator('.jp-Dialog .jp-mod-accept').click();
    await expect.poll(() => notebook.ran(), POLL).toBe('AA');
    await notebook.release();

    await expect.poll(() => notebook.ran(), POLL).toBe(ran);
    await expect(device.page.locator('.jp-RunQueue-cell')).toHaveCount(0, POLL);
    await expect(device.prompt(1)).toHaveText('[2]:');
    await expect(device.note(0)).toHaveCount(0);
    expect(await notebook.ran()).toBe(ran);
    await device.close();
  });
}

test('an edited cell says that its outputs come from other code', async ({
  browser,
  notebook
}) => {
  const [a, b] = [gate('A'), mark('B')];
  await notebook.create({ A: a, B: b });
  const device = await Device.open(browser, notebook);
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  await device.setSource(0, 'edited = 1');
  await expect(device.note(0)).toContainText('code was changed');

  await notebook.release();
  await expect(device.output(1)).toContainText('out-B', POLL);
  await expect(device.output(0)).toContainText('end-A');
  await expect(device.prompt(0)).toHaveText('[1]:');
  const other = await Device.open(browser, notebook);
  for (const { note } of [device, other].map(d => ({ note: d }))) {
    await expect(note.note(0)).toContainText('code was changed');
    await expect(note.note(1)).toHaveCount(0);
  }
  await expect(other.cell(0)).toContainText('edited = 1');

  await other.setSource(0, a);
  await expect(device.note(0)).toHaveCount(0);
  await expect(other.note(0)).toHaveCount(0);
  await Promise.all([device.close(), other.close()]);
});

test('a cell edited before the pages are closed keeps the edit and its outputs', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: gate('A'), B: mark('B') });
  const device = await Device.open(browser, notebook);
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  await device.setSource(0, 'edited = 1');
  const inFile = async () =>
    (await notebook.cells()).map(cell => [
      [cell.source].flat().join('') === 'edited = 1',
      cell.execution_count,
      cell.outputs.map((o: any) => [o.text].flat().join('')).join('')
    ]);
  await expect.poll(async () => (await inFile())[0][0], POLL).toBe(true);
  await device.close();
  await notebook.release();

  // On disk before any page is back.
  await expect.poll(inFile, POLL).toEqual([
    [true, 1, expect.stringContaining('end-A')],
    [false, 2, 'out-B\n']
  ]);
  const other = await Device.open(browser, notebook);
  await expect(other.note(0)).toContainText('code was changed');
  await expect(other.note(1)).toHaveCount(0);
  await expect(other.output(0)).toContainText('end-A');
  expect(await notebook.ran()).toBe('AB');
  await other.close();
});

test('what comes after an input waits until the kernel has it', async ({
  browser,
  notebook
}) => {
  await notebook.create({
    A: "name = input('Name?')\nprint(name[::-1])",
    B: mark('B')
  });
  let lose = true;
  const values: string[] = [];
  const device = await Device.open(browser, notebook, page =>
    page.route(INPUT, async route => {
      values.push(route.request().postDataJSON().value);
      await (lose ? route.abort() : route.continue());
    })
  );
  await device.select(0);
  await device.command('notebook:run-cell');
  await expect(device.input(0)).toBeVisible(POLL);
  await device.input(0).fill('Ada');
  await device.input(0).press('Enter');
  // Nobody knows whether it got there: the user is asked again.
  await expect.poll(() => values, POLL).toEqual(['Ada']);
  await expect(device.input(0)).toHaveValue('', POLL);
  await device.select(1);
  await device.command('notebook:run-cell');
  await device.page.waitForTimeout(3000);
  await expect(device.status(1)).toHaveText('Sending…');
  expect(values).toEqual(['Ada']);

  lose = false;
  await device.input(0).fill('Eve');
  await device.input(0).press('Enter');
  await expect(device.output(0)).toContainText('evE', POLL);
  await expect.poll(() => notebook.ran(), POLL).toBe('B');
  expect(values).toEqual(['Ada', 'Eve']);
  await device.close();
});

test('an input is asked on every page, taken once, and never logged', async ({
  browser,
  notebook
}) => {
  await notebook.create({
    A: "import getpass\nkey = getpass.getpass('Key?')\nname = input('Name?')\nprint(len(key), name[::-1])",
    B: mark('B')
  });
  const logged: string[] = [];
  let failures = 1;
  const listen = async (page: any): Promise<void> => {
    page.on('console', (message: any) => logged.push(message.text()));
    page.on('pageerror', (error: any) => logged.push(String(error)));
    await page.route(INPUT, (route: any) =>
      failures-- > 0 ? route.abort('connectionreset') : route.continue()
    );
  };
  const first = await Device.open(browser, notebook, listen);
  await first.runAll();
  await expect(first.input(0)).toBeVisible(POLL);
  await expect(first.status(0)).toHaveText('Waiting for input');
  await expect(first.status(1)).toHaveText('Queued');
  // It is not sent; the kernel still waits, and so does the page.
  await first.input(0).fill('dummy-secret');
  await first.input(0).press('Enter');
  await expect.poll(() => failures).toBe(0);
  await expect(first.input(0)).toHaveCount(1, POLL);
  await expect(first.input(0)).toHaveValue('');
  // The page goes; another one is asked.
  await first.close();
  const [second, third] = [
    await Device.open(browser, notebook, listen),
    await Device.open(browser, notebook, listen)
  ];
  await expect(third.input(0)).toBeVisible(POLL);
  await second.input(0).fill('dummy-secret');
  await second.input(0).press('Enter');
  // In the outputs: the code has it too.
  await expect(third.output(0)).toContainText('Name?', POLL);
  await expect(third.output(0)).toContainText('Key? ········');
  await expect(third.input(0)).toHaveCount(1);
  await third.input(0).fill('Ada');
  await third.input(0).press('Enter');

  for (const device of [second, third]) {
    await expect(device.output(0)).toContainText('12 adA', POLL);
    await expect(device.output(0)).toContainText('Name? Ada');
    await expect(device.output(0)).toContainText('Key? ········');
    await expect(device.input(0)).toHaveCount(0);
  }
  await expect.poll(() => notebook.ran(), POLL).toBe('B');
  await expect
    .poll(async () => (await notebook.saved())[0], POLL)
    .toBe('Key? ········\nName? Ada\n12 adA\n');
  expect(logged.join('\n')).not.toContain('dummy-secret');
  await Promise.all([second.close(), third.close()]);
});

test('cells the server has no room for are not run, nor the next ones', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: mark('A'), B: mark('B') });
  let full = true;
  let answer = (): void => undefined;
  const held = new Promise<void>(resolve => (answer = resolve));
  const device = await Device.open(browser, notebook, page =>
    page.route(BATCHES, async route => {
      if (!full) {
        return route.continue();
      }
      await held;
      return route.fulfill({
        status: 429,
        json: { reason: 'queue_full', message: 'Full.', retry_after: 60 }
      });
    })
  );
  await device.select(0);
  await device.page.keyboard.press('Shift+Enter');
  await device.page.keyboard.press('Shift+Enter');
  await expect(device.status(1)).toHaveText('Sending…');
  answer();

  const notifications = device.page.locator('.Toastify__toast');
  await expect(
    notifications.filter({ hasText: /queue of this kernel is full.*after/ })
  ).toBeVisible(POLL);
  await expect(device.page.locator('.jp-RunQueue-cell')).toHaveCount(0);
  await expect(
    device.page.locator('.jp-InputPrompt', { hasText: '*' })
  ).toHaveCount(0);
  full = false;
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  await device.close();
});

test('cells asked for without the network are sent when it is back', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: mark('A'), B: mark('B') });
  const device = await Device.open(browser, notebook);
  await device.disconnect();
  await device.runAll();
  await expect(device.status(0)).toHaveText('Sending…');
  await expect(device.status(0)).not.toHaveClass(/jp-mod-queued/);
  await expect(device.prompt(0)).toHaveText('[ ]:');
  await expect(
    device.page
      .locator('.Toastify__toast')
      .filter({ hasText: '2 cells are not confirmed' })
  ).toBeVisible(POLL);
  await device.reconnect();

  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  await expect(device.output(1)).toContainText('out-B', { timeout: 40_000 });
  await expect(device.page.locator('.jp-RunQueue-cell')).toHaveCount(0);
  await expect(
    device.page.locator('.Toastify__toast').filter({ hasText: 'not confirmed' })
  ).toHaveCount(0);
  expect(await notebook.ran()).toBe('AB');
  await device.close();
});

test('cleared outputs stay cleared', async ({ browser, notebook }) => {
  await notebook.create({ A: mark('A') });
  const device = await Device.open(browser, notebook);
  await device.runAll();
  await expect(device.output(0)).toContainText('out-A', POLL);
  await device.command('notebook:clear-all-cell-outputs');
  await expect.poll(() => notebook.saved(), POLL).toEqual(['']);
  const other = await Device.open(browser, notebook);
  // Longer than an idle page takes to read the queue again.
  await device.page.waitForTimeout(6000);

  for (const { output, note } of [device, other].map(d => ({
    output: d.output(0),
    note: d.note(0)
  }))) {
    await expect(output).not.toContainText('out-A');
    await expect(note).toHaveCount(0);
  }
  await Promise.all([device.close(), other.close()]);
});

test('a result that is not in the notebook can be seen and put there', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: mark('A') });
  const first = await Device.open(browser, notebook);
  await first.runAll();
  await expect(first.output(0)).toContainText('out-A', POLL);
  await first.command('notebook:clear-all-cell-outputs');
  await expect.poll(() => notebook.saved(), POLL).toEqual(['']);
  // As if the server could not write into the notebook: it does not name the run.
  const other = await Device.open(browser, notebook);
  const name = (value?: string): Promise<string> =>
    other.page.evaluate(run => {
      const { sharedModel } = (window as any).jupyterapp.shell.currentWidget
        .content.model;
      const key = `jupyterlab_run_queue:${sharedModel.cells[0].getId()}`;
      if (run !== undefined) {
        sharedModel.setState(key, run);
      }
      return sharedModel.getState(key);
    }, value);
  await expect.poll(async () => typeof (await name()), POLL).toBe('string');
  const run = await name();
  await name('');
  await first.close();
  let expired = true;
  const device = await Device.open(browser, notebook, page =>
    page.route(/\/documents\/[^/]+\/results/, async route => {
      if (/results\/./.test(route.request().url()) && expired) {
        return route.fulfill({
          status: 410,
          json: { reason: 'result_expired', message: '', cause: 'too_old' }
        });
      }
      const response = await route.fetch();
      const text = (await response.text()).replace(
        /"document_updated": true/g,
        '"document_updated": false'
      );
      return route.fulfill({ response, body: text });
    })
  );
  await expect(device.note(0)).toContainText('kept on the server', POLL);
  await device.note(0).getByRole('button').click();
  const dialog = device.page.locator('.jp-Dialog');
  await expect(dialog).toContainText('results are kept is over');
  await dialog.locator('.jp-mod-accept').click();
  expired = false;
  await device.note(0).getByRole('button').click();
  await expect(dialog).toContainText('out-A');
  await dialog.getByRole('button', { name: 'Put in the cell' }).click();

  await expect(device.output(0)).toContainText('out-A');
  await expect(device.prompt(0)).toHaveText('[1]:');
  await expect(device.note(0)).toHaveCount(0);
  await expect.poll(() => notebook.saved(), POLL).toEqual(['out-A\n']);
  expect(await notebook.ran()).toBe('A');
  // The other pages are told whose they are.
  await expect.poll(() => name(), POLL).toBe(run);
  await Promise.all([device.close(), other.close()]);
});

test('a display is updated in every cell that shows it, and in the file', async ({
  browser,
  notebook
}) => {
  await notebook.create({
    A: "h = display('first', display_id='d')",
    B: "display('first', display_id='d')\nprint('mine')",
    C: "print('other')",
    D: "from IPython.display import update_display\nupdate_display('second', display_id='d')"
  });
  const [first, second] = [
    await Device.open(browser, notebook),
    await Device.open(browser, notebook)
  ];
  await first.runAll();
  for (const device of [first, second]) {
    for (const index of [0, 1]) {
      await expect(device.output(index)).toContainText("'second'", POLL);
      await expect(device.output(index)).not.toContainText('first');
    }
    // In the order they came.
    await expect(device.output(1)).toHaveText(/'second'\s*mine\s*$/);
    await expect(device.output(2)).toHaveText(/^\s*other\s*$/);
    await expect(device.output(3)).toHaveText(/^\s*$/);
  }
  await expect
    .poll(
      async () =>
        (await notebook.cells()).map(cell =>
          cell.outputs.map((o: any) =>
            [o.data?.['text/plain'] ?? o.text].flat().join('')
          )
        ),
      POLL
    )
    .toEqual([["'second'"], ["'second'", 'mine\n'], ['other\n'], []]);
  await Promise.all([first.close(), second.close()]);
});
