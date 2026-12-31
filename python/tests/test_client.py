from __future__ import annotations

import builtins
import hashlib
import json
from collections.abc import AsyncIterator, Callable, Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest

from harnyx import (
    AsyncHarnyx,
    AuthenticationError,
    ConflictError,
    Harnyx,
    HarnyxError,
    HostedExecutionProvenance,
    InsufficientCreditsError,
    NetworkExecutionProvenance,
    NotFoundError,
    RateLimitError,
    ReceiptLinks,
    ResearchTaskEvent,
    ServerError,
    TaskFailedError,
    TimeoutError,
    ValidationError,
)

TASK_ID = "48e06953-fc0f-44af-bb97-886031083e26"
ARTIFACT_ID = "00176868-a95f-4087-8385-0ebb7aae1235"
FILE_ID = "9b2a4b61-4d7c-4f88-8b2f-2b62165c9a11"


def _task_payload(
    *,
    status: str = "queued",
    mode: str = "deep",
    runtime: str = "hosted",
    fallback: str | None = None,
    output: Any = None,
    citations: Any = None,
    error: Any = None,
    executed_by: Any = None,
    credits_charged: str | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "id": TASK_ID,
        "mode": mode,
        "runtime": runtime,
        "input": "Compare Pinecone and Weaviate Cloud.",
        "status": status,
        "created_at": "2026-12-21T06:00:00Z",
        "finished_at": "2026-12-21T06:01:00Z" if status in ("completed", "failed") else None,
        "output": output,
        "citations": citations,
        "error": error,
        "credits_charged": credits_charged,
    }
    if fallback is not None:
        body["fallback"] = fallback
    if executed_by is not None:
        body["executed_by"] = executed_by
    if extra:
        body.update(extra)
    return body


def _sync_client(
    handler: Callable[[httpx.Request], httpx.Response],
    *,
    max_retries: int = 3,
    api_key: str = "hnx_test_key",
) -> Harnyx:
    transport = httpx.MockTransport(handler)
    return Harnyx(
        api_key=api_key,
        max_retries=max_retries,
        http_client=httpx.Client(transport=transport),
    )


def _async_client(
    handler: Callable[[httpx.Request], httpx.Response],
    *,
    max_retries: int = 3,
    api_key: str = "hnx_test_key",
) -> AsyncHarnyx:
    transport = httpx.MockTransport(handler)
    return AsyncHarnyx(
        api_key=api_key,
        max_retries=max_retries,
        http_client=httpx.AsyncClient(transport=transport),
    )


def test_missing_api_key_raises_authentication_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("HARNYX_API_KEY", raising=False)
    with pytest.raises(AuthenticationError) as exc_info:
        Harnyx()
    assert exc_info.value.status_code == 401
    assert exc_info.value.error_code == "missing_authorization"


def test_env_api_key_and_base_url(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HARNYX_API_KEY", "hnx_from_env")
    monkeypatch.setenv("HARNYX_API_BASE_URL", "https://staging.harnyx.ai/")
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=[])

    client = Harnyx(http_client=httpx.Client(transport=httpx.MockTransport(handler)))
    assert client.champions() == []
    assert str(seen[0].url) == "https://staging.harnyx.ai/v1/research/champions"
    assert seen[0].headers["Authorization"] == "Bearer hnx_from_env"


def test_create_omits_unset_optional_fields_and_sends_mode_runtime() -> None:
    captured_bodies: list[dict[str, Any]] = []
    captured_keys: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_bodies.append(json.loads(request.content))
        captured_keys.append(request.headers["Idempotency-Key"])
        return httpx.Response(202, json=_task_payload(mode="fast", runtime="hosted"))

    client = _sync_client(handler)
    task = client.create("What is Harnyx?", mode="fast")
    assert task.mode == "fast"
    assert task.runtime == "hosted"
    assert captured_bodies[0] == {"input": "What is Harnyx?", "mode": "fast"}
    assert len(captured_keys[0]) == 36

    # Explicit network runtime + fallback + extra server fields ignored
    def network_handler(request: httpx.Request) -> httpx.Response:
        captured_bodies.append(json.loads(request.content))
        return httpx.Response(
            202,
            json=_task_payload(
                mode="deep",
                runtime="network",
                fallback="none",
                extra={"future_field": {"nested": True}},
            ),
        )

    net_client = _sync_client(network_handler)
    net_task = net_client.create(
        "Check network mode",
        mode="deep",
        runtime="network",
        fallback="none",
        idempotency_key="fixed-key-1",
    )
    assert net_task.runtime == "network"
    assert net_task.fallback == "none"
    assert captured_bodies[1] == {
        "input": "Check network mode",
        "mode": "deep",
        "runtime": "network",
        "fallback": "none",
    }


