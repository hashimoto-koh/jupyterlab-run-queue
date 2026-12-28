/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

import { digest } from 'lib0/hash/sha256';

/**
 * The SHA-256 of a source, as the server gives it for the code it ran.
 *
 * Not `crypto.subtle`: a browser has none on a page served over plain HTTP by
 * another machine.
 */
export function codeDigest(source: string): string {
  return Array.from(digest(new TextEncoder().encode(source)), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}
