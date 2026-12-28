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
const old = (source: string) => ({
  source,
  execution_count: 7,
  outputs: [{ output_type: 'stream', name: 'stdout', text: 'old\n' }]
});

// The history of a Loro room.
const inLoro =
  process.env.JUPYTERLAB_RUN_QUEUE_COLLABORATION_BACKEND === 'yjs'
    ? test.skip
    : test;

const stars = (device: Device) =>
  device.page.locator('.jp-InputPrompt', { hasText: '*' });
const marks = (device: Device) => device.page.locator('.jp-RunQueue-cell');

test('what is removed and what fails with no page open shows so later', async ({
  browser,
  notebook,
  request
}) => {
  const a = gate('A');
  await notebook.create({
    A: a,
    B: old(mark('B')),
    C: `${mark('C')}\n1/0`,
    D: old(mark('D'))
  });
  const first = await Device.open(browser, notebook);
  await first.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  await expect(first.status(3)).toHaveText('Queued');
  await first.setSource(0, 'edited = 1');
  const kernel = (await notebook.session()).kernel.id;
  const document = await first.page.evaluate(() =>
    (
      window as any
    ).jupyterapp.shell.currentWidget.content.model.sharedModel.getState(
      'document_id'
    )
  );
  const url = `/api/run-queue/v1/kernels/${kernel}`;
  const queue = await (
    await request.get(`${url}/queue?document_id=${document}`)
  ).json();
  const [, b] = queue.requests;
  expect(b.cell_id).toBe('B');
  const removed = await request.delete(
    `${url}/queued/${b.request_id}?document_id=${document}&generation=${queue.generation}`
  );
  expect(removed.ok()).toBe(true);
  await expect(first.status(1)).toHaveCount(1);
  await expect(first.status(1)).toHaveText('');
  await expect(first.note(0)).toHaveCount(1);
  await first.close();
  await expect
    .poll(async () => (await notebook.session()).kernel.connections, POLL)
    .toBe(0);

  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('AC');
  await expect
    .poll(async () => (await notebook.saved())[0], POLL)
    .toBe('out-A\nend-A\n');

  const second = await Device.open(browser, notebook);
  await expect(second.cell(0)).toContainText('edited = 1');
  await expect(second.note(0)).toContainText('code was changed', POLL);
  await expect(second.output(0)).toContainText('end-A');
  await expect(second.output(2)).toContainText('ZeroDivisionError');
  for (const index of [1, 3]) {
    await expect(second.prompt(index)).toHaveText('[7]:');
    await expect(second.output(index)).toContainText('old');
  }
  await expect(marks(second)).toHaveCount(0);
  await expect(stars(second)).toHaveCount(0);
  await expect(second.page.locator('.jp-Dialog')).toHaveCount(0);
  expect(await notebook.ran()).toBe('AC');
  await second.close();
});

test('an interrupt stops the cell and what waits, tagged or not', async ({
  browser,
  notebook
}) => {
  await notebook.create({
    A: { source: gate('A'), metadata: { tags: ['raises-exception'] } },
    B: old(mark('B'))
  });
  const device = await Device.open(browser, notebook);
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  await expect(device.status(1)).toHaveText('Queued');
  await device.command('notebook:interrupt-kernel');

  await expect(device.output(0)).toContainText('KeyboardInterrupt', POLL);
  await expect(marks(device)).toHaveCount(0, POLL);
  await expect(stars(device)).toHaveCount(0);
  await expect(device.prompt(1)).toHaveText('[7]:');
  await device.select(1);
  await device.page.keyboard.press('Shift+Enter');
  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  await device.close();
});

test('a kernel that is shut down leaves nothing waiting', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: gate('A'), B: old(mark('B')) });
  const device = await Device.open(browser, notebook);
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  await expect(device.status(1)).toHaveText('Queued');
  // The kernel sends what is printed a little later.
  await expect(device.output(0)).toContainText('out-A', POLL);
  await notebook.dispose();

  await expect(device.note(0)).toContainText('not known how', POLL);
  await expect(marks(device)).toHaveCount(0);
  await expect(stars(device)).toHaveCount(0, POLL);
  await expect(device.output(0)).toContainText('out-A');
  await expect(device.prompt(1)).toHaveText('[7]:');
  await device.close();
  // With another kernel.
  const other = await Device.open(browser, notebook);
  await expect(other.note(0)).toContainText('not known how', POLL);
  await other.select(1);
  await other.page.keyboard.press('Shift+Enter');
  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  await expect(other.output(1)).toContainText('out-B');
  await other.close();
});

