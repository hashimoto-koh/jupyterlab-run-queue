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

const CELLS = { A: gate('A'), B: mark('B'), C: mark('C') };
const OUTPUTS = ['out-A\nend-A\n', 'out-B\n', 'out-C\n'];
const POLL = { timeout: 20_000 };
const BATCHES = /\/api\/run-queue\/v1\/kernels\/[^/]+\/batches(\?|$)/;

test('the cells run with no page open, and another device shows them', async ({
  browser,
  notebook,
  request
}) => {
  await notebook.create(CELLS);
  const first = await Device.open(browser, notebook);
  await first.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  // The three are accepted before the page goes.
  const kernel = async () =>
    (await (await request.get('/api/sessions')).json()).find(
      (session: any) => session.path === notebook.path
    ).kernel;
  await first.close();
  await expect.poll(async () => (await kernel()).connections, POLL).toBe(0);
  expect(await notebook.ran()).toBe('A');

  await notebook.release();

  await expect.poll(() => notebook.ran(), POLL).toBe('ABC');
  await expect.poll(() => notebook.saved(), POLL).toEqual(OUTPUTS);
  const second = await Device.open(browser, notebook);
  for (const [index, name] of ['A', 'B', 'C'].entries()) {
    await expect(second.output(index)).toContainText(`out-${name}`);
  }
  expect(await notebook.ran()).toBe('ABC');
  await second.close();
});

test('a page that lost the network shows what happened meanwhile', async ({
  browser,
  notebook
}) => {
  await notebook.create(CELLS);
  const device = await Device.open(browser, notebook);
  const other = await Device.open(browser, notebook);
  await device.runAll();
  await expect(other.output(0)).toContainText('out-A');
  await expect.poll(() => notebook.ran(), POLL).toBe('A');

  await device.disconnect();
  await notebook.release();
  await expect(other.output(2)).toContainText('out-C');
  await expect(device.output(2)).not.toContainText('out-C');
  await device.reconnect();

  await expect(device.output(2)).toContainText('out-C', { timeout: 40_000 });
  await expect(device.output(0)).toContainText('end-A');
  expect(await notebook.ran()).toBe('ABC');
  await Promise.all([device.close(), other.close()]);
});

test('a cell that ran again meanwhile shows its outputs, once', async ({
  browser,
  notebook
}) => {
  // What was printed before goes, and the new text comes, in one change.
  const again =
    'import os\nn = int(open("n").read()) + 1 if os.path.exists("n") else 1\n' +
    'with open("n", "w") as f: _ = f.write(str(n))\nprint(f"run-{n}")';
  await notebook.create({ A: again });
  const device = await Device.open(browser, notebook);
  const other = await Device.open(browser, notebook);
  await device.runAll();
  await expect(device.output(0)).toHaveText('run-1', POLL);
  await expect(other.output(0)).toHaveText('run-1', POLL);

  await device.disconnect();
  await other.runAll();
  await expect(other.output(0)).toHaveText('run-2', POLL);
  await expect(device.output(0)).toHaveText('run-1');
  await device.reconnect();

  await expect(device.output(0)).toHaveText('run-2', { timeout: 40_000 });
  // The page that is back writes nothing in the notebook on its own.
  await device.page.waitForTimeout(2000);
  await expect(device.output(0)).toHaveText('run-2');
  await expect(other.output(0)).toHaveText('run-2');
  await expect.poll(() => notebook.saved(), POLL).toEqual(['run-2\n']);
  await Promise.all([device.close(), other.close()]);
});

test('a lost answer does not run the cell twice', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: mark('A') });
  const sent: string[] = [];
  const device = await Device.open(browser, notebook, page =>
    page.route(BATCHES, async route => {
      sent.push(route.request().postDataJSON().batch_id);
      if (sent.length > 1) {
        return route.continue();
      }
      // The server takes it; the page does not know.
      await route.fetch();
      await route.abort('connectionreset');
    })
  );
  await device.runAll();

  await expect(device.output(0)).toContainText('out-A');
  await expect.poll(() => notebook.saved(), POLL).toEqual(['out-A\n']);
  // It is sent again, and the server knows it.
  await expect.poll(() => sent.length, POLL).toBe(2);
  expect(sent[1]).toBe(sent[0]);
  await expect(device.status(0)).toHaveText('');
  expect(await notebook.ran()).toBe('A');
  await device.close();
});

test('the outputs do not wait for a slow answer', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: mark('A') });
  let answer = (): void => undefined;
  const held = new Promise<void>(resolve => (answer = resolve));
  const device = await Device.open(browser, notebook, page =>
    page.route(BATCHES, async route => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    })
  );
  const other = await Device.open(browser, notebook);
  await device.runAll();

  await expect(device.output(0)).toContainText('out-A');
  await expect(other.output(0)).toContainText('out-A');
  answer();
  await expect
    .poll(
      () =>
        device.page.evaluate(
          () =>
            (window as any).jupyterapp.shell.currentWidget.content.widgets[0]
              .model.executionState
        ),
      POLL
    )
    .toBe('idle');
  expect(await notebook.ran()).toBe('A');
  await Promise.all([device.close(), other.close()]);
});
