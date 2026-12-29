import {
  APIRequestContext,
  Browser,
  BrowserContext,
  expect,
  Page
} from '@playwright/test';

/** How the pages log in: `token`, `password`, or not at all. */
const AUTH = process.env.JUPYTER_UI_TEST_AUTH;

/** A cell that leaves a mark in a file, and prints its name. */
export const mark = (name: string): string =>
  `with open('ran', 'a') as f: _ = f.write('${name}')\nprint('out-${name}')`;

/** The same, then waits for the file `go`. */
export const gate = (name: string): string =>
  `${mark(name)}\nimport os, time\n_end = time.time() + 60\n` +
  "while not os.path.exists('go') and time.time() < _end: time.sleep(0.05)\n" +
  `print('end-${name}')`;

/**
 * A notebook in a folder of its own on the test server.
 *
 * What ran is read from the file the cells write, not from what a page shows.
 */
export class TestNotebook {
  readonly path: string;

  constructor(
    private readonly request: APIRequestContext,
    readonly folder = `t-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    name = 'test.ipynb'
  ) {
    this.path = `${folder}/${name}`;
  }

  /** Cells by their id: their code, and more of them if needed. */
  async create(
    cells: Record<string, string | object>,
    kernel = 'python3'
  ): Promise<void> {
    await this.put(this.folder, { type: 'directory' });
    await this.put(this.path, {
      type: 'notebook',
      format: 'json',
      content: {
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { name: kernel, display_name: kernel }
        },
        cells: Object.entries(cells).map(([id, cell]) => ({
          id,
          cell_type: 'code',
          metadata: {},
          outputs: [],
          execution_count: null,
          ...(typeof cell === 'string' ? { source: cell } : cell)
        }))
      }
    });
  }

  /** Let the cell that waits go on. */
  async release(file = 'go'): Promise<void> {
    await this.put(`${this.folder}/${file}`, {
      type: 'file',
      format: 'text',
      content: 'go'
    });
  }

  /** Another notebook in the same folder, on the same kernel. */
  async another(cells: Record<string, string | object>): Promise<TestNotebook> {
    const other = new TestNotebook(this.request, this.folder, 'other.ipynb');
    await other.create(cells);
    const { kernel } = await this.session();
    const response = await this.request.post('/api/sessions', {
      data: {
        path: other.path,
        name: 'other.ipynb',
        type: 'notebook',
        kernel: { id: kernel.id }
      }
    });
    expect(response.ok()).toBe(true);
    return other;
  }

  /** A copy of it in the same folder, as the file browser makes one. */
  async copy(): Promise<TestNotebook> {
    const response = await this.request.post(`/api/contents/${this.folder}`, {
      data: { copy_from: this.path }
    });
    expect(response.ok()).toBe(true);
    const { name } = await response.json();
    return new TestNotebook(this.request, this.folder, name);
  }

  /** The marks, in the order the cells ran. */
  async ran(): Promise<string> {
    const response = await this.request.get(
      `/api/contents/${this.folder}/ran?type=file&format=text&t=${Date.now()}`
    );
    return response.ok() ? (await response.json()).content : '';
  }

  /** The cells in the file. */
  async cells(): Promise<any[]> {
    for (;;) {
      const response = await this.request.get(`/api/contents/${this.path}`);
      if (response.ok()) {
        return (await response.json()).content.cells;
      }
      expect(response.status()).not.toBe(404);
      // Jupyter writes the file in place: it was read halfway.
    }
  }

  /** The text of the outputs of each cell in the file. */
  async saved(): Promise<string[]> {
    return (await this.cells()).map((cell: any) =>
      cell.outputs.map((output: any) => [output.text].flat().join('')).join('')
    );
  }

  /** Its session on the server, undefined without a kernel. */
  async session(): Promise<any> {
    return (await this.sessions())[0];
  }

  /** Close the kernels of the notebooks in its folder. */
  async dispose(): Promise<void> {
    for (const { id } of await this.sessions()) {
      await this.request.delete(`/api/sessions/${id}`);
    }
  }

  private async sessions(): Promise<any[]> {
    const sessions = await (await this.request.get('/api/sessions')).json();
    return sessions.filter((session: any) =>
      session.path.startsWith(`${this.folder}/`)
    );
  }

  private async put(path: string, data: object): Promise<void> {
    const response = await this.request.put(`/api/contents/${path}`, { data });
    expect(response.ok()).toBe(true);
  }
}

/** A browser of its own: another device, for the server. */
export class Device {
  private sockets: {
    close: (how?: { code: number; reason?: string }) => Promise<void>;
  }[] = [];
  private offline = false;

  private constructor(
    readonly context: BrowserContext,
    readonly page: Page
  ) {}

  static async open(
    browser: Browser,
    notebook: TestNotebook,
    before?: (page: Page) => Promise<void>
  ): Promise<Device> {
    // Nothing in common with the other devices: neither cookies nor headers.
    const context = await browser.newContext({ extraHTTPHeaders: {} });
    const page = await context.newPage();
    const device = new Device(context, page);
    await page.routeWebSocket(/\/api\//, socket => {
      if (device.offline) {
        void socket.close({ code: 1011 });
        return;
      }
      device.sockets.push(socket);
      socket.connectToServer();
    });
    await before?.(page);
    let query = '';
    if (AUTH) {
      expect((await page.request.get('/api/contents')).status()).toBe(403);
    }
    if (AUTH === 'token') {
      query = '?token=ui-test-token';
    } else if (AUTH === 'password') {
      await page.goto('/login');
      await page
        .locator('input[type=password]')
        .first()
        .fill('ui-test-password');
      await page.keyboard.press('Enter');
      await page.waitForURL(url => !url.pathname.startsWith('/login'));
    }
    await page.goto(
      `/lab/workspaces/${notebook.folder}-${Date.now()}/tree/${notebook.path}${query}`
    );
    await page.locator('.jp-Notebook .jp-CodeCell').first().waitFor();
    await page.waitForFunction(() => {
      const panel = (window as any).jupyterapp?.shell?.currentWidget;
      const status = panel?.sessionContext?.session?.kernel?.status;
      // Busy, when it runs what another page asked for.
      return status === 'idle' || status === 'busy';
    });
    return device;
  }

  /** Run every cell, without waiting for them. */
  async runAll(): Promise<void> {
    await this.command('notebook:run-all-cells');
  }

  /** Start a command, without waiting for what it does. */
  async command(id: string): Promise<void> {
    await this.page.evaluate(command => {
      void (window as any).jupyterapp.commands.execute(command);
    }, id);
  }

  /** Select the cells of a range, ready for the keys of the notebook. */
  async select(first: number, last = first): Promise<void> {
    await this.page.evaluate(
      ([from, to]) => {
        const notebook = (window as any).jupyterapp.shell.currentWidget.content;
        notebook.deselectAll();
        notebook.activeCellIndex = from;
        if (to !== from) {
          notebook.extendContiguousSelectionTo(to);
        }
        notebook.mode = 'command';
        notebook.node.focus();
      },
      [first, last]
    );
  }

  async setSource(index: number, source: string): Promise<void> {
    await this.page.evaluate(
      ([i, text]) => {
        const { content } = (window as any).jupyterapp.shell.currentWidget;
        content.widgets[i as number].model.sharedModel.setSource(text);
      },
      [index, source]
    );
  }

  cell(index: number) {
    return this.page.locator('.jp-Notebook .jp-CodeCell').nth(index);
  }

  /** The outputs of a cell. */
  output(index: number) {
    return this.cell(index).locator('.jp-Cell-outputArea');
  }

  /** What the run queue says of a cell. */
  status(index: number) {
    return this.cell(index).locator('.jp-RunQueue-status');
  }

  note(index: number) {
    return this.cell(index).locator('.jp-RunQueue-note');
  }

  prompt(index: number) {
    return this.cell(index).locator('.jp-InputPrompt');
  }

  /** The panel with the run queue, once it is shown. */
  get panel() {
    return this.page.locator('#jp-run-queue-panel');
  }

  /** The lines of the panel, one for each request. */
  get rows() {
    return this.panel.locator('ol > li');
  }

  async openPanel(): Promise<void> {
    await this.command('run-queue:show');
    await expect(this.panel).toBeVisible();
  }

  /** Put the cursor at the end of a cell, to type there. */
  async edit(index: number): Promise<void> {
    await this.cell(index).locator('.cm-content').click();
    await this.page.keyboard.press('Control+End');
  }

  /** The box where an input is typed. */
  input(index: number) {
    return this.cell(index).locator(
      '.jp-OutputArea-stdin-item:not(.jp-OutputArea-stdin-hiding) input'
    );
  }

  /** The server closes every connection with this code. */
  async closeSockets(code: number, reason: string): Promise<void> {
    await Promise.all(
      this.sockets.splice(0).map(s => s.close({ code, reason }))
    );
  }

  /** The network goes: requests fail and the sockets are closed. */
  async disconnect(): Promise<void> {
    this.offline = true;
    await this.context.setOffline(true);
    await Promise.all(this.sockets.splice(0).map(s => s.close()));
  }

  async reconnect(): Promise<void> {
    this.offline = false;
    await this.context.setOffline(false);
  }

  async close(): Promise<void> {
    // A test may still be answering a request in place of the server.
    await this.page.unrouteAll({ behavior: 'ignoreErrors' });
    await this.context.close();
  }
}