test('cells that wait can be moved, and their notebook renamed', async ({
  browser,
  notebook,
  request
}) => {
  await notebook.create({
    A: gate('A'),
    B: old(mark('B')),
    C: mark('C'),
    D: mark('D')
  });
  const device = await Device.open(browser, notebook);
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  await expect(device.status(3)).toHaveText('Queued');
  await device.select(1);
  await device.command('notebook:move-cell-down');
  await expect(device.cell(2)).toContainText("'B'");
  for (const index of [1, 2, 3]) {
    await expect(device.status(index)).toHaveText('Queued');
  }
  await expect(device.prompt(2)).toHaveText('[7]:');
  // The one that runs goes; what it did has no place to show.
  await device.select(0);
  await device.command('notebook:delete-cell');
  await expect(device.page.locator('.jp-Notebook .jp-CodeCell')).toHaveCount(3);
  const renamed = `${notebook.folder}/renamed.ipynb`;
  const response = await request.patch(`/api/contents/${notebook.path}`, {
    data: { path: renamed }
  });
  expect(response.ok()).toBe(true);

  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('ABCD');
  await expect(device.output(1)).toContainText('out-B', POLL);
  await expect(marks(device)).toHaveCount(0);
  await expect
    .poll(async () => {
      const file = await request.get(`/api/contents/${renamed}`);
      return (await file.json()).content.cells.map((cell: any) =>
        cell.outputs.map((o: any) => [o.text].flat().join('')).join('')
      );
    }, POLL)
    .toEqual(['out-C\n', 'out-B\n', 'out-D\n']);
  expect((await request.get(`/api/contents/${notebook.path}`)).ok()).toBe(
    false
  );
  await device.close();
});

inLoro(
  'a page that was away follows after the history was cut',
  async ({ browser, notebook, request }) => {
    // Not the same image each time: it could be stored once.
    const image =
      'import base64, os\nfrom IPython.display import display\n' +
      "display({'image/png': base64.b64encode(os.urandom(600_000)).decode(), 'text/plain': 'image'}, raw=True)\n" +
      mark('A');
    await notebook.create({ A: image, B: 'before = 1' });
    const away = await Device.open(browser, notebook);
    const device = await Device.open(browser, notebook);
    await device.select(0);
    await device.page.keyboard.press('Control+Enter');
    await expect(away.output(0)).toContainText('out-A', POLL);
    await away.disconnect();
    await away.setSource(1, 'typed_offline = 1');
    for (let runs = 2; runs <= 8; runs++) {
      await device.page.keyboard.press('Control+Enter');
      await expect.poll(() => notebook.ran(), POLL).toBe('A'.repeat(runs));
      // Each is saved: that is when the history is looked at.
      await expect(device.prompt(0)).toHaveText(`[${runs}]:`);
      await device.page.waitForTimeout(700);
    }
    const room = await device.page.evaluate(() =>
      (
        window as any
      ).jupyterapp.shell.currentWidget.content.model.sharedModel.getState(
        'document_id'
      )
    );
    await expect
      .poll(async () => {
        const cuts = await request.get(
          `/api/contents/history-cuts?type=file&format=text&t=${Date.now()}`
        );
        return cuts.ok() ? (await cuts.json()).content : '';
      }, POLL)
      .toContain(room);
    await away.reconnect();

    await expect(away.prompt(0)).toHaveText('[8]:', { timeout: 40_000 });
    await expect(away.output(0)).toContainText('out-A');
    await expect(away.output(0).locator('img')).toHaveCount(1);
    await expect(device.cell(1)).toContainText('typed_offline = 1', POLL);
    await expect(away.cell(1)).toContainText('typed_offline = 1');
    await away.close();
    await device.close();
  }
);

inLoro(
  'a page that cannot follow any more offers to reload',
  async ({ browser, notebook }) => {
    await notebook.create({ A: mark('A') });
    const device = await Device.open(browser, notebook);
    await device.closeSockets(4003, 'The page is too old to catch up.');
    const notice = device.page
      .locator('.Toastify__toast')
      .filter({ hasText: /reload/i });
    await expect(notice).toBeVisible(POLL);
    await notice.getByRole('button', { name: /reload/i }).click();
    await expect(notice).toHaveCount(0, POLL);
    await device.page.locator('.jp-Notebook .jp-CodeCell').first().waitFor();
    await device.page.waitForFunction(
      () =>
        (window as any).jupyterapp?.shell?.currentWidget?.sessionContext
          ?.session?.kernel?.status === 'idle'
    );
    await device.runAll();
    await expect(device.output(0)).toContainText('out-A', POLL);
    await device.close();
  }
);
