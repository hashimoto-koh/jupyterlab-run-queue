/*
 * Copyright (c) 2026, jupyterlab-cell-queue contributors.
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the BSD 3-Clause License: see
 * LICENSE-jupyterlab-cell-queue and LICENSE. UPSTREAM.md says what changed.
 */

import { LabIcon } from '@jupyterlab/ui-components';

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24">' +
  '<g class="jp-icon3" fill="#616161">' +
  '<rect x="3" y="4" width="4" height="4" rx="1"/><rect x="9" y="5" width="12" height="2" rx="1"/>' +
  '<rect x="3" y="10" width="4" height="4" rx="1"/><rect x="9" y="11" width="12" height="2" rx="1"/>' +
  '<rect x="3" y="16" width="4" height="4" rx="1"/><rect x="9" y="17" width="12" height="2" rx="1"/>' +
  '</g></svg>';

export const queueIcon = new LabIcon({
  name: 'jupyterlab-run-queue:icon',
  svgstr: SVG
});
