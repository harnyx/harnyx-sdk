from __future__ import annotations

import pytest

from harnyx._sse import SSELineParser, parse_research_event
from harnyx.errors import HarnyxError

TASK_ID = "48e06953-fc0f-44af-bb97-886031083e26"


def test_sse_parser_handles_comments_crlf_and_multiline_data() -> None:
    parser = SSELineParser()
    lines = [
        ": ping\r\n",
        "\r\n",
        "event: task.snapshot\r\n",
        'data: {"a":\r\n',
        "data: 1}\r\n",
        "\r\n",
    ]
    frames = [frame for line in lines if (frame := parser.feed_line(line)) is not None]
    assert len(frames) == 1
    assert frames[0].event == "task.snapshot"
    assert frames[0].data == '{"a":\n1}'


def test_parse_research_event_rejects_mismatched_event_or_task_id() -> None:
    parser = SSELineParser()
    parser.feed_line("event: task.completed")
    parser.feed_line(
        'data: {"type":"task.failed","task_id":"48e06953-fc0f-44af-bb97-886031083e26"}'
    )
    frame = parser.feed_line("")
    assert frame is not None
    with pytest.raises(HarnyxError, match="does not match payload type"):
        parse_research_event(frame, expected_task_id=TASK_ID)
