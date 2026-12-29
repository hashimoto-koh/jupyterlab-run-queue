# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""Where the outputs with a display id are, to update them in place.

A kernel updates an output by its display id, from any later cell. The ids are
of one generation of a kernel, and are told apart by document: an update never
reaches another notebook, nor what a cell shows since it was run again.
"""

from __future__ import annotations

import typing as t
from dataclasses import dataclass

if t.TYPE_CHECKING:
    from jupyterlab_run_queue.resolver import CellHandle
    from jupyterlab_run_queue.run_queue import Request


class _Cell(t.Protocol):
    cell_id: str

    def output_count(self) -> int: ...
    def get_output(self, index: int) -> dict[str, t.Any] | None: ...
    def replace_output(self, index: int, output: dict[str, t.Any]) -> None: ...


@dataclass(eq=False)
class _Place:
    """One output that shows a display id."""

    request_id: str
    cell_id: str | None
    #: Its index in the outputs of the request.
    index: int
    #: Its index in the outputs of the cell, None when it is not there.
    cell_index: int | None
    #: The output as it is.
    output: dict[str, t.Any]


class DisplayRegistry:
    """The displays of one generation of a kernel.

    Args:
        get_cell: finds a cell of a document that is not the running one.
        patch_result: replaces an output of an execution that ended.
    """

    def __init__(
        self,
        get_cell: t.Callable[[str, str], t.Awaitable[CellHandle | None]],
        patch_result: t.Callable[[str, int, dict[str, t.Any]], t.Awaitable[None]],
    ):
        self.get_cell = get_cell
        self.patch_result = patch_result
        # Document and display id -> where it is shown.
        self._places: dict[tuple[str, str], list[_Place]] = {}

    def places(self, document: str, display_id: str) -> list[_Place]:
        return self._places.get((document, display_id), [])

    def add(self, document: str, display_id: str, place: _Place) -> None:
        self._places.setdefault((document, display_id), []).append(place)

    def forget(self, document: str, which: t.Callable[[_Place], bool]) -> None:
        for key in [key for key in self._places if key[0] == document]:
            kept = [place for place in self._places[key] if not which(place)]
            if kept:
                self._places[key] = kept
            else:
                del self._places[key]


class ExecutionDisplays:
    """The displays, for one execution."""

    def __init__(self, registry: DisplayRegistry, request: Request):
        self._registry = registry
        self._request = request
        self._request_id = request.request_id
        self._document_id = request.document_id
        self._cell_id = request.cell.cell_id
        # Requests without a document have nothing in common.
        self._document = request.document_id or request.request_id
        self._outputs: list[t.Any] = []
        self._cell: _Cell | None = None
        # The other cells that were updated, until the execution ends.
        self._others: dict[str, CellHandle | None] = {}

    def start(self, outputs: list[t.Any], cell: _Cell | None) -> None:
        """The execution starts: what its cell showed is gone."""
        self._outputs, self._cell = outputs, cell
        if self._cell_id is not None:
            self._registry.forget(self._document, lambda place: place.cell_id == self._cell_id)

    def clear(self, emptied: bool = False) -> None:
        """The code cleared the outputs of the execution.

        `emptied` tells whether the notebook showed some, that went.
        """
        self._request.clears += 1
        self._request.emptied += emptied
        self._registry.forget(self._document, lambda place: place.request_id == self._request_id)

    def finish(self) -> None:
        for cell in self._others.values():
            if cell is not None:
                cell.release()
        self._others.clear()

    def add(self, display_id: str) -> None:
        """The last output shows `display_id`."""
        shown = self._cell.output_count() if self._cell is not None else 0
        place = _Place(
            self._request_id,
            self._cell_id,
            len(self._outputs) - 1,
            shown - 1 if shown else None,
            dict(self._outputs[-1]),
        )
        self._registry.add(self._document, display_id, place)

    async def update(self, display_id: str, content: dict[str, t.Any]) -> None:
        """Show `content` wherever `display_id` is shown."""
        for place in list(self._registry.places(self._document, display_id)):
            output = {
                **place.output,
                "data": content.get("data", {}),
                "metadata": content.get("metadata", {}),
            }
            if output == place.output:
                continue
            if place.request_id == self._request_id:
                self._outputs[place.index] = output
            else:
                await self._registry.patch_result(place.request_id, place.index, output)
            if place.cell_index is not None:
                cell = await self._cell_of(place)
                if cell is not None and cell.get_output(place.cell_index) == place.output:
                    cell.replace_output(place.cell_index, output)
                else:
                    # Cleared or changed by someone since: it is not ours to write.
                    place.cell_index = None
            place.output = output

    async def _cell_of(self, place: _Place) -> _Cell | None:
        if place.request_id == self._request_id:
            return self._cell
        if self._document_id is None or place.cell_id is None:
            return None
        if place.cell_id not in self._others:
            self._others[place.cell_id] = await self._registry.get_cell(
                self._document_id, place.cell_id
            )
        return self._others[place.cell_id]
