import { expect, test as base } from '@playwright/test';
import { Device, gate, mark, TestNotebook } from './helpers';

/*
 * Who writes the outputs: the page in a notebook that is not shared, and nobody
 * but the server in one that is. Without a shared document no notebook is: `yjs` as the backend, and no `jupyter-collaboration`. The
 * environment variable says that the tests run so.
 */
const NOT_SHARED = !!process.env.JUPYTER_UI_TEST_NOT_SHARED;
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

  test('does not take the outputs of before a restart for new ones', async ({
    browser,
    notebook
  }) => {
    const code = 'import uuid; print("run", uuid.uuid4().hex)';
    await notebook.create({ A: code });
    const device = await Device.open(browser, notebook);
    await device.runAll();
    await expect(device.output(0)).toHaveText(/^\s*run \w+\s*$/, POLL);
    await expect(device.prompt(0)).toHaveText('[1]:');
    const text = async (page: Device): Promise<string> =>
      ((await page.output(0).textContent()) ?? '').trim();
    const old = await text(device);

    // The other page restarts the kernel, and runs the cell again.
    const other = await Device.open(browser, notebook);
    await other.page.evaluate(() =>
      (
        window as any
      ).jupyterapp.shell.currentWidget.sessionContext.session.kernel.restart()
    );
    await other.runAll();
    await expect.poll(() => text(other), POLL).toMatch(/^run \w+$/);
    await expect.poll(() => text(other), POLL).not.toBe(old);
    await expect(other.prompt(0)).toHaveText('[1]:');
    const last = await text(other);
    // The first page has them, or it says where they are.
    const says = async (): Promise<string> => {
      const note = (await device.note(0).count())
        ? await device.note(0).textContent()
        : '';
      return (await text(device)) === last ? 'has them' : (note ?? '');
    };
    await expect.poll(says, POLL).toMatch(/has them|kept on the server/);
    await device.page.waitForTimeout(3000);
    expect(await says()).toMatch(/has them|kept on the server/);
    await Promise.all([device.close(), other.close()]);
  });

  test('an answer that comes late does not bring back an older run', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: gate('A') });
    // The first answer about the running cell is held.
    let reached = false;
    let go = (): void => undefined;
    const held = new Promise<void>(resolve => (go = resolve));
    const device = await Device.open(browser, notebook, page =>
      page.route(/\/kernels\/[^/]+\/results\/.*outputs=all/, async route => {
        const response = await route.fetch();
        const text = await response.text();
        if (!reached && text.includes('out-A')) {
          reached = true;
          await held;
        }
        await route.fulfill({ response, body: text });
      })
    );
    await device.runAll();
    await expect.poll(() => reached, POLL).toBe(true);
    await notebook.release();
    await expect(device.output(0)).toHaveText(/^\s*out-A\s+end-A\s*$/, POLL);

    await device.setSource(0, gate('B').replace("'go'", "'go2'"));
    await device.runAll();
    await expect(device.output(0)).toHaveText(/^\s*out-B\s*$/, POLL);
    const answered = device.page.waitForResponse(/results\/.*outputs=all/);
    go();
    await answered;
    // The page takes it, and looks a few more times.
    await device.page.waitForTimeout(2000);
    await expect(device.output(0)).toHaveText(/^\s*out-B\s*$/);
    await notebook.release('go2');
    await expect(device.output(0)).toHaveText(/^\s*out-B\s+end-B\s*$/, POLL);
    await device.command('docmanager:save');
    await expect.poll(() => notebook.saved(), POLL).toEqual(['out-B\nend-B\n']);
    await device.close();
  });

  test('a cell keeps its outputs until the kernel has it', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: old(gate('A')) });
    // As if the server were still getting ready to send it.
    let sent = false;
    const device = await Device.open(browser, notebook, page =>
      page.route(/\/kernels\/[^/]+\/queue/, async route => {
        const response = await route.fetch();
        const body = await response.text();
        await route.fulfill({
          response,
          body: sent
            ? body
            : body.replace(/"delivered": true/g, '"delivered": false')
        });
      })
    );
    await device.runAll();
    await expect(device.status(0)).toHaveText('Running', POLL);
    await device.page.waitForTimeout(1500);
    await expect(device.output(0)).toHaveText(/^\s*out-A\s+and more\s*$/);
    await expect(device.prompt(0)).toHaveText('[7]:');
    sent = true;
    await expect(device.output(0)).toHaveText(/^\s*out-A\s*$/, POLL);
    await expect(device.prompt(0)).toHaveText('[*]:');
    await notebook.release();
    await expect(device.output(0)).toHaveText(/^\s*out-A\s+end-A\s*$/, POLL);
    await device.close();
  });

  test('outputs that are cleared do not come back', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: gate('A') });
    // Whether the result is asked for, and what it waits for.
    let reached = false;
    let go = (): void => undefined;
    let held = Promise.resolve();
    const device = await Device.open(browser, notebook, page =>
      page.route(/\/documents\/[^/]+\/results\/./, async route => {
        reached = true;
        await held;
        await route.continue();
      })
    );
    const clear = () => device.command('notebook:clear-all-cell-outputs');
    await device.runAll();
    await expect(device.output(0)).toHaveText(/^\s*out-A\s*$/, POLL);
    // While it runs: what it prints next still shows.
    await device.page.waitForTimeout(1500);
    await clear();
    await device.page.waitForTimeout(2500);
    await expect(device.output(0)).toHaveText('');
    await notebook.release();
    await expect(device.output(0)).toHaveText(/^\s*end-A\s*$/, POLL);
    await expect(device.prompt(0)).toHaveText('[1]:');

    // While the page gets the result.
    reached = false;
    held = new Promise<void>(resolve => (go = resolve));
    await device.runAll();
    await expect.poll(() => reached, POLL).toBe(true);
    await clear();
    const last = device.page.waitForResponse(/documents\/.*\/results\/./);
    go();
    await last;
    await device.page.waitForTimeout(1000);
    await expect(device.output(0)).toHaveText('');
    await expect(device.prompt(0)).toHaveText('[ ]:');
    await device.command('docmanager:save');
    await expect.poll(() => notebook.saved(), POLL).toEqual(['']);
    // It is offered instead.
    await expect(device.note(0)).toContainText('kept on the server');
    await device.close();
  });

  test('shows again what the code clears and prints like before', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: CLEARS });
    const device = await Device.open(browser, notebook);
    await device.runAll();
    await expect(device.output(0)).toHaveText(/^\s*same\s*$/, POLL);
    await device.page.waitForTimeout(1500);
    await device.command('notebook:clear-all-cell-outputs');
    await device.page.waitForTimeout(2500);
    await expect(device.output(0)).toHaveText('');
    await notebook.release();
    await expect(device.output(0)).toHaveText(/^\s*same\s*$/, POLL);
    await expect(device.prompt(0)).toHaveText('[1]:', POLL);
    await expect(device.output(0)).toHaveText(/^\s*same\s*$/);
    await device.close();
  });

  test('gets its result while the next run is being prepared', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: gate('A') });
    // As if the server never got to send the second one.
    const device = await Device.open(browser, notebook, page =>
      page.route(/\/kernels\/[^/]+\/queue/, async route => {
        const response = await route.fetch();
        const body = await response.json();
        const active = body.requests?.find((r: any) => r.state !== 'queued');
        if (active && active.seq > 1) {
          active.delivered = false;
        }
        await route.fulfill({ response, json: body });
      })
    );
    await device.runAll();
    await expect(device.output(0)).toHaveText(/^\s*out-A\s*$/, POLL);
    await device.setSource(0, gate('B').replace("'go'", "'go2'"));
    await device.runAll();
    await notebook.release();
    await expect.poll(() => notebook.ran(), POLL).toBe('AB');
    await expect(device.output(0)).toHaveText(/^\s*out-A\s+end-A\s*$/, POLL);
    await expect(device.prompt(0)).toHaveText('[1]:');
    await notebook.release('go2');
    await device.close();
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

