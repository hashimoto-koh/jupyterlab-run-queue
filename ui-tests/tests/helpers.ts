import {
  APIRequestContext,
  Browser,
  BrowserContext,
  expect,
  Page
} from '@playwright/test';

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
  readonly folder = `t-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  readonly path = `${this.folder}/test.ipynb`;

  constructor(private readonly request: APIRequestContext) {}

  async create(cells: Record<string, string>): Promise<void> {
    await this.put(this.folder, { type: 'directory' });
    await this.put(this.path, {
      type: 'notebook',
      format: 'json',
      content: {
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { name: 'python3', display_name: 'Python 3 (ipykernel)' }
        },
        cells: Object.entries(cells).map(([id, source]) => ({
          id,
          source,
          cell_type: 'code',
          metadata: {},
          outputs: [],
          execution_count: null
        }))
      }
    });
  }

  /** Let the cell that waits go on. */
  async release(): Promise<void> {
    await this.put(`${this.folder}/go`, {
      type: 'file',
      format: 'text',
      content: 'go'
    });
  }

  /** The marks, in the order the cells ran. */
  async ran(): Promise<string> {
    const response = await this.request.get(
      `/api/contents/${this.folder}/ran?type=file&format=text&t=${Date.now()}`
    );
    return response.ok() ? (await response.json()).content : '';
  }

  /** The text of the outputs of each cell in the file. */
  async saved(): Promise<string[]> {
    const response = await this.request.get(`/api/contents/${this.path}`);
    const { content } = await response.json();
    return content.cells.map((cell: any) =>
      cell.outputs.map((output: any) => [output.text].flat().join('')).join('')
    );
  }

  /** Close its kernel. */
  async dispose(): Promise<void> {
    const sessions = await (await this.request.get('/api/sessions')).json();
    for (const session of sessions) {
      if (session.path === this.path) {
        await this.request.delete(`/api/sessions/${session.id}`);
      }
    }
  }

  private async put(path: string, data: object): Promise<void> {
    const response = await this.request.put(`/api/contents/${path}`, { data });
    expect(response.ok()).toBe(true);
  }
}

/** A browser of its own: another device, for the server. */
export class Device {
  private sockets: { close: () => Promise<void> }[] = [];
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
    const context = await browser.newContext();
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
    await page.goto(
      `/lab/workspaces/${notebook.folder}-${Date.now()}/tree/${notebook.path}`
    );
    await page.locator('.jp-Notebook .jp-CodeCell').first().waitFor();
    await page.waitForFunction(() => {
      const panel = (window as any).jupyterapp?.shell?.currentWidget;
      return panel?.sessionContext?.session?.kernel?.status === 'idle';
    });
    return device;
  }

  /** Run every cell, without waiting for them. */
  async runAll(): Promise<void> {
    await this.page.evaluate(() => {
      void (window as any).jupyterapp.commands.execute(
        'notebook:run-all-cells'
      );
    });
  }

  /** The text of the outputs of a cell. */
  output(index: number) {
    return this.page
      .locator('.jp-Notebook .jp-CodeCell')
      .nth(index)
      .locator('.jp-Cell-outputArea');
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
    await this.context.close();
  }
}