def test_create_reuses_same_idempotency_key_across_retries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sleeps: list[float] = []
    monkeypatch.setattr("harnyx._client.time.sleep", sleeps.append)
    seen_keys: list[str] = []
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        seen_keys.append(request.headers["Idempotency-Key"])
        if calls == 1:
            return httpx.Response(
                429,
                headers={"Retry-After": "3"},
                json={"error_code": "rate_limit_exceeded", "message": "slow down"},
            )
        if calls == 2:
            return httpx.Response(503, json={"error_code": "platform_interrupted", "message": "x"})
        return httpx.Response(202, json=_task_payload())

    client = _sync_client(handler, max_retries=3)
    task = client.create("Retry test")
    assert task.id == TASK_ID
    assert calls == 3
    assert len(set(seen_keys)) == 1
    assert sleeps[0] == 3.0


def test_error_mapping() -> None:
    cases: list[tuple[int, dict[str, Any], type[Exception]]] = [
        (
            401,
            {"error_code": "invalid_authorization_header", "message": "bad key"},
            AuthenticationError,
        ),
        (403, {"error_code": "caller_not_allowed", "message": "forbidden"}, AuthenticationError),
        (400, {"error_code": "invalid_cursor", "message": "bad cursor"}, ValidationError),
        (422, {"error_code": "validation_failed", "message": "invalid body"}, ValidationError),
        (404, {"error_code": "not_found", "message": "missing"}, NotFoundError),
        (409, {"error_code": "idempotency_key_conflict", "message": "conflict"}, ConflictError),
        (429, {"error_code": "api_daily_cap_reached", "message": "cap"}, RateLimitError),
        (503, {"error_code": "query_execution_unavailable", "message": "down"}, ServerError),
    ]
    for status, body, expected_exc in cases:
        client = _sync_client(
            lambda _req, s=status, b=body: httpx.Response(
                s,
                json=b,
                headers={"Retry-After": "7"} if s == 429 else None,
            ),
            max_retries=0,
        )
        with pytest.raises(expected_exc) as exc_info:
            client.get(TASK_ID)
        if expected_exc is RateLimitError:
            assert isinstance(exc_info.value, RateLimitError)
            assert exc_info.value.retry_after == 7.0


def test_timeout_error_is_both_harnyx_and_builtin_timeout() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("read timed out", request=request)

    client = _sync_client(handler, max_retries=0)
    with pytest.raises(TimeoutError) as exc_info:
        client.get(TASK_ID)
    assert isinstance(exc_info.value, HarnyxError)
    assert isinstance(exc_info.value, builtins.TimeoutError)


def _noop_sleep(_seconds: float) -> None:
    return None


def test_run_polling_completed_with_sparse_citations_and_provenance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("harnyx._client.time.sleep", _noop_sleep)
    step = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal step
        step += 1
        if request.method == "POST":
            return httpx.Response(202, json=_task_payload(status="queued"))
        if step == 2:
            return httpx.Response(200, json=_task_payload(status="in_progress"))
        return httpx.Response(
            200,
            json=_task_payload(
                status="completed",
                output="Grounded answer [[1]]",
                citations=[
                    {"url": "https://example.com", "title": "Example", "excerpts": ["Quote"]},
                    None,
                ],
                executed_by={
                    "kind": "hosted",
                    "artifact_id": ARTIFACT_ID,
                    "fallback_used": False,
                },
                credits_charged="0.10",
            ),
        )

    client = _sync_client(handler)
    task = client.run("Compare Pinecone and Weaviate Cloud.", poll_interval=0.01)
    assert task.status == "completed"
    assert task.output == "Grounded answer [[1]]"
    assert task.credits_charged == "0.10"
    assert task.citations is not None
    assert len(task.citations) == 2
    assert task.citations[0] is not None and task.citations[0].url == "https://example.com"
    assert task.citations[1] is None
    assert isinstance(task.executed_by, HostedExecutionProvenance)
    assert task.executed_by.artifact_id == ARTIFACT_ID


