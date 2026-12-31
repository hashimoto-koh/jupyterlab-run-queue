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

const POLL = { timeout: 15000 };
const status = (device: Device) =>
  device.page.locator('.jp-RunQueue-save [role="status"]');

test('the notebook names the server save policy', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: '1 + 1' });
  const device = await Device.open(browser, notebook);
  if (process.env.JUPYTER_UI_TEST_DRAFTS) {
    await expect(status(device)).toHaveText(/Manual save/, POLL);
  } else {
    await expect(status(device)).toHaveText('Server autosave', POLL);
  }
  await expect(status(device)).toBeVisible();
  await device.close();
});

test('saving preferences take effect only after restarting the server', async ({
  browser,
  notebook
}) => {
  await notebook.create({ A: '1 + 1' });
  const device = await Device.open(browser, notebook);
  const { page } = device;
  const manual = !!process.env.JUPYTER_UI_TEST_DRAFTS;
  const current = manual ? 'Manual save' : 'Server autosave';
  const next = manual ? 'Server autosave' : 'Manual save';
  await expect(status(device)).toHaveText(current, POLL);
  await page.evaluate(async () => {
    const app = (window as any).jupyterapp;
    await app.restored;
    void app.commands.execute('settingeditor:open', {
      query: 'JupyterLab Run Queue'
    });
  });
  const select = page.locator('select[id$="_saveMode"]');
  const notice = page.getByText(
    `Run Queue is using ${current}. Restart Jupyter Server to apply ${next}.`
  );
  const choose = async (label: string) => {
    const saved = page.waitForResponse(
      r =>
        r.url().includes('/api/settings/jupyterlab-run-queue') &&
        r.request().method() === 'PUT'
    );
    await select.selectOption({ label });
    expect((await saved).ok()).toBe(true);
  };
  await choose(next);
  await expect(notice).toBeVisible();
  await expect(status(device)).toHaveText(current);
  await choose('Use server setting');
  await expect(notice).toBeHidden();
  await device.close();
});

