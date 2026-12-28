# Copyright (c) 2026 JupyterLab Run Queue contributors.
#
# Distributed under the terms of the Modified BSD License.

"""The states of the queue, without a kernel or a server."""

import json

import pytest

from jupyterlab_run_queue.run_queue import Cell, KernelQueue, QueueError


class Clock:
    now = 0.0

    def __call__(self):
        return self.now


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def queue(clock):
    return KernelQueue("kernel", epoch_lifetime=100, clock=clock)


def operation(queue, name, document="doc"):
    return f"{queue.view(document)['epoch']}.{name:0>8}"


def submit(queue, *codes, document="doc", name=None, tags=()):
    """Queue cells named by their code; answers the requests."""
    before = len(queue.queued)
    batch_id = operation(queue, name or f"batch{queue.revision}", document)
    cells = [Cell(code, cell_id=f"id-{i}", tags=tags) for i, code in enumerate(codes)]
    queue.submit(document, batch_id, queue.generation, cells)
    return queue.queued[before:]


def codes(queue):
    return [r.cell.code for r in queue.queued]


def test_requests_run_one_at_a_time_in_the_order_they_came(queue):
    submit(queue, "a", "b")
    submit(queue, "c", document="other")
    submit(queue, "a")

    ran = []
    while request := queue.claim():
        with pytest.raises(RuntimeError):
            queue.claim()
        ran.append(request.cell.code)
        queue.finish(request, "succeeded")

    # Running a cell twice is two requests.
    assert ran == ["a", "b", "c", "a"]


def test_a_batch_sent_again_is_answered_the_same(queue):
    batch_id = operation(queue, "batch")
    cells = [Cell("a", "1"), Cell("b", "2")]

    first = queue.submit("doc", batch_id, queue.generation, cells)
    queue.finish(queue.claim(), "succeeded")
    again = queue.submit("doc", batch_id, queue.generation, list(cells))

    assert first == again
    assert first["accepted"] == 2
    assert [r["seq"] for r in first["requests"]] == [1, 2]
    assert queue.operation("doc", batch_id) == first
    assert codes(queue) == ["b"]


def test_an_operation_id_names_one_operation(queue):
    batch_id = operation(queue, "batch")
    queue.submit("doc", batch_id, queue.generation, [Cell("a", "1")])

    with pytest.raises(QueueError) as other_code:
        queue.submit("doc", batch_id, queue.generation, [Cell("b", "1")])
    with pytest.raises(QueueError) as other_kind:
        queue.stop_after_current("doc", batch_id, queue.generation)

    assert {other_code.value.status, other_kind.value.status} == {409}
    assert codes(queue) == ["a"]
    # Another document makes up its own.
    queue.submit("other", batch_id, queue.generation, [Cell("b", "1")])
    assert codes(queue) == ["a", "b"]
    assert queue.operation("third", batch_id) is None


def test_an_operation_id_is_good_for_a_while(queue, clock):
    batch_id = operation(queue, "batch")
    queue.submit("doc", batch_id, queue.generation, [Cell("a", "1")])
    old = queue.view("doc")["epoch"]

    clock.now = 60
    assert queue.view("doc")["epoch"] != old
    queue.submit("doc", batch_id, queue.generation, [Cell("a", "1")])
    clock.now = 101
    for epoch in (old, "0" * 32):
        with pytest.raises(QueueError) as error:
            queue.submit("doc", f"{epoch}.xxxxxxxx", queue.generation, [Cell("a", "1")])
        assert (error.value.status, error.value.reason) == (410, "epoch_expired")

    assert codes(queue) == ["a"]
    assert queue.operation("doc", batch_id) is None


def test_another_generation_changes_nothing(queue):
    submit(queue, "a")
    other = KernelQueue("kernel")

    with pytest.raises(QueueError) as batch:
        queue.submit("doc", operation(queue, "batch"), other.generation, [Cell("b", "1")])
    with pytest.raises(QueueError) as stop:
        queue.stop_after_current("doc", operation(queue, "stop"), other.generation)

    assert {batch.value.reason, stop.value.reason} == {"generation_mismatch"}
    assert codes(queue) == ["a"]