def test_run_raises_insufficient_credits_and_task_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("harnyx._client.time.sleep", _noop_sleep)

    def credits_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(202, json=_task_payload(status="queued"))
        return httpx.Response(
            200,
            json=_task_payload(
                status="failed",
                error={
                    "code": "insufficient_credits",
                    "message": "The account has insufficient credits to run this research task.",
                },
                credits_charged="0.00",
            ),
        )

    client = _sync_client(credits_handler)
    with pytest.raises(InsufficientCreditsError) as exc_info:
        client.run("Check credits", poll_interval=0.01)
    assert isinstance(exc_info.value, TaskFailedError)
    assert exc_info.value.code == "insufficient_credits"
    assert exc_info.value.task is not None
    assert exc_info.value.task.credits_charged == "0.00"

    # raise_on_failure=False returns failed task cleanly
    failed_task = client.run("Check credits", poll_interval=0.01, raise_on_failure=False)
    assert failed_task.status == "failed"


def test_stream_reconnects_after_eof_and_deduplicates_regressed_tool_calls() -> None:
    attempts = 0
    snapshot_payload = json.dumps(
        {"type": "task.snapshot", "task_id": TASK_ID, "task": _task_payload(status="in_progress")}
    )
    tc_started = json.dumps(
        {
            "type": "tool_call.started",
            "task_id": TASK_ID,
            "call_id": "call-1",
            "tool": "search_web",
            "started_at": "2026-12-21T06:00:01Z",
            "finished_at": None,
            "outcome": None,
        }
    )
    tc_completed = json.dumps(
        {
            "type": "tool_call.completed",
            "task_id": TASK_ID,
            "call_id": "call-1",
            "tool": "search_web",
            "started_at": "2026-12-21T06:00:01Z",
            "finished_at": "2026-12-21T06:00:02Z",
            "outcome": "ok",
        }
    )
    task_completed = json.dumps(
        {
            "type": "task.completed",
            "task_id": TASK_ID,
            "task": _task_payload(
                status="completed",
                runtime="network",
                output="Done",
                executed_by={"kind": "network", "miner_hotkey": "5FHneW46", "fallback_used": False},
                credits_charged="0.10",
            ),
        }
    )

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        assert request.headers["Accept"] == "text/event-stream"
        if attempts == 1:
            # Simulates 300s server stream close before terminal event
            body = (
                ": ping\n\n"
                f"event: task.snapshot\ndata: {snapshot_payload}\n\n"
                f"event: tool_call.started\ndata: {tc_started}\n\n"
                f"event: tool_call.completed\ndata: {tc_completed}\n\n"
            )
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, content=body)
        # Reconnect replays a stale tool_call.started for call-1 (must be suppressed) then completes
        body = (
            ": ping\n\n"
            f"event: tool_call.started\ndata: {tc_started}\n\n"
            f"event: task.completed\ndata: {task_completed}\n\n"
        )
        return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, content=body)

    client = _sync_client(handler)
    events = list(client.stream(TASK_ID))
    assert attempts == 2
    assert [e.type for e in events] == [
        "task.snapshot",
        "tool_call.started",
        "tool_call.completed",
        "task.completed",
    ]
    final_event = events[-1]
    assert final_event.type == "task.completed"
    assert isinstance(final_event.task.executed_by, NetworkExecutionProvenance)


def test_upload_input_computes_sha256_and_omits_bearer_on_s3_put(tmp_path: Path) -> None:
    content = b"hello harnyx research input"
    expected_sha = hashlib.sha256(content).hexdigest()
    file_path = tmp_path / "brief.txt"
    file_path.write_bytes(content)

    requests_seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests_seen.append(request)
        if request.url.host == "api.harnyx.ai":
            payload = json.loads(request.content)
            assert payload == {
                "filename": "brief.txt",
                "size_bytes": len(content),
                "sha256": expected_sha,
            }
            assert request.headers["Authorization"] == "Bearer hnx_test_key"
            return httpx.Response(
                201,
                json={
                    "file_id": FILE_ID,
                    "upload_url": "https://s3.example.com/bucket/key?X-Amz-Signature=abc",
                    "headers": {
                        "x-amz-checksum-sha256": "dummy",
                        "if-none-match": "*",
                    },
                },
            )
        assert request.method == "PUT"
        assert request.url.host == "s3.example.com"
        assert "authorization" not in {k.lower() for k in request.headers}
        assert request.headers["if-none-match"] == "*"
        assert request.content == content
        return httpx.Response(200)

    client = _sync_client(handler)
    uploaded = client.upload_input(file_path)
    assert uploaded.file_id == FILE_ID
    assert uploaded.filename == "brief.txt"
    assert uploaded.size_bytes == len(content)
    assert uploaded.sha256 == expected_sha
    assert len(requests_seen) == 2