test.describe('shared recovery drafts', () => {
  test.skip(
    !process.env.JUPYTER_UI_TEST_DRAFTS,
    'Needs the manual save policy'
  );

  test('Save clears the dot even if another extension reordered the tab classes', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: 'original' });
    const device = await Device.open(browser, notebook);
    await expect(status(device)).toHaveText(/Manual save/, POLL);
    const tab = device.page.locator('.lm-TabBar-tab', {
      hasText: 'test.ipynb'
    });
    await device.setSource(0, 'edited');
    await expect(tab).toHaveClass(/\bjp-mod-dirty\b/);
    // Tab extensions can trim the leading whitespace while the tab is inactive.
    await device.page.evaluate(() => {
      const title = (window as any).jupyterapp.shell.currentWidget.title;
      const classes = title.className.split(/\s+/).filter(Boolean);
      title.className = [
        'jp-mod-dirty',
        ...classes.filter((name: string) => name !== 'jp-mod-dirty'),
        'other-tab-decoration'
      ].join(' ');
    });
    await device.command('docmanager:save');
    await expect
      .poll(async () => (await notebook.cells())[0].source, POLL)
      .toBe('edited');
    await expect(status(device)).toHaveText('Manual save', POLL);
    await expect(tab).not.toHaveClass(/\bjp-mod-dirty\b/);
    await expect(tab).toHaveClass(/\bother-tab-decoration\b/);
    await device.setSource(0, 'another edit');
    await expect(tab).toHaveClass(/\bjp-mod-dirty\b/);
    await device.close();
  });

  test('results survive closing every page without updating the file', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: gate('A'), B: 'pass' });
    const first = await Device.open(browser, notebook);
    await expect(status(first)).toHaveText(/Manual save/, POLL);
    await first.setSource(1, mark('B'));
    await first.runAll();
    await expect(first.status(1)).toHaveText('Queued', POLL);
    await expect.poll(() => notebook.ran(), POLL).toBe('A');
    await first.close();
    await notebook.release();
    await expect.poll(() => notebook.ran(), POLL).toBe('AB');
    const second = await Device.open(browser, notebook);
    await expect(second.output(1)).toContainText('out-B', POLL);
    await expect(status(second)).toHaveText('Draft · Manual save', POLL);
    expect((await notebook.cells())[1].source).toBe('pass');
    expect(await notebook.saved()).toEqual(['', '']);
    await second.command('docmanager:save');
    await expect
      .poll(async () => (await notebook.saved())[1], POLL)
      .toContain('out-B');
    await expect(status(second)).toHaveText('Manual save', POLL);
    await second.close();
  });

  test('closing a tab keeps its draft with either JupyterLab autosave setting', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: 'original' });
    for (const enabled of [false, true]) {
      const first = await Device.open(browser, notebook);
      await expect(status(first)).toHaveText(/Manual save/, POLL);
      await first.page.evaluate(async enabled => {
        const commands = (window as any).jupyterapp.commands;
        const name = 'docmanager:toggle-autosave';
        if (commands.isToggled(name) !== enabled) {
          await commands.execute(name);
        }
      }, enabled);
      await first.page.waitForFunction(
        expected =>
          (window as any).jupyterapp.commands.isToggled(
            'docmanager:toggle-autosave'
          ) === expected,
        enabled
      );
      await first.setSource(0, 'edited-' + enabled);
      await expect(status(first)).toHaveText('Draft · Manual save', POLL);
      await first.page.evaluate(() =>
        (window as any).jupyterapp.shell.currentWidget.close()
      );
      await first.page
        .getByRole('button', { name: 'Keep draft and close' })
        .click({ timeout: 5000 });
      await expect(first.page.locator('.jp-NotebookPanel')).toHaveCount(
        0,
        POLL
      );
      await first.close();
      const second = await Device.open(browser, notebook);
      await expect(second.cell(0)).toContainText('edited-' + enabled);
      expect((await notebook.cells())[0].source).toBe('original');
      await second.close();
    }
  });

  test('Save All publishes shared edits and discard restores the file', async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: 'original' });
    const first = await Device.open(browser, notebook);
    const second = await Device.open(browser, notebook);
    await first.setSource(0, 'changed');
    await expect(status(second)).toHaveText('Draft · Manual save', POLL);
    expect((await notebook.cells())[0].source).toBe('original');
    await second.command('docmanager:save-all');
    await expect
      .poll(async () => (await notebook.cells())[0].source, POLL)
      .toBe('changed');
    await expect(status(first)).toHaveText('Manual save', POLL);
    await second.close();
    await first.setSource(0, 'temporary');
    await expect(status(first)).toHaveText('Draft · Manual save', POLL);
    await first.page.getByRole('button', { name: 'Discard draft…' }).click();
    await first.page
      .locator('.jp-Dialog')
      .getByText('Discard draft', { exact: true })
      .click();
    await expect(first.cell(0)).toContainText('changed', POLL);
    await expect(status(first)).toHaveText('Manual save', POLL);
    await first.close();
  });

  test('Save As preserves the shared draft when a checkpoint changes the file', async ({
    browser,
    notebook,
    request
  }) => {
    await notebook.create({ A: 'initial' });
    const api = '/api/contents/' + notebook.path;
    const checkpoint = await request.post(api + '/checkpoints');
    expect(checkpoint.ok()).toBe(true);
    const device = await Device.open(browser, notebook);
    await expect(status(device)).toHaveText(/Manual save/, POLL);
    await device.setSource(0, 'saved');
    await device.command('docmanager:save-all');
    await expect
      .poll(async () => (await notebook.cells())[0].source, POLL)
      .toBe('saved');
    await device.setSource(0, 'draft');
    await expect(status(device)).toHaveText('Draft · Manual save', POLL);
    const restored = await request.post(
      api + '/checkpoints/' + (await checkpoint.json()).id
    );
    expect(restored.ok()).toBe(true);
    await expect(status(device)).toHaveText('File changed · Draft kept', POLL);
    await expect(device.cell(0)).toContainText('draft');
    const copy = new TestNotebook(request, notebook.folder, 'copy.ipynb');
    await device.command('docmanager:save-as');
    await device.page.locator('.jp-Dialog input').fill(copy.path);
    const written = device.page.waitForResponse(
      r =>
        new URL(r.url()).pathname.endsWith('/api/contents/' + copy.path) &&
        r.request().method() === 'PUT'
    );
    await device.page.locator('.jp-Dialog button.jp-mod-accept').click();
    expect((await written).ok()).toBe(true);
    expect((await copy.cells())[0].source).toBe('draft');
    expect((await notebook.cells())[0].source).toBe('initial');
    await device.close();
  });
});
