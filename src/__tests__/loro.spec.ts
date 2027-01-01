/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { saveLabel } from '../loro/saveStatus';
import { correctLoroChanges } from '../loro/cellChanges';
import { followOutputUpdates } from '../loro/outputUpdates';
import { addUndoEvents } from '../loro/undoEvents';
import { LoroNotebookProvider } from '@datalayer/loro-sync/jupyter';
import { isLoroCell, LoroNotebook } from '@datalayer/nbmodel/jupyter';
import { NotebookModel as LoroModel } from '@datalayer/nbmodel';
import { Notification } from '@jupyterlab/apputils';
import { PageConfig } from '@jupyterlab/coreutils';
import { Signal } from '@lumino/signaling';
import { LoroDoc } from 'loro-crdt';
import { BACKEND_OPTION, collaborationBackend } from '../loro/backend';
import {
  LORO_CONTENT_PROVIDER_ID,
  LoroContentProvider
} from '../loro/contentProvider';
import {
  followAccess,
  LORO_REMOTE_CURSORS,
  loroNotebook,
  notifyClosed,
  notifySaveFailed,
  registerLoroCursors,
  registerSharedModelBinding,
  removeYjsNotebookPlugins,
  SHARED_MODEL_BINDING,
  sharedModelBinding,
  YJS_NOTEBOOK_PLUGINS
} from '../loro/plugins';

/*
 * The real modules pull in the whole JupyterLab UI, which Jest cannot load:
 * the tokens and the registry helpers are all these plugins take from them.
 */
jest.mock('@jupyterlab/notebook', () => ({
  INotebookTracker: { name: 'INotebookTracker' },
  INotebookWidgetFactory: { name: 'INotebookWidgetFactory' }
}));
jest.mock('@jupyterlab/codemirror', () => ({
  IEditorExtensionRegistry: { name: 'IEditorExtensionRegistry' },
  EditorExtensionRegistry: {
    createImmutableExtension: (extension: unknown) => ({ extension })
  },
  ybinding: (options: unknown) => ({ ybinding: options })
}));
jest.mock('@jupyterlab/apputils', () => ({
  Notification: { error: jest.fn() }
}));
jest.mock('@jupyterlab/services', () => ({
  ServerConnection: { makeRequest: jest.fn() }
}));

/*
 * The server's side of a room, without a network: the welcome, then the
 * snapshot and the version in answer to the sync request. Frames are one
 * type byte and a payload.
 */
const SYNC_REQUEST = 0x01;
const SYNC_SNAPSHOT = 0x02;
const SYNC_DONE = 0x04;
const WELCOME = 0x0a;

const frame = (
  type: number,
  payload: Uint8Array = new Uint8Array(0)
): Uint8Array => {
  const bytes = new Uint8Array(payload.length + 1);
  bytes[0] = type;
  bytes.set(payload, 1);
  return bytes;
};

const rooms = new Map<string, LoroDoc>();
const opened: string[] = [];
const sockets: RoomSocket[] = [];

function roomDoc(id: string): LoroDoc {
  let doc = rooms.get(id);
  if (!doc) {
    doc = new LoroDoc();
    const model = LoroModel.fromJSON(doc, {
      cells: Array.from(
        { length: id === 'big' ? 1000 : 2 },
        (_unused, index) => ({
          id: `c${index}`,
          cell_type: 'code' as const,
          source: `x = ${index}`,
          metadata: {},
          outputs: [],
          execution_count: null
        })
      )
    });
    model.setState('document_id', id);
    model.dispose();
    doc.commit();
    rooms.set(id, doc);
  }
  return doc;
}

class RoomSocket {
  binaryType = 'arraybuffer';
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent = 0;
  private readonly doc: LoroDoc;
  private readonly access: string;

  constructor(url: string) {
    opened.push(url);
    sockets.push(this);
    const { pathname, searchParams } = new URL(url);
    this.doc = roomDoc(decodeURIComponent(pathname.split('/').pop()!));
    this.access = searchParams.get('token') === 'reader' ? 'view' : 'update';
    setTimeout(() => {
      this.readyState = 1;
      // The first frame of a connection, before any answer.
      this.answer(
        frame(
          WELCOME,
          new TextEncoder().encode(
            JSON.stringify({ access: this.access, kind: 'notebook' })
          )
        )
      );
      this.onopen?.();
    }, 0);
  }