def test_list_and_champions() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/research/tasks":
            assert request.url.params["limit"] == "10"
            assert request.url.params["cursor"] == "cur_1"
            return httpx.Response(
                200,
                json={
                    "items": [
                        {
                            "id": TASK_ID,
                            "input_preview": "Compare...",
                            "status": "completed",
                            "created_at": "2026-12-21T06:00:00Z",
                            "finished_at": "2026-12-21T06:01:00Z",
                        }
                    ],
                    "next_cursor": "cur_2",
                },
            )
        if request.url.path == "/v1/research/champions":
            return httpx.Response(
                200,
                json=[
                    {
                        "artifact_id": ARTIFACT_ID,
                        "inventory": {
                            "models": [
                                {
                                    "model_id": "deepseek/deepseek-r1",
                                    "providers": ["openrouter"],
                                    "provider_unresolved": False,
                                }
                            ],
                            "unavailable_reason": None,
                        },
                        "benchmark_medians": {
                            "draco": 0.72,
                            "deepsearchqa": 0.81,
                            "browsecomp": None,
                        },
                    }
                ],
            )
        raise AssertionError(f"unexpected path {request.url.path}")

    client = _sync_client(handler)
    page = client.list(limit=10, cursor="cur_1")
    assert len(page.items) == 1
    assert page.next_cursor == "cur_2"

    champions = client.champions()
    assert len(champions) == 1
    assert champions[0].artifact_id == ARTIFACT_ID
    assert champions[0].benchmark_medians.deepsearchqa == 0.81


async def test_async_run_with_streaming_callback_and_upload() -> None:
    seen_events: list[str] = []
    stream_calls = 0

    completed_event = json.dumps(
        {
            "type": "task.completed",
            "task_id": TASK_ID,
            "task": _task_payload(
                status="completed",
                mode="fast",
                runtime="hosted",
                output="Fast result",
                credits_charged="0.02",
            ),
        }
    )

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal stream_calls
        if request.url.path == "/v1/research/tasks/input-uploads":
            return httpx.Response(
                201,
                json={
                    "file_id": FILE_ID,
                    "upload_url": "https://s3.example.com/upload",
                    "headers": {"if-none-match": "*"},
                },
            )
        if request.url.host == "s3.example.com":
            assert "authorization" not in {k.lower() for k in request.headers}
            return httpx.Response(200)
        if request.method == "POST" and request.url.path == "/v1/research/tasks":
            body = json.loads(request.content)
            assert body["mode"] == "fast"
            assert body["input_file_ids"] == [FILE_ID]
            return httpx.Response(202, json=_task_payload(status="queued", mode="fast"))
        if request.method == "GET" and request.headers.get("Accept") == "text/event-stream":
            stream_calls += 1
            if stream_calls == 1:
                return httpx.Response(
                    200, headers={"Content-Type": "text/event-stream"}, content=": ping\n\n"
                )
            return httpx.Response(
                200,
                headers={"Content-Type": "text/event-stream"},
                content=f"event: task.completed\ndata: {completed_event}\n\n",
            )
        raise AssertionError(f"unexpected request {request.method} {request.url}")

    async def on_event(event: ResearchTaskEvent) -> None:
        seen_events.append(event.type)

    async with _async_client(handler) as client:
        uploaded = await client.upload_input(b"async bytes", filename="doc.txt")
        task = await client.run(
            "Summarize input/doc.txt",
            mode="fast",
            input_file_ids=[uploaded.file_id],
            on_event=on_event,
        )

    assert stream_calls == 2
    assert seen_events == ["task.completed"]
    assert task.output == "Fast result"
    assert task.mode == "fast"


def test_upload_input_rejects_reservation_authorization_header() -> None:
    s3_called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal s3_called
        if request.url.host == "api.harnyx.ai":
            return httpx.Response(
                201,
                json={
                    "file_id": FILE_ID,
                    "upload_url": "https://s3.example.com/upload",
                    "headers": {"Authorization": "Bearer leaked"},
                },
            )
        s3_called = True
        return httpx.Response(200)

    client = _sync_client(handler)
    with pytest.raises(ValidationError) as exc_info:
        client.upload_input(b"secret", filename="secret.txt")
    assert exc_info.value.error_code == "invalid_upload_headers"
    assert s3_called is False


