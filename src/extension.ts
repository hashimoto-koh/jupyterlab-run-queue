/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { loroNotebook, sharedModelBinding } from './loro/plugins';
import { saveSettings } from './loro/settings';
import {
  conflictReporter,
  notebookCellExecutor,
  notebookQueueDisplay
} from './plugin';

export default [
  conflictReporter,
  notebookCellExecutor,
  notebookQueueDisplay,
  sharedModelBinding,
  loroNotebook,
  saveSettings
];
