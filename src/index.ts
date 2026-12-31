/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { standardPlugins } from './standard';

// The package disables JupyterLab's own executor and editor binding. Keep
// their replacements available even if the Loro WebAssembly cannot load.
// Choose once at startup, never after a cell might have been submitted.
export default await import('./extension').then(
  extension => extension.default,
  error => {
    console.error('Run Queue failed to load.', error);
    return standardPlugins();
  }
);