def test_upload_input_strips_injected_client_default_authorization_and_rejects_307() -> None:
    seen_s3_headers: list[dict[str, str]] = []

    def ok_handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "api.harnyx.ai":
            return httpx.Response(
                201,
                json={
                    "file_id": FILE_ID,
                    "upload_url": "https://s3.example.com/upload",
                    "headers": {"if-none-match": "*"},
                },
            )
        seen_s3_headers.append({k.lower(): v for k, v in request.headers.items()})
        return httpx.Response(200)

    injected = httpx.Client(
        transport=httpx.MockTransport(ok_handler),
        headers={"Authorization": "Bearer default-secret"},
        auth=httpx.BasicAuth("user", "pass"),
    )
    client = Harnyx(api_key="hnx_test_key", http_client=injected)
    uploaded = client.upload_input(b"payload", filename="doc.txt")
    assert uploaded.file_id == FILE_ID
    assert "authorization" not in seen_s3_headers[0]
    assert seen_s3_headers[0]["if-none-match"] == "*"

    def redirect_handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "api.harnyx.ai":
            return httpx.Response(
                201,
                json={
                    "file_id": FILE_ID,
                    "upload_url": "https://s3.example.com/upload",
                    "headers": {"if-none-match": "*"},
                },
            )
        return httpx.Response(307, headers={"Location": "https://other.example.com/upload"})

    redirect_client = _sync_client(redirect_handler)
    with pytest.raises(HarnyxError) as exc_info:
        redirect_client.upload_input(b"payload", filename="doc.txt")
    assert getattr(exc_info.value, "status_code", None) == 307


async def test_async_upload_input_strips_injected_default_authorization() -> None:
    seen_s3_headers: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "api.harnyx.ai":
            return httpx.Response(
                201,
                json={
                    "file_id": FILE_ID,
                    "upload_url": "https://s3.example.com/upload",
                    "headers": {"if-none-match": "*"},
                },
            )
        seen_s3_headers.append({k.lower(): v for k, v in request.headers.items()})
        return httpx.Response(200)

    injected = httpx.AsyncClient(
        transport=httpx.MockTransport(handler),
        headers={"Authorization": "Bearer default-async-secret"},
        auth=httpx.BasicAuth("user", "pass"),
    )
    async with AsyncHarnyx(api_key="hnx_test_key", http_client=injected) as client:
        uploaded = await client.upload_input(b"payload", filename="doc.txt")
    assert uploaded.file_id == FILE_ID
    assert "authorization" not in seen_s3_headers[0]


def test_stream_bounds_premature_eof_while_allowing_event_bearing_renewals(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("harnyx._client.time.sleep", _noop_sleep)

    # Immediate empty EOF with max_retries=1 must stop after 2 attempts.
    empty_attempts = 0

    def empty_eof_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal empty_attempts
        empty_attempts += 1
        return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, content="")

    bounded_client = _sync_client(empty_eof_handler, max_retries=1)
    with pytest.raises(HarnyxError, match="Stream ended prematurely"):
        list(bounded_client.stream(TASK_ID))
    assert empty_attempts == 2

    # Normal event-bearing renewals reset failure count and succeed across > 1+max_retries streams.
    renewal_attempts = 0
    snapshot = json.dumps(
        {"type": "task.snapshot", "task_id": TASK_ID, "task": _task_payload(status="in_progress")}
    )
    completed = json.dumps(
        {
            "type": "task.completed",
            "task_id": TASK_ID,
            "task": _task_payload(status="completed", output="Done", credits_charged="0.10"),
        }
    )

    def renewal_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal renewal_attempts
        renewal_attempts += 1
        if renewal_attempts <= 3:
            return httpx.Response(
                200,
                headers={"Content-Type": "text/event-stream"},
                content=f"event: task.snapshot\ndata: {snapshot}\n\n",
            )
        return httpx.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            content=f"event: task.completed\ndata: {completed}\n\n",
        )

    renewal_client = _sync_client(renewal_handler, max_retries=1)
    events = list(renewal_client.stream(TASK_ID))
    assert renewal_attempts == 4
    assert events[-1].type == "task.completed"

    # Mid-stream body read error after yielding an event is STILL bounded by max_retries.
    broken_attempts = 0
    snapshot_bytes = f"event: task.snapshot\ndata: {snapshot}\n\n".encode()

    class _FailingStream(httpx.SyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            yield snapshot_bytes
            raise httpx.ReadError("connection reset mid-stream")

    def broken_body_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal broken_attempts
        broken_attempts += 1
        return httpx.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            stream=_FailingStream(),
        )

    broken_client = _sync_client(broken_body_handler, max_retries=1)
    broken_events: list[str] = []
    with pytest.raises(HarnyxError, match="Stream connection failed"):
        for event in broken_client.stream(TASK_ID):
            broken_events.append(event.type)
    assert broken_events == ["task.snapshot", "task.snapshot"]
    assert broken_attempts == 2


