import { expect, test as base } from '@playwright/test';
import { Device, TestNotebook } from './helpers';

/*
 * The same on another kernel than ipykernel: IJulia, when the environment
 * variable names its kernel, such as `julia-1.11`.
 */
const KERNEL = process.env.JUPYTER_UI_TEST_JULIA ?? '';
// The first cells of a kernel are compiled.
const POLL = { timeout: 60_000 };

const test = base.extend<{ notebook: TestNotebook }>({
  notebook: async ({ request }, use) => {
    const notebook = new TestNotebook(request);
    await use(notebook);
    await notebook.release();
    await notebook.dispose();
  }
});
test.skip(!KERNEL);
test.setTimeout(180_000);

const mark = (name: string): string =>
  `open(io -> print(io, "${name}"), "ran", "a")\nprintln("out-${name}")`;
const gate = (name: string): string =>
  `${mark(name)}\nlet limit = time() + 90\n` +
  '  while !isfile("go") && time() < limit\n    sleep(0.05)\n  end\nend\n' +
  `println("end-${name}")`;
const old = (source: string) => ({
  source,
  execution_count: 7,
  outputs: [{ output_type: 'stream', name: 'stdout', text: 'old\n' }]
});
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('a cell is removed, and the others run without a page', async ({
  browser,
  notebook
}) => {
  await notebook.create(
    { A: gate('A'), B: old(mark('B')), C: mark('C') },
    KERNEL
  );
  const first = await Device.open(browser, notebook);
  await first.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  await first.openPanel();
  await first.panel.getByRole('button', { name: /^Remove Cell 2/ }).click();
  await expect(first.rows).toHaveCount(2);
  // An edit of the cell that runs is not what its outputs come from.
  await first.edit(0);
  await first.page.keyboard.type('\n# later');
  await expect(first.note(0)).toContainText('code was changed');
  await expect
    .poll(
      async () => [(await notebook.cells())[0].source].flat().join(''),
      POLL
    )
    .toContain('# later');
  await first.close();
  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('AC');
  // On the disk before a page opens it.
  await expect
    .poll(() => notebook.saved(), POLL)
    .toEqual(['out-A\nend-A\n', 'old\n', 'out-C\n']);
  expect((await notebook.cells()).map(cell => cell.execution_count)).toEqual([
    1, 7, 2
  ]);

  const second = await Device.open(browser, notebook);
  await second.openPanel();
  await expect(second.output(0)).toContainText('end-A');
  await expect(second.note(0)).toContainText('code was changed');
  await expect(second.prompt(1)).toHaveText('[7]:');
  await expect(second.rows).toHaveCount(0);
  await expect(second.page.locator('.jp-RunQueue-status')).toHaveCount(0);
  expect(await notebook.ran()).toBe('AC');
  await second.close();
});

test('a failure or an interrupt stops what waits', async ({
  browser,
  notebook
}) => {
  await notebook.create(
    {
      A: `${mark('A')}\nerror("tagged")`,
      B: `${mark('B')}\nsleep(1)\nerror("boom")`,
      C: old(mark('C'))
    },
    KERNEL
  );
  const device = await Device.open(browser, notebook);
  await device.page.evaluate(() => {
    const { content } = (window as any).jupyterapp.shell.currentWidget;
    content.widgets[0].model.setMetadata('tags', ['raises-exception']);
  });
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  await expect(device.output(1)).toContainText('boom', POLL);
  await expect(device.prompt(2)).toHaveText('[7]:');
  await expect(device.status(2)).toHaveText('');
  expect(await notebook.ran()).toBe('AB');

  await device.setSource(0, gate('D'));
  await device.setSource(1, mark('E'));
  await device.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('ABD');
  await expect(device.status(1)).toHaveText('Queued');
  await device.command('notebook:interrupt-kernel');
  await expect(device.output(0)).toContainText('InterruptException', POLL);
  await expect(device.page.locator('.jp-RunQueue-cell')).toHaveCount(0);
  expect(await notebook.ran()).toBe('ABD');
  // The kernel goes on.
  await device.select(2);
  await device.page.keyboard.press('Control+Enter');
  await expect(device.output(2)).toContainText('out-C', POLL);
  expect(await notebook.ran()).toBe('ABDC');
  await device.close();
});

