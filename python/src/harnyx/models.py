from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field

ResearchMode = Literal["deep", "fast"]
ResearchRuntime = Literal["hosted", "network"]
FallbackPolicy = Literal["hosted", "none"]
ResearchTaskStatus = Literal["queued", "in_progress", "completed", "failed"]
ResearchTaskFailureCode = Literal[
    "insufficient_credits",
    "execution_timeout",
    "invalid_output",
    "execution_failed",
]
ToolCallOutcome = Literal[
    "ok",
    "provider_error",
    "budget_exceeded",
    "internal_error",
    "timeout",
]


class _HarnyxModel(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)


class HostedExecutionProvenance(_HarnyxModel):
    kind: Literal["hosted"] = "hosted"
    artifact_id: str
    fallback_used: bool = False


class NetworkExecutionProvenance(_HarnyxModel):
    kind: Literal["network"] = "network"
    miner_hotkey: str
    fallback_used: Literal[False] = False


ExecutionProvenance = Annotated[
    HostedExecutionProvenance | NetworkExecutionProvenance,
    Field(discriminator="kind"),
]


class ResearchTaskCitation(_HarnyxModel):
    url: str
    title: str | None = None
    excerpts: list[str] = Field(default_factory=list)


class ResearchTaskFailure(_HarnyxModel):
    code: str
    message: str


class ResearchTask(_HarnyxModel):
    id: str
    mode: ResearchMode
    runtime: ResearchRuntime
    fallback: FallbackPolicy | None = None
    executed_by: ExecutionProvenance | None = None
    input: str
    share_url: str | None = None
    json_url: str | None = None
    output_schema: dict[str, Any] | None = None
    status: ResearchTaskStatus
    created_at: datetime
    finished_at: datetime | None = None
    output: Any = None
    note: str | None = None
    citations: list[ResearchTaskCitation | None] | None = None
    error: ResearchTaskFailure | None = None
    credits_charged: str | None = None


class ReceiptLinks(_HarnyxModel):
    url: str
    json_url: str


class ResearchTaskSummary(_HarnyxModel):
    id: str
    input_preview: str
    status: ResearchTaskStatus
    created_at: datetime
    finished_at: datetime | None = None


class ResearchTaskPage(_HarnyxModel):
    items: list[ResearchTaskSummary]
    next_cursor: str | None = None


class ResearchTaskStateEvent(_HarnyxModel):
    type: Literal["task.snapshot", "task.completed", "task.failed"]
    task_id: str
    task: ResearchTask


class ResearchToolCallRaw(_HarnyxModel):
    request: Any = None
    response: Any = None


class ResearchToolCallEvent(_HarnyxModel):
    type: Literal["tool_call.started", "tool_call.completed", "tool_call.failed"]
    task_id: str
    call_id: str
    tool: str
    started_at: datetime
    finished_at: datetime | None = None
    outcome: str | None = None
    raw: ResearchToolCallRaw | None = None


ResearchTaskEvent = Annotated[
    ResearchTaskStateEvent | ResearchToolCallEvent,
    Field(discriminator="type"),
]


class InputUploadReservation(_HarnyxModel):
    file_id: str
    upload_url: str
    headers: dict[str, str]


class UploadedInput(_HarnyxModel):
    file_id: str
    filename: str
    size_bytes: int
    sha256: str


class BenchmarkMedians(_HarnyxModel):
    draco: float | None = None
    deepsearchqa: float | None = None
    browsecomp: float | None = None


class ChampionModel(_HarnyxModel):
    model_id: str
    providers: list[str]
    provider_unresolved: bool


class ModelInventory(_HarnyxModel):
    models: list[ChampionModel] | None = None
    unavailable_reason: str | None = None


class ResearchChampion(_HarnyxModel):
    artifact_id: str
    inventory: ModelInventory
    benchmark_medians: BenchmarkMedians