async def test_async_stream_bounds_snapshot_then_mid_stream_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def _async_noop_sleep(_seconds: float) -> None:
        return None

    monkeypatch.setattr("harnyx._client.asyncio.sleep", _async_noop_sleep)

    attempts = 0
    snapshot = json.dumps(
        {"type": "task.snapshot", "task_id": TASK_ID, "task": _task_payload(status="in_progress")}
    )
    snapshot_bytes = f"event: task.snapshot\ndata: {snapshot}\n\n".encode()

    class _AsyncFailingStream(httpx.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield snapshot_bytes
            raise httpx.ReadError("connection reset mid-stream")

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        return httpx.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            stream=_AsyncFailingStream(),
        )

    seen_events: list[str] = []
    async with _async_client(handler, max_retries=1) as client:
        with pytest.raises(HarnyxError, match="Stream connection failed"):
            async for event in client.stream(TASK_ID):
                seen_events.append(event.type)

    assert seen_events == ["task.snapshot", "task.snapshot"]
    assert attempts == 2


def test_wait_propagates_deadline_into_get_retry_sleep() -> None:
    def retry_after_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            429,
            headers={"Retry-After": "60"},
            json={"error_code": "rate_limit_exceeded", "message": "rate limited"},
        )

    client = _sync_client(retry_after_handler, max_retries=3)
    import time

    started = time.monotonic()
    with pytest.raises(TimeoutError):
        client.wait(TASK_ID, poll_interval=0.01, timeout=0.05)
    elapsed = time.monotonic() - started
    assert elapsed < 0.5


async def test_async_wait_propagates_deadline_into_get_retry_sleep() -> None:
    def retry_after_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            429,
            headers={"Retry-After": "60"},
            json={"error_code": "rate_limit_exceeded", "message": "rate limited"},
        )

    client = _async_client(retry_after_handler, max_retries=3)
    import time

    started = time.monotonic()
    with pytest.raises(TimeoutError):
        await client.wait(TASK_ID, poll_interval=0.01, timeout=0.05)
    elapsed = time.monotonic() - started
    assert elapsed < 0.5



SHARE_LINKS = {"url": "https://harnyx.ai/r/token", "json_url": "https://harnyx.ai/r/token.json"}


def _share_handler(seen: list[tuple[str, str, bytes]]) -> Callable[[httpx.Request], httpx.Response]:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path, request.content))
        if request.method == "DELETE":
            return httpx.Response(204)
        if request.url.path.endswith("/share"):
            return httpx.Response(200, json=SHARE_LINKS)
        extra = {"share_url": SHARE_LINKS["url"], "json_url": SHARE_LINKS["json_url"]}
        return httpx.Response(202, json=_task_payload(status="completed", extra=extra))

    return handler


def _assert_share_requests(seen: list[tuple[str, str, bytes]]) -> None:
    assert json.loads(seen[0][2]) == {"input": "Share me", "share": True}
    path = f"/v1/research/tasks/{TASK_ID}/share"
    assert seen[1:] == [("POST", path, b""), ("DELETE", path, b"")]


def test_share_and_revoke() -> None:
    seen: list[tuple[str, str, bytes]] = []
    client = _sync_client(_share_handler(seen))
    task = client.run("Share me", share=True)
    assert (task.share_url, task.json_url) == (SHARE_LINKS["url"], SHARE_LINKS["json_url"])
    assert client.share(TASK_ID) == ReceiptLinks(**SHARE_LINKS)
    client.revoke_share(TASK_ID)
    _assert_share_requests(seen)


async def test_async_share_and_revoke() -> None:
    seen: list[tuple[str, str, bytes]] = []
    async with _async_client(_share_handler(seen)) as client:
        task = await client.run("Share me", share=True)
        assert (task.share_url, task.json_url) == (SHARE_LINKS["url"], SHARE_LINKS["json_url"])
        assert await client.share(TASK_ID) == ReceiptLinks(**SHARE_LINKS)
        await client.revoke_share(TASK_ID)
    _assert_share_requests(seen)
