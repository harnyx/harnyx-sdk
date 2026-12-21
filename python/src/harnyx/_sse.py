from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, cast

from pydantic import TypeAdapter

from harnyx.errors import HarnyxError
from harnyx.models import ResearchTaskEvent, ResearchToolCallEvent

_EVENT_ADAPTER: TypeAdapter[ResearchTaskEvent] = TypeAdapter(ResearchTaskEvent)

_KNOWN_EVENT_TYPES = frozenset(
    {
        "task.snapshot",
        "task.completed",
        "task.failed",
        "tool_call.started",
        "tool_call.completed",
        "tool_call.failed",
    }
)


@dataclass(frozen=True, slots=True)
class SSEFrame:
    event: str | None
    data: str


class SSELineParser:
    """Minimal WHATWG-compatible incremental Server-Sent Events parser."""

    def __init__(self) -> None:
        self._event: str | None = None
        self._data_lines: list[str] = []

    def feed_line(self, raw_line: str) -> SSEFrame | None:
        line = raw_line.rstrip("\r\n")
        if line == "":
            return self._flush()
        if line.startswith(":"):
            return None
        field, sep, value = line.partition(":")
        if sep and value.startswith(" "):
            value = value[1:]
        if field == "event":
            self._event = value
        elif field == "data":
            self._data_lines.append(value)
        return None

    def flush(self) -> SSEFrame | None:
        return self._flush()

    def _flush(self) -> SSEFrame | None:
        if not self._data_lines:
            self._event = None
            return None
        frame = SSEFrame(event=self._event, data="\n".join(self._data_lines))
        self._event = None
        self._data_lines = []
        return frame


def parse_research_event(frame: SSEFrame, *, expected_task_id: str) -> ResearchTaskEvent:
    try:
        payload = json.loads(frame.data)
    except json.JSONDecodeError as exc:
        raise HarnyxError(f"Malformed JSON in SSE event: {exc}") from exc

    if not isinstance(payload, dict):
        raise HarnyxError("Unexpected non-object SSE event payload")

    payload_dict = cast(dict[str, Any], payload)
    event_type: Any = payload_dict.get("type")
    if frame.event is not None and frame.event != event_type:
        raise HarnyxError(
            f"SSE event name {frame.event!r} does not match payload type {event_type!r}"
        )
    if event_type not in _KNOWN_EVENT_TYPES:
        raise HarnyxError(f"Unknown research task SSE event type: {event_type!r}")

    event = _EVENT_ADAPTER.validate_python(payload_dict)
    if event.task_id != expected_task_id:
        raise HarnyxError(
            f"SSE event task_id {event.task_id!r} does not match expected task {expected_task_id!r}"
        )
    return event


class ToolCallTracker:
    """Prevents regressed tool_call.started events after SSE reconnect."""

    def __init__(self) -> None:
        self._settled_call_ids: set[str] = set()

    def should_emit(self, event: ResearchTaskEvent) -> bool:
        if not isinstance(event, ResearchToolCallEvent):
            return True
        if event.type == "tool_call.started" and event.call_id in self._settled_call_ids:
            return False
        if event.type in ("tool_call.completed", "tool_call.failed"):
            self._settled_call_ids.add(event.call_id)
        return True