def test_a_request_is_removed_before_it_is_claimed(queue):
    a, b, _ = submit(queue, "a", "b", "c")
    queue.claim()

    removed = queue.remove("doc", b.request_id)

    assert (removed, b.state, b.sent) == (b, "cancelled", False)
    assert codes(queue) == ["c"]
    assert queue.running is a


def test_a_request_is_not_removed_once_it_is_claimed(queue):
    a, b = submit(queue, "a", "b")
    queue.claim()

    with pytest.raises(QueueError) as claimed:
        queue.remove("doc", a.request_id)
    with pytest.raises(QueueError) as of_another_document:
        queue.remove("other", b.request_id)

    assert claimed.value.status == 409
    assert of_another_document.value.status == 404
    assert (queue.running, a.state) == (a, "running")
    assert codes(queue) == ["b"]


@pytest.mark.parametrize("claimed,left", [(1, ["B", "C"]), (2, ["C"])])
def test_stop_after_current_takes_out_what_is_not_claimed(queue, claimed, left):
    requests = submit(queue, "A", "B", "C")
    submit(queue, "X", document="other")
    for _ in range(claimed - 1):
        queue.finish(queue.claim(), "succeeded")
    queue.claim()
    stop = operation(queue, "stop")

    answer = queue.stop_after_current("doc", stop, queue.generation)

    assert answer["removed"] == [r.request_id for r in requests if r.cell.code in left]
    assert queue.running is requests[claimed - 1]
    assert codes(queue) == ["X"]

    # What is queued later runs, and the same stop sent again leaves it alone.
    submit(queue, "D")
    assert queue.stop_after_current("doc", stop, queue.generation) == answer
    assert codes(queue) == ["X", "D"]


@pytest.mark.parametrize("tags,left", [((), ["x"]), (("raises-exception",), ["b", "x"])])
def test_a_failure_skips_what_follows_in_its_document(queue, tags, left):
    submit(queue, "a", tags=tags)
    (b,) = submit(queue, "b")
    submit(queue, "x", document="other")

    queue.finish(queue.claim(), "failed")

    assert codes(queue) == left
    assert b.state == ("queued" if tags else "skipped")


@pytest.mark.parametrize("sent,state", [(True, "lost"), (False, "cancelled")])
def test_a_generation_ends_with_its_requests(queue, sent, state):
    a, b = submit(queue, "a", "b")
    queue.claim().sent = sent

    queue.close("restarted")

    assert (a.state, b.state, b.detail) == (state, "cancelled", "restarted")
    assert queue.claim() is None
    # An answer that comes late changes nothing.
    queue.finish(a, "succeeded")
    assert a.state == state
    with pytest.raises(QueueError):
        queue.check_generation(queue.generation)


def test_a_view_tells_nothing_of_the_other_documents(queue):
    submit(queue, "secret = 1", document="other")
    submit(queue, "\n  shown = 1\nnot_shown = 2")
    before = queue.view("doc")
    queue.claim()

    view = queue.view("doc")

    assert before["other_execution_active"] is False
    assert view["other_execution_active"] is True
    assert view["revision"] > before["revision"]
    assert [(r["state"], r["excerpt"], r["seq"]) for r in view["requests"]] == [
        ("queued", "shown = 1", 2)
    ]
    assert "secret" not in json.dumps(view)
    assert "not_shown" not in json.dumps(view)


def test_one_answer_is_taken_for_an_input(queue):
    submit(queue, "a")
    request = queue.claim()
    with pytest.raises(QueueError):
        queue.take_input()

    queue.pending_input.request_id = request.request_id
    queue.input_requested(request)
    assert request.state == "waiting_input"
    assert queue.take_input() is request
    assert request.state == "running"
    with pytest.raises(QueueError) as twice:
        queue.take_input()
    assert twice.value.status == 409
