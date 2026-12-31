/*
 * Copyright (c) 2024-2025 Datalayer, Inc.
 *
 * Distributed under the terms of the Modified BSD License.
 */

// The default production entry uses synchronous XMLHttpRequest for the
// WebAssembly binary. Use the async bundler entry in both build modes.
module.exports = {
  resolve: {
    alias: { 'loro-crdt$': require.resolve('loro-crdt/bundler') }
  },
  experiments: {
    asyncWebAssembly: true,
    topLevelAwait: true
  }
};
