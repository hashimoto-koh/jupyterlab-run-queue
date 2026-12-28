/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { loroNotebook, sharedModelBinding } from './loro/plugins';
import {
  conflictReporter,
  notebookCellExecutor,
  notebookExecutionRestorer
} from './plugin';

export default [
  conflictReporter,
  notebookCellExecutor,
  notebookExecutionRestorer,
  sharedModelBinding,
  loroNotebook
];
