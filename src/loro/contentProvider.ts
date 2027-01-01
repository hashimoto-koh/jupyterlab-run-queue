/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import {
  jupyterServerRoom,
  LoroNotebookProvider,
  type LoroNotebookProviderOptions
} from '@datalayer/loro-sync/jupyter';
import { LoroNotebook, toPresenceUser } from '@datalayer/nbmodel/jupyter';
import { URLExt } from '@jupyterlab/coreutils';
import type { ISharedDocument } from '@jupyter/ydoc';
import type {
  Contents,
  IContentProvider,
  ServerConnection,
  User
} from '@jupyterlab/services';
import { ISignal, Signal } from '@lumino/signaling';
import { correctLoroChanges } from './cellChanges';
import { followOutputUpdates } from './outputUpdates';
import { addUndoEvents } from './undoEvents';

/** The id the notebook widget factory names this provider by. */
export const LORO_CONTENT_PROVIDER_ID = 'loro';

export interface ISaveStatus {
  mode: 'auto' | 'manual';
  pending: boolean;
  changed: boolean;
  conflict: boolean;
  failed: boolean;
}

/** A notebook opened on its Loro room. */
interface IOpenNotebook {
  path: string;
  notebook: LoroNotebook;
  /** Rejects when the room cannot be found or joined. */
  provider: Promise<LoroNotebookProvider>;
}

export interface ILoroContentProviderOptions {
  /** The drive the files are on: asked for a file's model, never its content. */
  drive: Pick<Contents.IDrive, 'get' | 'save' | 'fileChanged'>;
  serverSettings: ServerConnection.ISettings;
  /** Who the local user is, once the server said. */
  identity: () => Promise<User.IIdentity>;
  /** Makes the session request. JupyterLab's sends the cookie and the XSRF token. */
  makeRequest: (
    url: string,
    init: RequestInit,
    settings: ServerConnection.ISettings
  ) => Promise<Response>;
  /** Options of the rooms: presence throttle, reconnection delays, the WebSocket class. */
  join?: LoroNotebookProviderOptions['join'];
  onSaveFailed?: (path: string) => void;
  /**
   * Called when the server closes the room of an open notebook for good: what
   * is typed there from now on is not saved.
   */
  onClosed?: (path: string, reason: string) => void;
}

/**
 * Opens notebooks on their Loro room in place of the contents API: the
 * shared model is a `LoroNotebook`, its content comes over the room's
 * websocket, and the server saves the file.
 */
export class LoroContentProvider implements IContentProvider {
  constructor(options: ILoroContentProviderOptions) {
    this._options = options;
    options.drive.fileChanged.connect(this._onFileChanged, this);
    this.sharedModelFactory = {
      collaborative: true,
      createNew: (
        sharedOptions: Contents.ISharedFactoryOptions
      ): ISharedDocument | undefined => {
        if (sharedOptions.contentType !== 'notebook') {
          // Only notebooks have a Loro room: the others keep the contents API.
          return undefined;
        }
        return this._open(sharedOptions.path);
      }
    };
  }

  readonly sharedModelFactory: Contents.ISharedFactory;

  /** Tells a save made by the server, and a rename. */
  get fileChanged(): ISignal<IContentProvider, Contents.IChangedArgs> {
    return this._fileChanged;
  }

  /**
   * The provider of a notebook opened here, once it has joined its room;
   * `undefined` for a shared model that is not one of this provider's.
   */
  providerOf(notebook: unknown): Promise<LoroNotebookProvider> | undefined {
    for (const open of this._opened) {
      if (open.notebook === notebook) {
        return open.provider;
      }
    }
    return undefined;
  }

