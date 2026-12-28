/*
 * Copyright (c) 2026 JupyterLab Run Queue contributors.
 *
 * Distributed under the terms of the Modified BSD License.
 */

/**
 * Puts together the cells that one gesture of the user runs.
 *
 * JupyterLab asks for the cells of a "Run All" one by one, in one synchronous
 * loop. A group is therefore over when that code returns, which a microtask
 * sees, and when a command ends: two commands may run in the same loop.
 */
export class GestureCollector<T> {
  constructor(
    private readonly _done: (items: T[]) => void,
    /** Whether two items may be in the same group. */
    private readonly _together: (a: T, b: T) => boolean = () => true
  ) {}

  add(item: T): void {
    if (this._items && !this._together(this._items[0], item)) {
      this.close();
    }
    if (this._items) {
      this._items.push(item);
      return;
    }
    const items = (this._items = [item]);
    queueMicrotask(() => {
      if (this._items === items) {
        this.close();
      }
    });
  }

  /** What is added next belongs to another gesture. */
  close(): void {
    const items = this._items;
    this._items = null;
    if (items) {
      this._done(items);
    }
  }

  private _items: T[] | null = null;
}