test('outputs of every kind come while no page is open', async ({
  browser,
  notebook
}) => {
  await notebook.create(
    {
      A: gate('A'),
      B: 'for i in 1:5\n  print("\\r$(i)0%"); flush(stdout); sleep(0.05)\nend\nprintln()\nprintln(stderr, "warned")',
      C: `using Base64\ndisplay("image/png", base64decode("${PNG}"))\n6 * 7`,
      D: 'println("first")\nIJulia.clear_output(true)\nprintln("second")',
      E: `println("kept")\nIJulia.clear_output(true)\n${mark('E').split('\n')[0]}\nnothing`
    },
    KERNEL
  );
  const first = await Device.open(browser, notebook);
  await first.runAll();
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  await first.close();
  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('AE');
  const saved = async (): Promise<any> => {
    const [, b, c, d, e] = await notebook.cells();
    return {
      progress: b.outputs.map((o: any) => [o.name, [o.text].flat().join('')]),
      image: c.outputs.map((o: any) => Object.keys(o.data).sort()),
      cleared: d.outputs.map((o: any) => [o.text].flat().join('')),
      kept: e.outputs.map((o: any) => [o.text].flat().join('')),
      count: e.execution_count
    };
  };
  await expect.poll(saved, POLL).toEqual({
    progress: [
      ['stdout', '50%\n'],
      ['stderr', 'warned\n']
    ],
    image: [['image/png'], ['text/plain']],
    cleared: ['second\n'],
    kept: ['kept\n'],
    count: 5
  });
  const second = await Device.open(browser, notebook);
  await expect(second.output(2).locator('img')).toHaveCount(1);
  await expect(second.output(2)).toContainText('42');
  await expect(second.output(3)).toHaveText(/^\s*second\s*$/);
  await second.close();
});

test('an input waits for a page, and a restart ends what waits', async ({
  browser,
  notebook
}) => {
  await notebook.create(
    {
      A: `${mark('A')}\nname = readline()\nprintln(reverse(name))`,
      B: gate('B'),
      C: mark('C')
    },
    KERNEL
  );
  const first = await Device.open(browser, notebook);
  await first.runAll();
  await expect(first.input(0)).toBeVisible(POLL);
  await first.close();
  const second = await Device.open(browser, notebook);
  const third = await Device.open(browser, notebook);
  await expect(third.input(0)).toBeVisible(POLL);
  await second.input(0).fill('ailuJ');
  await second.input(0).press('Enter');
  await expect(third.output(0)).toContainText('Julia', POLL);
  await expect(third.input(0)).toHaveCount(0);
  await expect.poll(() => notebook.ran(), POLL).toBe('AB');
  await expect(third.status(2)).toHaveText('Queued');

  // From one page; the other one queues in the new kernel.
  await second.command('notebook:restart-kernel');
  await second.page.locator('.jp-Dialog .jp-mod-accept').click();
  await expect(third.status(2)).toHaveText('', POLL);
  await notebook.release();
  await third.select(2);
  await third.page.keyboard.press('Control+Enter');
  await expect(third.output(2)).toContainText('out-C', POLL);
  await expect(third.prompt(2)).toHaveText('[1]:');
  expect(await notebook.ran()).toBe('ABC');
  await Promise.all([second.close(), third.close()]);
});

for (const { command, ran } of [
  { command: 'notebook:restart-run-all', ran: 'AABC' },
  { command: 'notebook:restart-and-run-to-selected', ran: 'AAB' }
]) {
  test(`${command} runs in the new kernel only`, async ({
    browser,
    notebook
  }) => {
    await notebook.create({ A: gate('A'), B: mark('B'), C: mark('C') }, KERNEL);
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
    expect(await notebook.ran()).toBe(ran);
    await device.close();
  });
}

test('the keys run the cells in order, among text and empty ones', async ({
  browser,
  notebook
}) => {
  await notebook.create(
    {
      A: gate('A'),
      text: { cell_type: 'markdown', source: '# Title', outputs: undefined },
      empty: '',
      B: mark('B'),
      C: `${mark('C')}\n1 + 1;`,
      D: '"value"'
    },
    KERNEL
  );
  const device = await Device.open(browser, notebook);
  await device.select(0);
  for (let i = 0; i < 6; i++) {
    await device.page.keyboard.press('Shift+Enter');
  }
  await expect.poll(() => notebook.ran(), POLL).toBe('A');
  await notebook.release();
  await expect.poll(() => notebook.ran(), POLL).toBe('ABC');
  // Code cells only: A, the empty one, B, C and D.
  await expect(device.output(4)).toContainText('"value"', POLL);
  await expect(device.output(3)).toHaveText(/^\s*out-C\s*$/);
  await expect(device.prompt(1)).toHaveText('[ ]:');
  await expect(device.prompt(4)).toHaveText('[4]:');
  expect(await notebook.ran()).toBe('ABC');
  await device.close();
});