  /**
   * The file's model. For a notebook opened on its room the content is not
   * asked for: it is in the room, and the answer waits for the room to have
   * given it. A viewer's notebook is told not writable.
   */
  async get(
    localPath: string,
    options?: Contents.IFetchOptions
  ): Promise<Contents.IModel> {
    const open = this._find(localPath);
    if (!open) {
      return this._options.drive.get(localPath, {
        ...options,
        contentProviderId: undefined
      });
    }
    const metadata = () =>
      this._options.drive.get(localPath, {
        ...options,
        content: false,
        contentProviderId: undefined
      });
    const [initial, provider] = await Promise.all([
      metadata(),
      open.provider
        .then(async provider => {
          await provider.ready;
          return provider;
        })
        .catch(error => {
          // Closing the last view disposes the shared model and rejects ready.
          // The disposed context ignores the result, but still reports errors.
          if (open.notebook.isDisposed && options?.content !== false) {
            return null;
          }
          throw error;
        })
    ]);
    if (!provider) {
      return { ...initial, content: null, writable: false };
    }
    let model = initial;
    // Context asks for the hash before comparing disk and client versions.
    // A matching room write is our own save. Preserve genuine conflicts.
    if (
      options?.hash &&
      !options.content &&
      provider.room &&
      model.last_modified
    ) {
      const { serverSettings, makeRequest } = this._options;
      const id = encodeURIComponent(provider.room.id);
      // Autosave can finish between the metadata and room requests.
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await makeRequest(
          this._sessionUrl(localPath) + '?roomId=' + id,
          { method: 'GET' },
          serverSettings
        );
        if (!response.ok) {
          break;
        }
        const { saved, conflict } = await response.json();
        if (conflict) {
          throw new Error(
            'The notebook file changed outside Run Queue. Save As to keep the draft separately, or discard the draft to load the file.'
          );
        }
        if (!saved || this._find(localPath) !== open) {
          break;
        }
        if (Date.parse(saved) === Date.parse(model.last_modified)) {
          this._fileChanged.emit({
            type: 'save',
            oldValue: null,
            newValue: model
          });
          break;
        }
        if (attempt === 0) {
          model = await metadata();
        }
      }
    }
    return {
      ...model,
      format: options?.format ?? 'json',
      writable: model.writable && !provider.readOnly
    };
  }

  private _sessionUrl(path: string): string {
    return URLExt.join(
      this._options.serverSettings.baseUrl,
      'api/loro/session',
      ...path.split('/').map(encodeURIComponent)
    );
  }

  async saveStatus(path: string, roomId: string): Promise<ISaveStatus> {
    const response = await this._options.makeRequest(
      this._sessionUrl(path) + '?roomId=' + encodeURIComponent(roomId),
      { method: 'GET' },
      this._options.serverSettings
    );
    if (!response.ok) {
      throw new Error('Cannot check notebook save status.');
    }
    const status = await response.json();
    if (typeof status.pending !== 'boolean') {
      throw new Error('Notebook room not available.');
    }
    return status;
  }

  async draftAction(
    action: 'keep' | 'discard',
    path: string,
    roomId: string,
    frontiers: unknown
  ): Promise<void> {
    const response = await this._options.makeRequest(
      this._sessionUrl(path),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, roomId, draftFrontiers: frontiers })
      },
      this._options.serverSettings
    );
    if (!response.ok) {
      throw new Error(
        action === 'keep'
          ? 'Could not confirm the draft. Keep this page open and copy any unsaved edits.'
          : 'Could not confirm discard. Check the file and connection, close other views, wait for running cells and review any new edits.'
      );
    }
  }

  /** Save the server's room after it receives the edits already made here. */
  async save(
    localPath: string,
    options: Partial<Contents.IModel> & Contents.IContentProvisionOptions = {}
  ): Promise<Contents.IModel> {
    const open = this._find(localPath);
    if (!open) {
      // A file that is not open on a room, as "Save As" writes one.
      return this._options.drive.save(localPath, {
        ...options,
        contentProviderId: undefined
      });
    }
    const provider = await open.provider;
    await provider.ready;
    const room = provider.room;
    if (
      !room ||
      !provider.synced ||
      provider.readOnly ||
      open.path !== localPath
    ) {
      throw new Error(
        'Cannot save until this notebook is connected and writable.'
      );
    }
    const { serverSettings, makeRequest } = this._options;
    const response = await makeRequest(
      this._sessionUrl(localPath),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId: room.id,
          frontiers: room.doc.frontiers()
        })
      },
      serverSettings
    );
    if (!response.ok || this._find(localPath) !== open) {
      throw new Error(
        'The server could not confirm the notebook save. Keep this page open and try saving again.'
      );
    }
    return this.get(localPath, {
      type: options.type,
      format: options.format,
      content: false
    });
  }

  dispose(): void {
    this._options.drive.fileChanged.disconnect(this._onFileChanged, this);
    for (const open of Array.from(this._opened)) {
      open.notebook.dispose();
    }
    Signal.clearData(this);
  }

  private _open(path: string): LoroNotebook {
    const { serverSettings, identity, makeRequest, join, onClosed } =
      this._options;
    const notebook = new LoroNotebook();
    addUndoEvents(notebook);
    followOutputUpdates(notebook);
    correctLoroChanges(notebook);
    const open: IOpenNotebook = {
      path,
      notebook,
      provider: identity().then(user => {
        if (notebook.isDisposed) {
          throw new Error(`"${open.path}" was closed before its room opened.`);
        }
        const provider = new LoroNotebookProvider({
          notebook,
          user: toPresenceUser(user),
          join,
          room: () =>
            jupyterServerRoom({
              baseUrl: serverSettings.baseUrl,
              wsUrl: serverSettings.wsUrl,
              // Where the file is now: it may have been renamed before a reconnection.
              path: open.path,
              token: serverSettings.token || undefined,
              fetch: async (url, init) => {
                const requested = open.path;
                for (let attempt = 0; ; attempt++) {
                  const reply = await makeRequest(url, init, serverSettings);
                  if (reply.status !== 503) {
                    return reply;
                  }
                  if (attempt === 3) {
                    throw new Error(
                      'The notebook service is still unavailable. Try reopening the notebook and check the server log.'
                    );
                  }
                  await new Promise(resolve => setTimeout(resolve, 500));
                  if (notebook.isDisposed || open.path !== requested) {
                    throw new Error('The notebook was closed or renamed.');
                  }
                }
              }
            })
        });
        let synced = false;
        provider.on('synced', value => {
          synced ||= value;
        });
        provider.on('error', error => {
          // Before it opened, the document's context shows why it did not.
          if (synced && 'fatal' in error && error.fatal) {
            onClosed?.(open.path, error.message);
          } else if ('code' in error && error.code === 'notebook_save_failed') {
            this._options.onSaveFailed?.(open.path);
          }
        });
        return provider;
      })
    };
    // Told to whoever asks for the file; never an unhandled rejection.
    open.provider.catch(() => undefined);
    this._opened.add(open);
    notebook.disposed.connect(() => {
      this._opened.delete(open);
      void open.provider.then(
        provider => provider.dispose(),
        () => undefined
      );
    });
    return notebook;
  }

  private _find(localPath: string): IOpenNotebook | undefined {
    for (const open of this._opened) {
      if (open.path === localPath) {
        return open;
      }
    }
    return undefined;
  }

  private _onFileChanged(
    _sender: unknown,
    change: Contents.IChangedArgs
  ): void {
    if (change.type !== 'rename') {
      return;
    }
    const oldPath = change.oldValue?.path;
    const newPath = change.newValue?.path;
    if (!oldPath || !newPath) {
      return;
    }
    // The room is the file's, whatever its name: only the path is followed.
    for (const open of this._opened) {
      if (open.path === oldPath) {
        open.path = newPath;
      } else if (open.path.startsWith(`${oldPath}/`)) {
        open.path = `${newPath}${open.path.slice(oldPath.length)}`;
      }
    }
  }

  private readonly _options: ILoroContentProviderOptions;
  private readonly _opened = new Set<IOpenNotebook>();
  private readonly _fileChanged = new Signal<
    IContentProvider,
    Contents.IChangedArgs
  >(this);
}