  send(data: Uint8Array): void {
    this.sent++;
    if (data[0] === SYNC_REQUEST) {
      this.answer(frame(SYNC_SNAPSHOT, this.doc.export({ mode: 'snapshot' })));
      this.answer(frame(SYNC_DONE, this.doc.oplogVersion().encode()));
    }
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  private answer(bytes: Uint8Array): void {
    setTimeout(() => this.onmessage?.({ data: bytes }), 0);
  }
}

const identity = {
  username: 'ada',
  name: 'Ada',
  display_name: 'Ada Lovelace',
  initials: 'AL',
  color: '#d1242f'
};

const until = async (condition: () => boolean, ms = 5000): Promise<void> => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > ms) {
      throw new Error('timed out');
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

function fakeDrive() {
  const drive = {
    fileChanged: undefined as any,
    get: jest.fn(async (path: string, options?: any) => ({
      name: path.split('/').pop(),
      path,
      type: 'notebook',
      writable: true,
      created: '',
      last_modified: '',
      mimetype: '',
      content: options?.content === false ? null : { cells: [] },
      format: options?.content === false ? null : 'json'
    })),
    save: jest.fn(async (path: string) => ({ path, saved: true }))
  };
  drive.fileChanged = new Signal<any, any>(drive);
  return drive;
}

describe('the collaboration backend of the page', () => {
  afterEach(() => {
    PageConfig.setOption(BACKEND_OPTION, '');
  });

  it('is what the server wrote', () => {
    PageConfig.setOption(BACKEND_OPTION, 'loro');
    expect(collaborationBackend()).toBe('loro');
    PageConfig.setOption(BACKEND_OPTION, 'yjs');
    expect(collaborationBackend()).toBe('yjs');
  });

  it('is refused when unknown or not said', () => {
    PageConfig.setOption(BACKEND_OPTION, 'automerge');
    expect(() => collaborationBackend()).toThrow(
      /unknown collaboration backend "automerge"/
    );
    PageConfig.setOption(BACKEND_OPTION, '');
    expect(() => collaborationBackend()).toThrow(
      /did not say its collaboration backend/
    );
  });
});

describe('the editor extensions', () => {
  const registry = () => {
    const added = new Map<string, any>();
    return {
      added,
      addExtension: (extension: { name: string; factory: any }) => {
        if (added.has(extension.name)) {
          throw new Error(
            `Extension named ${extension.name} is already registered.`
          );
        }
        added.set(extension.name, extension.factory);
      }
    };
  };

  it('bind a Loro cell with the Loro binding and a Yjs text with the Y binding', () => {
    const extensions = registry();
    registerSharedModelBinding(extensions as any);
    registerLoroCursors(extensions as any);
    expect(Array.from(extensions.added.keys())).toEqual([
      SHARED_MODEL_BINDING,
      LORO_REMOTE_CURSORS
    ]);
    const notebook = new LoroNotebook();
    notebook.insertCell(0, { cell_type: 'code', source: 'x = 1' });
    const cell = notebook.cells[0];
    expect(isLoroCell(cell)).toBe(true);
    const binding = extensions.added.get(SHARED_MODEL_BINDING);
    const cursors = extensions.added.get(LORO_REMOTE_CURSORS);

    const loro = binding({ model: { sharedModel: cell } });
    expect(loro.extension).toBeDefined();
    expect(loro.extension.ybinding).toBeUndefined();
    expect(cursors({ model: { sharedModel: cell } }).extension).toBeDefined();

    const ysource = { toString: () => 'x = 1' };
    const undoManager = {};
    const yjs = binding({ model: { sharedModel: { ysource, undoManager } } });
    expect(yjs.extension).toEqual({
      ybinding: { ytext: ysource, undoManager }
    });
    // No Loro caret on a Yjs cell.
    expect(cursors({ model: { sharedModel: { ysource } } })).toBeNull();
    notebook.dispose();
  });

  it('are registered by one plugin, whatever the backend', () => {
    const extensions = registry();
    void sharedModelBinding.activate({} as any, extensions as any);
    expect(extensions.added.size).toBe(2);
    expect(sharedModelBinding.autoStart).toBe(true);
  });

  it('the Yjs notebook plugins are taken out unless already active', () => {
    const deregistered: string[] = [];
    const app = {
      hasPlugin: (id: string) => id !== 'absent',
      isPluginActivated: (id: string) => id === YJS_NOTEBOOK_PLUGINS[1],
      deregisterPlugin: (id: string) => {
        deregistered.push(id);
      }
    };
    expect(removeYjsNotebookPlugins(app as any)).toEqual([
      YJS_NOTEBOOK_PLUGINS[1]
    ]);
    expect(deregistered).toEqual([YJS_NOTEBOOK_PLUGINS[0]]);
    expect(
      removeYjsNotebookPlugins({ ...app, hasPlugin: () => false } as any)
    ).toEqual([]);
  });
});

describe('notebook recovery notifications', () => {
  const advice = 'Copy any unsaved edits before reloading this page.';

  const longName = '実験🧪'.repeat(60) + '.ipynb';
  const longPath = 'folder/'.repeat(20);

  it.each([
    'invalid room',
    `The room was rebuilt from disk. ${advice}`,
    `${advice} The page was offline too long to sync.`
  ])('keeps the reason and one copy reminder visible for %s', reason => {
    for (const name of ['work.ipynb', longName]) {
      notifyClosed(longPath + name, reason);
      const [message, options] = jest.mocked(Notification.error).mock.lastCall!;
      expect(message.length).toBeLessThanOrEqual(140);
      expect(message).toContain(reason);
      expect(message.split(advice)).toHaveLength(2);
      expect(message).not.toContain('folder/');
      expect(message).toContain(name === longName ? '実験🧪' : name);
      expect(options?.autoClose).toBe(false);
      expect(options?.actions?.[0].label).toBe('Reload the page');
    }
  });

  it('asks only for a reload when the server already merged the edits', () => {
    const reason =
      'Your offline edits are in the notebook. Please reload the page.';
    notifyClosed(longPath + longName, reason);
    const [message, options] = jest.mocked(Notification.error).mock.lastCall!;
    expect(message.length).toBeLessThanOrEqual(140);
    expect(message).toContain(reason);
    expect(message).not.toMatch(/copy/i);
    expect(options?.actions?.[0].label).toBe('Reload the page');
  });

  it.each(['work.ipynb', longName])(
    'shows every save check for file %s',
    name => {
      notifySaveFailed(longPath + name);
      const [message, options] = jest.mocked(Notification.error).mock.lastCall!;
      expect(message.length).toBeLessThanOrEqual(140);
      expect(message).toContain(name === longName ? '実験🧪' : name);
      expect(message).toContain('Keep this page open and copy unsaved edits');
      expect(message).toContain('deletion, disk space and write permissions');
      expect(options?.autoClose).toBe(false);
    }
  );
});

describe('the Loro notebook save policy', () => {
  const initial = {
    mode: 'manual' as const,
    pending: false,
    changed: false,
    conflict: false,
    failed: false
  };
  it('shows the destination and distinguishes draft changes from pending writes', () => {
    expect(saveLabel({ ...initial, mode: 'auto' })).toBe('Server autosave');
    expect(saveLabel(initial)).toBe('Manual save');
    expect(saveLabel({ ...initial, changed: true })).toBe(
      'Draft · Manual save'
    );
    expect(saveLabel({ ...initial, pending: true, changed: true })).toBe(
      'Saving draft…'
    );
    expect(saveLabel({ ...initial, conflict: true })).toBe(
      'File changed · Draft kept'
    );
  });

  it('prioritizes failed writes and names what failed', () => {
    const error = { ...initial, failed: true, pending: true };
    expect(saveLabel(error)).toBe('Draft save failed');
    expect(saveLabel({ ...error, mode: 'auto' })).toBe('Autosave failed');
  });
});

describe('the Loro content provider', () => {
  let sessions: Array<{ url: string; method: string }>;
  let providers: LoroContentProvider[];
  let saveStatus: number;
  let savedAt: string | null;

  const contentProvider = (
    drive = fakeDrive(),
    token = '',
    onClosed?: (path: string, reason: string) => void,
    onSaveFailed?: (path: string) => void
  ) => {
    const provider = new LoroContentProvider({
      drive: drive as any,
      serverSettings: {
        baseUrl: 'http://localhost:8888/',
        wsUrl: 'ws://localhost:8888/',
        token
      } as any,
      identity: async () => identity,
      onClosed,
      onSaveFailed,
      join: { WebSocket: RoomSocket as any },
      makeRequest: async (url, init) => {
        sessions.push({ url, method: String(init.method) });
        if (init.method === 'POST') {
          const body = JSON.parse(String(init.body));
          expect(body.roomId).toBe('file-1');
          expect(body.frontiers.length).toBeGreaterThan(0);
          expect(body.content).toBeUndefined();
          return new Response(null, { status: saveStatus });
        }
        if (init.method === 'GET') {
          return new Response(JSON.stringify({ saved: savedAt }));
        }
        if (url.endsWith('/busy.ipynb') && sessions.length === 1) {
          return new Response('', { status: 503 });
        }
        if (url.endsWith('/missing.ipynb')) {
          return new Response('', { status: 404 });
        }
        const roomId = url.endsWith('/renamed.ipynb')
          ? 'file-1'
          : url.endsWith('/big.ipynb')
            ? 'big'
            : 'file-1';
        return new Response(
          JSON.stringify({
            roomId,
            fileId: roomId,
            format: 'json',
            type: 'notebook'
          })
        );
      }
    });
    providers.push(provider);
    return { provider, drive };
  };

  beforeEach(() => {
    sessions = [];
    saveStatus = 204;
    savedAt = null;
    providers = [];
    opened.length = 0;
  });

  afterEach(() => {
    providers.forEach(provider => provider.dispose());
  });

  it('reports a failed autosave without disconnecting the page', async () => {
    const onClosed = jest.fn();
    const onSaveFailed = jest.fn();
    const { provider } = contentProvider(
      undefined,
      undefined,
      onClosed,
      onSaveFailed
    );
    const path = 'analysis.ipynb';
    const shared = provider.sharedModelFactory.createNew({
      path,
      format: 'json',
      contentType: 'notebook'
    });
    await provider.get(path);
    const error = JSON.stringify({ code: 'notebook_save_failed', message: '' });
    sockets[sockets.length - 1].onmessage?.({
      data: frame(0x09, new TextEncoder().encode(error))
    });
    expect(onSaveFailed).toHaveBeenCalledWith(path);
    expect(onClosed).not.toHaveBeenCalled();
    expect((await provider.providerOf(shared))!.synced).toBe(true);
  });

  it('says so when the room of an open notebook is closed for good', async () => {
    const onClosed = jest.fn();
    const { provider } = contentProvider(undefined, undefined, onClosed);
    provider.sharedModelFactory.createNew({
      path: 'work/analysis.ipynb',
      format: 'json',
      contentType: 'notebook',
      collaborative: true
    });
    await provider.get('work/analysis.ipynb', {
      type: 'notebook',
      format: 'json',
      content: true
    });
    const count = sockets.length;

    sockets[count - 1].close(4003, 'Reload the page to go on.');
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(onClosed.mock.calls[0][0]).toBe('work/analysis.ipynb');
    expect(onClosed.mock.calls[0][1]).toContain('Reload the page');
    expect(sockets.length).toBe(count);
  });

  it('opens a notebook on its room: the session, then the content over the websocket', async () => {
    const { provider, drive } = contentProvider();
    expect(provider.sharedModelFactory.collaborative).toBe(true);
    const shared = provider.sharedModelFactory.createNew({
      path: 'work/analysis.ipynb',
      format: 'json',
      contentType: 'notebook',
      collaborative: true
    }) as unknown as LoroNotebook;
    expect(shared).toBeInstanceOf(LoroNotebook);
    const model = await provider.get('work/analysis.ipynb', {
      type: 'notebook',
      format: 'json',
      content: true
    });
    // The file's model without its content, which the room gave.
    expect(drive.get).toHaveBeenCalledTimes(1);
    expect(drive.get.mock.calls[0][1]).toMatchObject({
      content: false,
      contentProviderId: undefined
    });
    expect(model).toMatchObject({
      path: 'work/analysis.ipynb',
      format: 'json',
      writable: true,
      content: null
    });
    expect(sessions).toEqual([
      {
        url: 'http://localhost:8888/api/loro/session/work/analysis.ipynb',
        method: 'PUT'
      }
    ]);
    // The room of the session, under the server's websocket URL.
    expect(opened).toEqual(['ws://localhost:8888/api/loro/ws/notebook/file-1']);
    expect(shared.cells.map(cell => cell.getSource())).toEqual([
      'x = 0',
      'x = 1'
    ]);
    // What the cell executor sends as `document_id`.
    expect(shared.getState('document_id')).toBe('file-1');
    const room = (await provider.providerOf(shared)) as LoroNotebookProvider;
    expect(room.synced).toBe(true);
    expect(room.room!.presence.getUser()).toMatchObject({
      id: 'ada',
      name: 'Ada Lovelace',
      color: '#d1242f'
    });

    // The server saves its live room, without a client notebook snapshot.
    const saved = await provider.save('work/analysis.ipynb', {
      type: 'notebook',
      format: 'json',
      content: { cells: [] }
    });
    expect(saved).toMatchObject({ path: 'work/analysis.ipynb', content: null });
    expect(drive.save).not.toHaveBeenCalled();
    expect(sessions[1]).toEqual({ ...sessions[0], method: 'POST' });
    saveStatus = 409;
    await expect(provider.save('work/analysis.ipynb')).rejects.toThrow(
      /confirm the notebook save/
    );

    // Closing the notebook leaves the room.
    shared.dispose();
    await until(() => room.isDisposed);
    expect(provider.providerOf(shared)).toBeUndefined();
  });

  it('announces only metadata matching a save by this room', async () => {
    const { provider, drive } = contentProvider();
    provider.sharedModelFactory.createNew({
      path: 'analysis.ipynb',
      format: 'json',
      contentType: 'notebook'
    });
    const onSave = jest.fn();
    provider.fileChanged.connect(onSave);
    const model = await drive.get('analysis.ipynb', { content: false });
    savedAt = '2026-01-01T00:00:00Z';
    drive.get.mockResolvedValue({
      ...model,
      last_modified: savedAt,
      hash: 'room'
    } as any);
    const read = () =>
      provider.get('analysis.ipynb', { content: false, hash: true });
    await read();
    expect(onSave).toHaveBeenCalledWith(
      provider,
      expect.objectContaining({
        type: 'save',
        newValue: expect.objectContaining({
          hash: 'room',
          last_modified: savedAt
        })
      })
    );
    drive.get.mockResolvedValueOnce({
      ...model,
      last_modified: '2025-12-31T23:59:00Z',
      hash: 'before'
    } as any);
    expect((await read()).hash).toBe('room');
    expect(onSave).toHaveBeenCalledTimes(2);
    savedAt = '2025-12-31T23:59:00Z';
    drive.get.mockClear();
    await read();
    expect(drive.get).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it('a viewer gets a notebook that is not writable', async () => {
    const { provider } = contentProvider(fakeDrive(), 'reader');
    const shared = provider.sharedModelFactory.createNew({
      path: 'analysis.ipynb',
      format: 'json',
      contentType: 'notebook'
    });
    const model = await provider.get('analysis.ipynb', {
      type: 'notebook',
      format: 'json'
    });
    expect(model.writable).toBe(false);
    expect((await provider.providerOf(shared))!.readOnly).toBe(true);
    // The server's token goes with the room.
    expect(opened).toEqual([
      'ws://localhost:8888/api/loro/ws/notebook/file-1?token=reader'
    ]);
  });

  it('retries a busy index before joining the room', async () => {
    const { provider } = contentProvider();
    const shared = provider.sharedModelFactory.createNew({
      path: 'busy.ipynb',
      format: 'json',
      contentType: 'notebook'
    });
    await provider.get('busy.ipynb', { type: 'notebook', format: 'json' });
    expect(sessions).toHaveLength(2);
    expect(sessions[1]).toEqual(sessions[0]);
    expect(opened).toHaveLength(1);
    expect((await provider.providerOf(shared))!.synced).toBe(true);
  });

  it('closing a tab during initial sync cancels the load without a file error', async () => {
    const { provider } = contentProvider();
    const shared = provider.sharedModelFactory.createNew({
      path: 'closing.ipynb',
      format: 'json',
      contentType: 'notebook'
    }) as unknown as LoroNotebook;
    const loading = provider.get('closing.ipynb', { content: true });
    const room = (await provider.providerOf(shared))!;
    expect(room.synced).toBe(false);
    shared.dispose();
    await expect(loading).resolves.toMatchObject({
      content: null,
      writable: false
    });
  });

  it('a notebook the server has no room for fails to open', async () => {
    const { provider } = contentProvider();
    provider.sharedModelFactory.createNew({
      path: 'missing.ipynb',
      format: 'json',
      contentType: 'notebook'
    });
    await expect(
      provider.get('missing.ipynb', { type: 'notebook', format: 'json' })
    ).rejects.toThrow(/refused the Loro session of "missing.ipynb" \(404\)/);
  });

  it('other files keep the contents API', async () => {
    const { provider, drive } = contentProvider();
    expect(
      provider.sharedModelFactory.createNew({
        path: 'notes.md',
        format: 'text',
        contentType: 'file'
      })
    ).toBeUndefined();
    const model = await provider.get('notes.md', {
      type: 'file',
      format: 'text',
      content: true
    });
    expect(model.content).toEqual({ cells: [] });
    expect(drive.get.mock.calls[0][1]).toMatchObject({
      content: true,
      contentProviderId: undefined
    });
    await provider.save('copy.ipynb', {
      type: 'notebook',
      format: 'json',
      content: {}
    });
    expect(drive.save).toHaveBeenCalledTimes(1);
    expect(sessions).toEqual([]);
  });

  it('follows a rename', async () => {
    const { provider, drive } = contentProvider();
    provider.sharedModelFactory.createNew({
      path: 'old.ipynb',
      format: 'json',
      contentType: 'notebook'
    });
    await provider.get('old.ipynb', { type: 'notebook', format: 'json' });
    drive.fileChanged.emit({
      type: 'rename',
      oldValue: { path: 'old.ipynb' },
      newValue: { path: 'renamed.ipynb' }
    });
    drive.get.mockClear();
    await provider.get('renamed.ipynb', { type: 'notebook', format: 'json' });
    expect(drive.get.mock.calls[0][1]).toMatchObject({ content: false });
  });

  it('opens 1,000 cells with one session request and no traffic per cell', async () => {
    const { provider } = contentProvider();
    const start = performance.now();
    const shared = provider.sharedModelFactory.createNew({
      path: 'big.ipynb',
      format: 'json',
      contentType: 'notebook'
    }) as unknown as LoroNotebook;
    await provider.get('big.ipynb', { type: 'notebook', format: 'json' });
    const elapsed = performance.now() - start;
    const room = (await provider.providerOf(shared))!.room!;
    expect(shared.cells).toHaveLength(1000);
    expect(sessions).toHaveLength(1);
    // The sync request, the presence request and the presence: the same for any number of cells.
    expect(room.stats.framesSent).toBeLessThanOrEqual(4);
    expect(room.stats.snapshotsReceived).toBe(1);
    console.log(
      `[bench] content provider: 1000 cells open in ${elapsed.toFixed(1)} ms (${room.stats.framesSent} frames sent, ${room.stats.framesReceived} received)`
    );
    expect(elapsed).toBeLessThan(3000);
  });
});

describe('the Loro notebook plugin', () => {
  const application = (overrides: Record<string, unknown> = {}) => {
    const registered = new Map<string, unknown>();
    const drive = {
      ...fakeDrive(),
      contentProviderRegistry: {
        register: (id: string, p: unknown) => registered.set(id, p)
      }
    };
    let started: () => void = () => undefined;
    const app = {
      serviceManager: {
        contents: { defaultDrive: drive },
        serverSettings: {
          baseUrl: 'http://localhost:8888/',
          wsUrl: 'ws://localhost:8888/',
          token: ''
        },
        user: { ready: Promise.resolve(), identity }
      },
      hasPlugin: () => false,
      isPluginActivated: () => false,
      deregisterPlugin: jest.fn(),
      started: new Promise<void>(resolve => {
        started = resolve;
      }),
      ...overrides
    };
    const tracker = {
      widgetAdded: new Signal<any, any>({}),
      forEach: jest.fn()
    };
    const factory: { contentProviderId?: string } = {};
    return { app, registered, tracker, factory, start: () => started() };
  };

  afterEach(() => {
    PageConfig.setOption(BACKEND_OPTION, '');
  });

  it('leaves the notebook factory alone on a server without Run Queue', () => {
    PageConfig.setOption(BACKEND_OPTION, '');
    const { app, registered, tracker, factory } = application();
    void loroNotebook.activate(app as any, factory, tracker);
    expect(registered.size).toBe(0);
    expect(factory.contentProviderId).toBeUndefined();
    expect(tracker.forEach).not.toHaveBeenCalled();
    expect(app.deregisterPlugin).not.toHaveBeenCalled();
  });

  it('steps aside when the server keeps notebooks in Yjs', () => {
    PageConfig.setOption(BACKEND_OPTION, 'yjs');
    const { app, registered, tracker, factory } = application();
    void loroNotebook.activate(app as any, factory, tracker);
    expect(registered.size).toBe(0);
    expect(factory.contentProviderId).toBeUndefined();
    expect(tracker.forEach).not.toHaveBeenCalled();
  });

  it('with Loro: registers its content provider and gives it to the notebook factory, again after the others started', async () => {
    PageConfig.setOption(BACKEND_OPTION, 'loro');
    const error = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const { app, registered, tracker, factory, start } = application({
      hasPlugin: (id: string) => YJS_NOTEBOOK_PLUGINS.includes(id),
      isPluginActivated: (id: string) => id === YJS_NOTEBOOK_PLUGINS[0]
    });
    void loroNotebook.activate(app as any, factory, tracker);
    expect(registered.get(LORO_CONTENT_PROVIDER_ID)).toBeInstanceOf(
      LoroContentProvider
    );
    expect(factory.contentProviderId).toBe('loro');
    // The Yjs plugin that was not active is gone; the active one is named.
    expect(app.deregisterPlugin).toHaveBeenCalledWith(YJS_NOTEBOOK_PLUGINS[1]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain(YJS_NOTEBOOK_PLUGINS[0]);
    // What the Yjs plugin does when it activates later.
    factory.contentProviderId = 'rtc';
    start();
    await Promise.resolve();
    await Promise.resolve();
    expect(factory.contentProviderId).toBe('loro');
    error.mockRestore();
    log.mockRestore();
  });

  it('refuses a backend it does not know', () => {
    PageConfig.setOption(BACKEND_OPTION, 'other');
    const { app, tracker, factory } = application();
    expect(() => loroNotebook.activate(app as any, factory, tracker)).toThrow(
      /unknown collaboration backend/
    );
  });

  it('a viewer’s panel is read-only, and editable again when the access is raised', () => {
    let readOnly = true;
    const listeners = new Set<() => void>();
    const room = {
      get readOnly() {
        return readOnly;
      },
      on: (_event: string, listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    };
    const cell = (editable?: boolean) => ({
      readOnly: false,
      model: { getMetadata: () => editable }
    });
    const widgets = [cell(), cell(false)];
    const content = {
      model: { readOnly: false },
      widgets,
      modelContentChanged: new Signal<any, void>({})
    };
    const panel = {
      isDisposed: false,
      content,
      disposed: new Signal<any, void>({})
    };
    followAccess(panel as any, room as any);
    expect(content.model.readOnly).toBe(true);
    expect(widgets.map(widget => widget.readOnly)).toEqual([true, true]);
    // A cell added later is read-only too.
    widgets.push(cell());
    content.modelContentChanged.emit();
    expect(widgets[2].readOnly).toBe(true);
    readOnly = false;
    listeners.forEach(listener => listener());
    expect(content.model.readOnly).toBe(false);
    // The cell its metadata locks stays locked.
    expect(widgets.map(widget => widget.readOnly)).toEqual([
      false,
      true,
      false
    ]);
    panel.disposed.emit();
    expect(listeners.size).toBe(0);
  });
});

describe('the undo of a cell operation', () => {
  it('tells JupyterLab the step that is undone', () => {
    const notebook = new LoroNotebook();
    addUndoEvents(notebook);
    addUndoEvents(notebook);
    notebook.insertCell(0, { id: 'A', cell_type: 'code', source: 'a' });
    notebook.clearUndoHistory();
    const manager = notebook.undoManager as any;
    const popped: any[] = [];
    const listener = ({ stackItem, type }: any) =>
      popped.push([type, stackItem.meta.get('what')]);
    manager.on('stack-item-popped', listener);
    expect(manager.undo()).toBe(false);

    notebook.deleteCell(0);
    manager.undoStack[0].meta.set('what', 'deleted');
    notebook.undo();
    expect(notebook.cells.map(cell => cell.getId())).toEqual(['A']);
    notebook.redo();
    expect(notebook.cells).toHaveLength(0);
    manager.off('stack-item-popped', listener);
    notebook.undo();
    expect(popped).toEqual([
      ['undo', 'deleted'],
      ['redo', undefined]
    ]);
    notebook.dispose();
  });
});

describe('the number of a cell that runs again', () => {
  it('is told to be gone as JupyterLab expects it, before it hears of it', () => {
    const server = new LoroNotebook();
    const page = new LoroNotebook();
    correctLoroChanges(page);
    const heard: any[] = [];
    // As the models of JupyterLab do: they listen when they hear of a cell.
    page.changed.connect((_, { cellsChange }) => {
      for (const { insert } of cellsChange ?? []) {
        for (const cell of insert ?? []) {
          (cell as any).changed.connect((_: unknown, change: any) => {
            const { executionCountChange, executionStateChange } = change;
            if (executionCountChange || executionStateChange) {
              heard.push([
                cell.getId(),
                executionCountChange?.newValue,
                executionStateChange?.newValue
              ]);
            }
          });
        }
      }
    });
    const sync = (): void => {
      server.doc.commit();
      page.doc.import(
        server.doc.export({ mode: 'update', from: page.doc.version() })
      );
    };
    const run = (index: number, count: number | null, state: string): void => {
      const cell = server.cells[index] as any;
      server.transact(() => {
        cell.execution_count = count;
        cell.executionState = state;
      });
      sync();
    };
    const add = (index: number, id: string): void => {
      server.insertCell(index, {
        id,
        cell_type: 'code',
        source: id,
        execution_count: 1
      });
      sync();
    };

    add(0, 'A');
    run(0, null, 'running');
    run(0, 2, 'idle');
    add(1, 'B');
    run(1, null, 'running');
    expect(heard).toEqual([
      ['A', null, 'running'],
      ['A', 2, 'idle'],
      ['B', null, 'running']
    ]);
    page.dispose();
    server.dispose();
  });
});

describe('an output the server changes in place', () => {
  it('is told to JupyterLab with what follows it, once', async () => {
    const server = new LoroNotebook();
    const page = new LoroNotebook();
    followOutputUpdates(page);
    const text = (value: string) => ({
      output_type: 'display_data' as const,
      metadata: {},
      data: { 'text/plain': value }
    });
    const stream = {
      output_type: 'stream' as const,
      name: 'stdout',
      text: 'x'
    };
    server.insertCell(0, {
      id: 'A',
      cell_type: 'code',
      source: 'a',
      outputs: [stream, text('first'), { ...stream, name: 'stderr' }]
    });
    // As the output area of JupyterLab does.
    let shown: any[] = [];
    let told = 0;
    const sync = async () => {
      server.doc.commit();
      page.doc.import(
        server.doc.export({ mode: 'update', from: page.doc.version() })
      );
      await new Promise(resolve => setTimeout(resolve));
    };
    await sync();
    const cell = page.cells[0] as any;
    shown = [...cell.getOutputs()];
    cell.changed.connect((_: unknown, { outputsChange }: any) => {
      told += outputsChange ? 1 : 0;
      let at = 0;
      for (const item of outputsChange ?? []) {
        at += item.retain ?? 0;
        shown.splice(at, item.delete ?? 0);
        shown.push(...(item.insert ?? []));
      }
    });
    const outputs = (server.cells[0] as any).outputList;

    outputs.get(1).set('data', { 'text/plain': 'second' });
    await sync();
    expect(shown).toEqual([
      stream,
      text('second'),
      { ...stream, name: 'stderr' }
    ]);
    expect(told).toBe(1);

    // Changed in the batch that adds another, and one that is only added.
    outputs.get(1).set('data', { 'text/plain': 'third' });
    (server.cells[0] as any).updateOutputs(3, 3, [text('new')]);
    await sync();
    expect(shown).toEqual(cell.getOutputs());
    expect(shown.map(o => o.data?.['text/plain'])).toEqual([
      undefined,
      'third',
      undefined,
      'new'
    ]);
    told = 0;
    (server.cells[0] as any).updateOutputs(4, 4, [text('newer')]);
    await sync();
    expect(told).toBe(1);

    outputs.get(1).set('data', { 'text/plain': 'closed' });
    page.dispose();
    await sync();
    server.dispose();
  });
});