const CLEARS = `import os, time
from IPython.display import clear_output
print('same')
while not os.path.exists('go'): time.sleep(0.1)
clear_output()
print('same')`;
const AGAIN = `import time
from IPython.display import clear_output
for _ in range(12):
    clear_output()
    print('same')
    time.sleep(0.3)`;

test.describe('a shared notebook', () => {
  test.skip(NOT_SHARED);

  for (const where of ['the page that ran it', 'another page']) {
    test(`does not bring back what is cleared on ${where}`, async ({
      browser,
      notebook
    }) => {
      await notebook.create({ A: gate('A') });
      const pages = [
        await Device.open(browser, notebook),
        await Device.open(browser, notebook)
      ];
      await pages[0].runAll();
      for (const page of pages) {
        await expect(page.output(0)).toHaveText(/^\s*out-A\s*$/, POLL);
      }
      // Another page may not have read yet that the cell runs.
      const clears = pages[where === 'another page' ? 1 : 0];
      await clears.command('notebook:clear-all-cell-outputs');
      // Longer than it takes to read it, and to find the outputs missing.
      await clears.page.waitForTimeout(9000);
      for (const page of pages) {
        await expect(page.output(0)).toHaveText('');
      }
      await notebook.release();
      for (const page of pages) {
        await expect(page.output(0)).toHaveText(/^\s*end-A\s*$/, POLL);
      }
      await clears.page.waitForTimeout(3000);
      await expect(clears.output(0)).toHaveText(/^\s*end-A\s*$/);
      await expect.poll(() => notebook.saved(), POLL).toEqual(['end-A\n']);
      await Promise.all(pages.map(page => page.close()));
    });
  }

  test('a page that the document does not reach says so, and writes nothing', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: mark('A') });
    // The page does not hear of the notebook any more.
    let deaf = false;
    const device = await Device.open(browser, notebook, page =>
      page.routeWebSocket(/ws\/notebook|collaboration\/room/, socket => {
        const server = socket.connectToServer();
        server.onMessage(message => deaf || socket.send(message));
      })
    );
    const other = await Device.open(browser, notebook);
    await device.runAll();
    await expect(device.output(0)).toHaveText(/^\s*out-A\s*$/, POLL);
    await expect(device.prompt(0)).toHaveText('[1]:', POLL);

    deaf = true;
    // The new kernel gives the cell the number that it has.
    await other.page.evaluate(async () => {
      const { sessionContext } = (window as any).jupyterapp.shell.currentWidget;
      await sessionContext.session.kernel.restart();
    });
    await other.setSource(0, mark('B'));
    await other.runAll();
    await expect(other.output(0)).toHaveText(/^\s*out-B\s*$/, POLL);
    await expect(other.prompt(0)).toHaveText('[1]:', POLL);
    await expect(device.note(0)).toContainText('did not come to this page', {
      timeout: 40_000
    });
    await expect(device.output(0)).toHaveText(/^\s*out-A\s*$/);
    await expect(other.note(0)).toHaveCount(0);

    await device.note(0).getByRole('button').click();
    const dialog = device.page.locator('.jp-Dialog');
    await expect(dialog).toContainText('out-B');
    await expect(dialog).toContainText('Reload the page');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect.poll(() => notebook.saved(), POLL).toEqual(['out-B\n']);

    deaf = false;
    await device.page.reload();
    await expect(device.output(0)).toHaveText(/^\s*out-B\s*$/, POLL);
    await expect(device.note(0)).toHaveCount(0);
    expect(await notebook.saved()).toEqual(['out-B\n']);
    await Promise.all([device.close(), other.close()]);
  });

  test('a cell keeps its outputs when no kernel is chosen for it', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: old(mark('A')) });
    const device = await Device.open(browser, notebook);
    const other = await Device.open(browser, notebook);
    await expect(device.prompt(0)).toHaveText('[7]:', POLL);
    await device.page.evaluate(async () => {
      const { sessionContext } = (window as any).jupyterapp.shell.currentWidget;
      // Then the user is asked for one at the next run.
      sessionContext.kernelPreference = {
        ...sessionContext.kernelPreference,
        autoStartDefault: false,
        shouldStart: false
      };
      await sessionContext.shutdown();
    });
    // Not `runAll`, which waits for the dialogs to be gone.
    void device.page.evaluate(
      () =>
        void (window as any).jupyterapp.commands.execute('notebook:run-cell')
    );
    const dialog = device.page.locator('.jp-Dialog');
    await expect(dialog).toContainText('Select Kernel', POLL);
    await dialog.getByRole('button', { name: 'No Kernel' }).click();
    await expect(dialog).toHaveCount(0);
    await device.page.waitForTimeout(2000);
    for (const { output, prompt } of [device, other].map(page => ({
      output: page.output(0),
      prompt: page.prompt(0)
    }))) {
      await expect(output).toContainText('out-A');
      await expect(prompt).toHaveText('[7]:');
    }
    expect(await notebook.ran()).toBe('');
    await Promise.all([device.close(), other.close()]);
  });

  test('shows the same output as often as it comes', async ({
    browser,
    notebook
  }) => {
    const show = "display({'text/plain': 'same'}, raw=True);";
    await notebook.create({ A: `${show} ${show}` });
    const device = await Device.open(browser, notebook);
    await device.runAll();
    await expect(device.output(0)).toHaveText(/^\s*same\s*same\s*$/, POLL);
    await expect
      .poll(async () => (await notebook.cells())[0].outputs.length, POLL)
      .toBe(2);
    await device.close();
  });

  test('keeps what the code clears and prints again', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: AGAIN });
    const device = await Device.open(browser, notebook);
    await device.runAll();
    await expect(device.prompt(0)).toHaveText(/^\[\d+\]:$/, POLL);
    await device.page.waitForTimeout(3000);
    await expect(device.output(0)).toHaveText(/^\s*same\s*$/);
    await expect.poll(() => notebook.saved(), POLL).toEqual(['same\n']);
    await device.close();
  });
});
