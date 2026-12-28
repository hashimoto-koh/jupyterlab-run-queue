/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { JupyterFrontEnd } from '@jupyterlab/application';
import { PageConfig } from '@jupyterlab/coreutils';

/**
 * The page config option the server extension names the enabled server
 * extensions in that serve the same routes. It is inactive when there is one.
 */
export const CONFLICTS_OPTION = 'runQueueConflicts';

/**
 * The plugins that execute the cells, or keep a queue of them, in place of
 * this extension. package.json disables them (`disabledExtensions`): one that
 * is registered all the same was enabled again by the configuration.
 */
export const CONFLICTING_PLUGINS = [
  '@jupyterlab/notebook-extension:cell-executor',
  '@jupyter/docprovider-extension:notebook-cell-executor',
  '@datalayer/jupyter-server-nbmodel:notebook-cell-executor',
  '@datalayer/jupyter-server-nbmodel:notebook-execution-restorer',
  '@datalayer/jupyter-server-nbmodel:shared-model-binding',
  '@datalayer/jupyter-server-nbmodel:loro-notebook',
  'jupyterlab-cell-queue:executor',
  'jupyterlab-cell-queue:panel'
];

/** The conflicting plugins that are registered in the application. */
export function conflictingPlugins(
  app: Pick<JupyterFrontEnd, 'hasPlugin'>
): string[] {
  return CONFLICTING_PLUGINS.filter(id => app.hasPlugin(id));
}

/** The conflicting server extensions, as the page says. */
export function conflictingServerExtensions(): string[] {
  const option = PageConfig.getOption(CONFLICTS_OPTION);
  return option ? (JSON.parse(option) as string[]) : [];
}

/** What to tell the user, with the commands that solve it; null if nothing. */
export function conflictMessage(
  serverExtensions: string[],
  plugins: string[]
): string | null {
  const parts: string[] = [];
  if (serverExtensions.length > 0) {
    parts.push(
      `Cells cannot run: the server extension ${serverExtensions.join(', ')} serves the same routes as jupyterlab-run-queue. ` +
        `Run ${serverExtensions.map(name => `"jupyter server extension disable ${name}"`).join(' and ')}, then restart the server.`
    );
  }
  if (plugins.length > 0) {
    parts.push(
      `Several extensions execute the cells: ${plugins.join(', ')} beside jupyterlab-run-queue. ` +
        `Run ${plugins.map(id => `"jupyter labextension disable ${id}"`).join(' and ')}, then reload the page.`
    );
  }
  return parts.length > 0 ? parts.join(' ') : null;
}
