from __future__ import annotations

import asyncio
import inspect
import os
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator, Mapping, Sequence
from types import TracebackType
from typing import IO, Any
from uuid import UUID, uuid4

import httpx
from pydantic import TypeAdapter

from harnyx._base import (
    DEFAULT_MAX_POLL_INTERVAL,
    DEFAULT_MAX_RETRIES,
    DEFAULT_POLL_INTERVAL,
    DEFAULT_TIMEOUT,
    DEFAULT_WAIT_TIMEOUT,
    HEALTHY_STREAM_SECONDS,
    RETRYABLE_STATUS_CODES,
    build_api_error,
    build_api_headers,
    build_create_payload,
    compute_backoff,
    parse_retry_after,
    raise_if_task_failed,
    read_upload_payload,
    resolve_api_key,
    resolve_base_url,
    sanitize_upload_headers,
    validate_filename,
    validate_non_negative_int,
    validate_positive,
)
from harnyx._sse import SSELineParser, ToolCallTracker, parse_research_event
from harnyx.errors import HarnyxError, TimeoutError
from harnyx.models import (
    FallbackPolicy,
    InputUploadReservation,
    ReceiptLinks,
    ResearchChampion,
    ResearchMode,
    ResearchRuntime,
    ResearchTask,
    ResearchTaskEvent,
    ResearchTaskPage,
    ResearchTaskStateEvent,
    UploadedInput,
)

_CHAMPIONS_ADAPTER: TypeAdapter[list[ResearchChampion]] = TypeAdapter(list[ResearchChampion])
_TERMINAL_STATUSES = frozenset({"completed", "failed"})
_TERMINAL_EVENTS = frozenset({"task.completed", "task.failed"})


def _strip_authorization_header(request: httpx.Request) -> None:
    for header_name in list(request.headers.keys()):
        if header_name.lower() == "authorization":
            del request.headers[header_name]


class Harnyx:
    """Synchronous client for the Harnyx Research API."""

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str | None = None,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = DEFAULT_MAX_RETRIES,
        http_client: httpx.Client | None = None,
    ) -> None:
        self._api_key = resolve_api_key(api_key)
        self._base_url = resolve_base_url(base_url)
        self._timeout = validate_positive("timeout", timeout)
        self._max_retries = validate_non_negative_int("max_retries", max_retries)
        self._owns_client = http_client is None
        self._client = (
            http_client
            if http_client is not None
            else httpx.Client(timeout=self._timeout)
        )

    def __enter__(self) -> Harnyx:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> None:
        self.close()

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def create(
        self,
        input: str,
        *,
        mode: ResearchMode | None = None,
        runtime: ResearchRuntime | None = None,
        fallback: FallbackPolicy | None = None,
        artifact_id: str | UUID | None = None,
        output_schema: Mapping[str, Any] | None = None,
        post_processing: bool | None = None,
        share: bool | None = None,
        input_file_ids: Sequence[str | UUID] | None = None,
        idempotency_key: str | None = None,
    ) -> ResearchTask:
        payload = build_create_payload(
            input=input,
            mode=mode,
            runtime=runtime,
            fallback=fallback,
            artifact_id=artifact_id,
            output_schema=output_schema,
            post_processing=post_processing,
            share=share,
            input_file_ids=input_file_ids,
        )
        key = idempotency_key if idempotency_key is not None else str(uuid4())
        response = self._request(
            "POST",
            "/v1/research/tasks",
            json_body=payload,
            extra_headers={"Idempotency-Key": key},
        )
        return ResearchTask.model_validate(response.json())

    def get(self, task_id: str | UUID) -> ResearchTask:
        return self._get_task(task_id)

    def _get_task(
        self,
        task_id: str | UUID,
        *,
        deadline: float | None = None,
    ) -> ResearchTask:
        response = self._request("GET", f"/v1/research/tasks/{task_id}", deadline=deadline)
        return ResearchTask.model_validate(response.json())

    def share(self, task_id: str | UUID) -> ReceiptLinks:
        """Publish a completed task, or return its existing public links."""
        response = self._request("POST", f"/v1/research/tasks/{task_id}/share")
        return ReceiptLinks.model_validate(response.json())

    def revoke_share(self, task_id: str | UUID) -> None:
        """Revoke a task's public links. Succeeds if the task is not shared."""
        self._request("DELETE", f"/v1/research/tasks/{task_id}/share")

    def list(
        self,
        *,
        limit: int = 50,
        cursor: str | None = None,
    ) -> ResearchTaskPage:
        params: dict[str, Any] = {"limit": limit}
        if cursor is not None:
            params["cursor"] = cursor
        response = self._request("GET", "/v1/research/tasks", params=params)
        return ResearchTaskPage.model_validate(response.json())

    def wait(
        self,
        task_id: str | UUID,
        *,
        poll_interval: float = DEFAULT_POLL_INTERVAL,
        max_poll_interval: float = DEFAULT_MAX_POLL_INTERVAL,
        timeout: float = DEFAULT_WAIT_TIMEOUT,
        raise_on_failure: bool = True,
    ) -> ResearchTask:
        interval = validate_positive("poll_interval", poll_interval)
        max_interval = max(interval, validate_positive("max_poll_interval", max_poll_interval))
        deadline = time.monotonic() + validate_positive("timeout", timeout)

        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(
                    f"Timed out after {timeout}s waiting for research task {task_id}"
                )
            task = self._get_task(task_id, deadline=deadline)
            if task.status in _TERMINAL_STATUSES:
                if raise_on_failure:
                    raise_if_task_failed(task)
                return task
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(
                    f"Timed out after {timeout}s waiting for research task {task_id}"
                )
            time.sleep(min(interval, remaining))
            interval = min(interval * 1.5, max_interval)

    def stream(
        self,
        task_id: str | UUID,
        *,
        include_raw_tool_calls: bool = False,
        timeout: float = DEFAULT_WAIT_TIMEOUT,
    ) -> Iterator[ResearchTaskEvent]:
        task_id_str = str(task_id)
        deadline = time.monotonic() + validate_positive("timeout", timeout)
        url = f"{self._base_url}/v1/research/tasks/{task_id_str}"
        params: dict[str, Any] = {}
        if include_raw_tool_calls:
            params["include_raw_tool_calls"] = "true"
        headers = build_api_headers(
            self._api_key,
            extra={"Accept": "text/event-stream"},
        )
        tracker = ToolCallTracker()
        consecutive_errors = 0

        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(
                    f"Timed out after {timeout}s streaming research task {task_id_str}"
                )

            attempt_started = time.monotonic()
            request_timeout = httpx.Timeout(
                connect=min(self._timeout, remaining),
                read=min(max(self._timeout, 45.0), remaining),
                write=min(self._timeout, remaining),
                pool=min(self._timeout, remaining),
            )
            try:
                with self._client.stream(
                    "GET",
                    url,
                    params=params,
                    headers=headers,
                    timeout=request_timeout,
                ) as response:
                    if response.status_code >= 400:
                        response.read()
                        if (
                            response.status_code in RETRYABLE_STATUS_CODES
                            and consecutive_errors < self._max_retries
                        ):
                            delay = compute_backoff(
                                consecutive_errors,
                                parse_retry_after(response.headers),
                            )
                            consecutive_errors += 1
                            self._sleep_before_deadline(delay, deadline, timeout, task_id_str)
                            continue
                        raise build_api_error(response)

                    parser = SSELineParser()
                    events_in_attempt = 0

                    for line in response.iter_lines():
                        if time.monotonic() >= deadline:
                            raise TimeoutError(
                                f"Timed out after {timeout}s streaming research task {task_id_str}"
                            )
                        frame = parser.feed_line(line)
                        if frame is None:
                            continue
                        event = parse_research_event(frame, expected_task_id=task_id_str)
                        events_in_attempt += 1
                        if tracker.should_emit(event):
                            yield event
                        if event.type in _TERMINAL_EVENTS:
                            return

                    trailing = parser.flush()
                    if trailing is not None:
                        event = parse_research_event(trailing, expected_task_id=task_id_str)
                        events_in_attempt += 1
                        if tracker.should_emit(event):
                            yield event
                        if event.type in _TERMINAL_EVENTS:
                            return

                    # Normal renewal: events arrived or stream stayed open past healthy threshold.
                    stream_elapsed = time.monotonic() - attempt_started
                    if events_in_attempt > 0 or stream_elapsed >= HEALTHY_STREAM_SECONDS:
                        consecutive_errors = 0
                        continue

                    # Premature empty EOF: bound reconnect attempts by max_retries with backoff.
                    if consecutive_errors >= self._max_retries:
                        raise HarnyxError(
                            f"Stream ended prematurely before research task {task_id_str} settled"
                        )
                    delay = compute_backoff(consecutive_errors)
                    consecutive_errors += 1
                    self._sleep_before_deadline(delay, deadline, timeout, task_id_str)
                    continue
            except httpx.TimeoutException as exc:
                if time.monotonic() >= deadline or consecutive_errors >= self._max_retries:
                    raise TimeoutError(
                        f"Timed out streaming research task {task_id_str}"
                    ) from exc
                delay = compute_backoff(consecutive_errors)
                consecutive_errors += 1
                self._sleep_before_deadline(delay, deadline, timeout, task_id_str)
            except httpx.TransportError as exc:
                if consecutive_errors >= self._max_retries:
                    raise HarnyxError(
                        f"Stream connection failed for task {task_id_str}: {exc}"
                    ) from exc
                delay = compute_backoff(consecutive_errors)
                consecutive_errors += 1
                self._sleep_before_deadline(delay, deadline, timeout, task_id_str)

    def run(
        self,
        input: str,
        *,
        mode: ResearchMode | None = None,
        runtime: ResearchRuntime | None = None,
        fallback: FallbackPolicy | None = None,
        artifact_id: str | UUID | None = None,
        output_schema: Mapping[str, Any] | None = None,
        post_processing: bool | None = None,
        share: bool | None = None,
        input_file_ids: Sequence[str | UUID] | None = None,
        idempotency_key: str | None = None,
        poll_interval: float = DEFAULT_POLL_INTERVAL,
        timeout: float = DEFAULT_WAIT_TIMEOUT,
        on_event: Callable[[ResearchTaskEvent], Any] | None = None,
        include_raw_tool_calls: bool = False,
        raise_on_failure: bool = True,
    ) -> ResearchTask:
        task = self.create(
            input,
            mode=mode,
            runtime=runtime,
            fallback=fallback,
            artifact_id=artifact_id,
            output_schema=output_schema,
            post_processing=post_processing,
            share=share,
            input_file_ids=input_file_ids,
            idempotency_key=idempotency_key,
        )
        if task.status in _TERMINAL_STATUSES and on_event is None:
            if raise_on_failure:
                raise_if_task_failed(task)
            return task

        if on_event is not None:
            final_task: ResearchTask | None = None
            for event in self.stream(
                task.id,
                include_raw_tool_calls=include_raw_tool_calls,
                timeout=timeout,
            ):
                on_event(event)
                if isinstance(event, ResearchTaskStateEvent) and event.type in _TERMINAL_EVENTS:
                    final_task = event.task
            if final_task is None:
                final_task = self.get(task.id)
            if raise_on_failure:
                raise_if_task_failed(final_task)
            return final_task

        return self.wait(
            task.id,
            poll_interval=poll_interval,
            timeout=timeout,
            raise_on_failure=raise_on_failure,
        )

    def reserve_input_upload(
        self,
        *,
        filename: str,
        size_bytes: int,
        sha256: str,
    ) -> InputUploadReservation:
        clean_name = validate_filename(filename)
        if size_bytes < 0:
            raise ValueError("size_bytes must be >= 0")
        response = self._request(
            "POST",
            "/v1/research/tasks/input-uploads",
            json_body={
                "filename": clean_name,
                "size_bytes": size_bytes,
                "sha256": sha256,
            },
        )
        return InputUploadReservation.model_validate(response.json())

    def upload_input(
        self,
        file: str | os.PathLike[str] | bytes | bytearray | memoryview | IO[bytes],
        *,
        filename: str | None = None,
    ) -> UploadedInput:
        clean_name, data, digest = read_upload_payload(file, filename=filename)
        reservation = self.reserve_input_upload(
            filename=clean_name,
            size_bytes=len(data),
            sha256=digest,
        )
        # Reject reservation-supplied Authorization and strip any client default Authorization.
        upload_headers = sanitize_upload_headers(reservation.headers)
        put_request = self._client.build_request(
            "PUT",
            reservation.upload_url,
            content=data,
            headers=upload_headers,
            timeout=self._timeout,
        )
        _strip_authorization_header(put_request)
        try:
            put_response = self._client.send(
                put_request,
                auth=None,
                follow_redirects=False,
            )
        except httpx.TimeoutException as exc:
            raise TimeoutError(f"Timed out uploading input file {clean_name!r}") from exc
        except httpx.TransportError as exc:
            raise HarnyxError(f"Failed uploading input file {clean_name!r}: {exc}") from exc

        if not (200 <= put_response.status_code < 300):
            raise build_api_error(put_response)

        return UploadedInput(
            file_id=reservation.file_id,
            filename=clean_name,
            size_bytes=len(data),
            sha256=digest,
        )

    def champions(self) -> list[ResearchChampion]:
        response = self._request("GET", "/v1/research/champions")
        return _CHAMPIONS_ADAPTER.validate_python(response.json())

    def _request(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
        json_body: Mapping[str, Any] | None = None,
        extra_headers: Mapping[str, str] | None = None,
        deadline: float | None = None,
    ) -> httpx.Response:
        url = f"{self._base_url}{path}"
        headers = build_api_headers(self._api_key, extra=extra_headers)

        for attempt in range(self._max_retries + 1):
            attempt_timeout = self._timeout
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(f"Request timed out: {method} {path}")
                attempt_timeout = min(self._timeout, remaining)

            try:
                response = self._client.request(
                    method,
                    url,
                    params=params,
                    json=json_body,
                    headers=headers,
                    timeout=attempt_timeout,
                )
            except httpx.TimeoutException as exc:
                if attempt >= self._max_retries:
                    raise TimeoutError(f"Request timed out: {method} {path}") from exc
                self._sleep_for_retry(compute_backoff(attempt), deadline, method, path)
                continue
            except httpx.TransportError as exc:
                if attempt >= self._max_retries:
                    raise HarnyxError(f"Network error during {method} {path}: {exc}") from exc
                self._sleep_for_retry(compute_backoff(attempt), deadline, method, path)
                continue

            if response.status_code in RETRYABLE_STATUS_CODES and attempt < self._max_retries:
                delay = compute_backoff(attempt, parse_retry_after(response.headers))
                self._sleep_for_retry(delay, deadline, method, path)
                continue

            if response.status_code >= 400:
                raise build_api_error(response)

            return response

        raise AssertionError("unreachable")

    @staticmethod
    def _sleep_for_retry(
        delay: float,
        deadline: float | None,
        method: str,
        path: str,
    ) -> None:
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or delay >= remaining:
                raise TimeoutError(f"Request timed out: {method} {path}")
        time.sleep(delay)

    @staticmethod
    def _sleep_before_deadline(
        delay: float,
        deadline: float,
        total_timeout: float,
        task_id: str,
    ) -> None:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or delay >= remaining:
            raise TimeoutError(
                f"Timed out after {total_timeout}s streaming research task {task_id}"
            )
        time.sleep(delay)


class AsyncHarnyx:
    """Asynchronous client for the Harnyx Research API."""

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str | None = None,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = DEFAULT_MAX_RETRIES,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._api_key = resolve_api_key(api_key)
        self._base_url = resolve_base_url(base_url)
        self._timeout = validate_positive("timeout", timeout)
        self._max_retries = validate_non_negative_int("max_retries", max_retries)
        self._owns_client = http_client is None
        self._client = (
            http_client
            if http_client is not None
            else httpx.AsyncClient(timeout=self._timeout)
        )

    async def __aenter__(self) -> AsyncHarnyx:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    async def create(
        self,
        input: str,
        *,
        mode: ResearchMode | None = None,
        runtime: ResearchRuntime | None = None,
        fallback: FallbackPolicy | None = None,
        artifact_id: str | UUID | None = None,
        output_schema: Mapping[str, Any] | None = None,
        post_processing: bool | None = None,
        share: bool | None = None,
        input_file_ids: Sequence[str | UUID] | None = None,
        idempotency_key: str | None = None,
    ) -> ResearchTask:
        payload = build_create_payload(
            input=input,
            mode=mode,
            runtime=runtime,
            fallback=fallback,
            artifact_id=artifact_id,
            output_schema=output_schema,
            post_processing=post_processing,
            share=share,
            input_file_ids=input_file_ids,
        )
        key = idempotency_key if idempotency_key is not None else str(uuid4())
        response = await self._request(
            "POST",
            "/v1/research/tasks",
            json_body=payload,
            extra_headers={"Idempotency-Key": key},
        )
        return ResearchTask.model_validate(response.json())

    async def get(self, task_id: str | UUID) -> ResearchTask:
        return await self._get_task(task_id)

    async def _get_task(
        self,
        task_id: str | UUID,
        *,
        deadline: float | None = None,
    ) -> ResearchTask:
        response = await self._request("GET", f"/v1/research/tasks/{task_id}", deadline=deadline)
        return ResearchTask.model_validate(response.json())

    async def share(self, task_id: str | UUID) -> ReceiptLinks:
        """Publish a completed task, or return its existing public links."""
        response = await self._request("POST", f"/v1/research/tasks/{task_id}/share")
        return ReceiptLinks.model_validate(response.json())

    async def revoke_share(self, task_id: str | UUID) -> None:
        """Revoke a task's public links. Succeeds if the task is not shared."""
        await self._request("DELETE", f"/v1/research/tasks/{task_id}/share")

    async def list(
        self,
        *,
        limit: int = 50,
        cursor: str | None = None,
    ) -> ResearchTaskPage:
        params: dict[str, Any] = {"limit": limit}
        if cursor is not None:
            params["cursor"] = cursor
        response = await self._request("GET", "/v1/research/tasks", params=params)
        return ResearchTaskPage.model_validate(response.json())

    async def wait(
        self,
        task_id: str | UUID,
        *,
        poll_interval: float = DEFAULT_POLL_INTERVAL,
        max_poll_interval: float = DEFAULT_MAX_POLL_INTERVAL,
        timeout: float = DEFAULT_WAIT_TIMEOUT,
        raise_on_failure: bool = True,
    ) -> ResearchTask:
        interval = validate_positive("poll_interval", poll_interval)
        max_interval = max(interval, validate_positive("max_poll_interval", max_poll_interval))
        deadline = time.monotonic() + validate_positive("timeout", timeout)

        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(
                    f"Timed out after {timeout}s waiting for research task {task_id}"
                )
            task = await self._get_task(task_id, deadline=deadline)
            if task.status in _TERMINAL_STATUSES:
                if raise_on_failure:
                    raise_if_task_failed(task)
                return task
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(
                    f"Timed out after {timeout}s waiting for research task {task_id}"
                )
            await asyncio.sleep(min(interval, remaining))
            interval = min(interval * 1.5, max_interval)

    async def stream(
        self,
        task_id: str | UUID,
        *,
        include_raw_tool_calls: bool = False,
        timeout: float = DEFAULT_WAIT_TIMEOUT,
    ) -> AsyncIterator[ResearchTaskEvent]:
        task_id_str = str(task_id)
        deadline = time.monotonic() + validate_positive("timeout", timeout)
        url = f"{self._base_url}/v1/research/tasks/{task_id_str}"
        params: dict[str, Any] = {}
        if include_raw_tool_calls:
            params["include_raw_tool_calls"] = "true"
        headers = build_api_headers(
            self._api_key,
            extra={"Accept": "text/event-stream"},
        )
        tracker = ToolCallTracker()
        consecutive_errors = 0

        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(
                    f"Timed out after {timeout}s streaming research task {task_id_str}"
                )

            attempt_started = time.monotonic()
            request_timeout = httpx.Timeout(
                connect=min(self._timeout, remaining),
                read=min(max(self._timeout, 45.0), remaining),
                write=min(self._timeout, remaining),
                pool=min(self._timeout, remaining),
            )
            try:
                async with self._client.stream(
                    "GET",
                    url,
                    params=params,
                    headers=headers,
                    timeout=request_timeout,
                ) as response:
                    if response.status_code >= 400:
                        await response.aread()
                        if (
                            response.status_code in RETRYABLE_STATUS_CODES
                            and consecutive_errors < self._max_retries
                        ):
                            delay = compute_backoff(
                                consecutive_errors,
                                parse_retry_after(response.headers),
                            )
                            consecutive_errors += 1
                            await self._sleep_before_deadline(
                                delay, deadline, timeout, task_id_str
                            )
                            continue
                        raise build_api_error(response)

                    parser = SSELineParser()
                    events_in_attempt = 0

                    async for line in response.aiter_lines():
                        if time.monotonic() >= deadline:
                            raise TimeoutError(
                                f"Timed out after {timeout}s streaming research task {task_id_str}"
                            )
                        frame = parser.feed_line(line)
                        if frame is None:
                            continue
                        event = parse_research_event(frame, expected_task_id=task_id_str)
                        events_in_attempt += 1
                        if tracker.should_emit(event):
                            yield event
                        if event.type in _TERMINAL_EVENTS:
                            return

                    trailing = parser.flush()
                    if trailing is not None:
                        event = parse_research_event(trailing, expected_task_id=task_id_str)
                        events_in_attempt += 1
                        if tracker.should_emit(event):
                            yield event
                        if event.type in _TERMINAL_EVENTS:
                            return

                    stream_elapsed = time.monotonic() - attempt_started
                    if events_in_attempt > 0 or stream_elapsed >= HEALTHY_STREAM_SECONDS:
                        consecutive_errors = 0
                        continue

                    if consecutive_errors >= self._max_retries:
                        raise HarnyxError(
                            f"Stream ended prematurely before research task {task_id_str} settled"
                        )
                    delay = compute_backoff(consecutive_errors)
                    consecutive_errors += 1
                    await self._sleep_before_deadline(delay, deadline, timeout, task_id_str)
                    continue
            except httpx.TimeoutException as exc:
                if time.monotonic() >= deadline or consecutive_errors >= self._max_retries:
                    raise TimeoutError(
                        f"Timed out streaming research task {task_id_str}"
                    ) from exc
                delay = compute_backoff(consecutive_errors)
                consecutive_errors += 1
                await self._sleep_before_deadline(delay, deadline, timeout, task_id_str)
            except httpx.TransportError as exc:
                if consecutive_errors >= self._max_retries:
                    raise HarnyxError(
                        f"Stream connection failed for task {task_id_str}: {exc}"
                    ) from exc
                delay = compute_backoff(consecutive_errors)
                consecutive_errors += 1
                await self._sleep_before_deadline(delay, deadline, timeout, task_id_str)

    async def run(
        self,
        input: str,
        *,
        mode: ResearchMode | None = None,
        runtime: ResearchRuntime | None = None,
        fallback: FallbackPolicy | None = None,
        artifact_id: str | UUID | None = None,
        output_schema: Mapping[str, Any] | None = None,
        post_processing: bool | None = None,
        share: bool | None = None,
        input_file_ids: Sequence[str | UUID] | None = None,
        idempotency_key: str | None = None,
        poll_interval: float = DEFAULT_POLL_INTERVAL,
        timeout: float = DEFAULT_WAIT_TIMEOUT,
        on_event: Callable[[ResearchTaskEvent], Any | Awaitable[Any]] | None = None,
        include_raw_tool_calls: bool = False,
        raise_on_failure: bool = True,
    ) -> ResearchTask:
        task = await self.create(
            input,
            mode=mode,
            runtime=runtime,
            fallback=fallback,
            artifact_id=artifact_id,
            output_schema=output_schema,
            post_processing=post_processing,
            share=share,
            input_file_ids=input_file_ids,
            idempotency_key=idempotency_key,
        )
        if task.status in _TERMINAL_STATUSES and on_event is None:
            if raise_on_failure:
                raise_if_task_failed(task)
            return task

        if on_event is not None:
            final_task: ResearchTask | None = None
            async for event in self.stream(
                task.id,
                include_raw_tool_calls=include_raw_tool_calls,
                timeout=timeout,
            ):
                result = on_event(event)
                if inspect.isawaitable(result):
                    await result
                if isinstance(event, ResearchTaskStateEvent) and event.type in _TERMINAL_EVENTS:
                    final_task = event.task
            if final_task is None:
                final_task = await self.get(task.id)
            if raise_on_failure:
                raise_if_task_failed(final_task)
            return final_task

        return await self.wait(
            task.id,
            poll_interval=poll_interval,
            timeout=timeout,
            raise_on_failure=raise_on_failure,
        )

    async def reserve_input_upload(
        self,
        *,
        filename: str,
        size_bytes: int,
        sha256: str,
    ) -> InputUploadReservation:
        clean_name = validate_filename(filename)
        if size_bytes < 0:
            raise ValueError("size_bytes must be >= 0")
        response = await self._request(
            "POST",
            "/v1/research/tasks/input-uploads",
            json_body={
                "filename": clean_name,
                "size_bytes": size_bytes,
                "sha256": sha256,
            },
        )
        return InputUploadReservation.model_validate(response.json())

    async def upload_input(
        self,
        file: str | os.PathLike[str] | bytes | bytearray | memoryview | IO[bytes],
        *,
        filename: str | None = None,
    ) -> UploadedInput:
        clean_name, data, digest = read_upload_payload(file, filename=filename)
        reservation = await self.reserve_input_upload(
            filename=clean_name,
            size_bytes=len(data),
            sha256=digest,
        )
        upload_headers = sanitize_upload_headers(reservation.headers)
        put_request = self._client.build_request(
            "PUT",
            reservation.upload_url,
            content=data,
            headers=upload_headers,
            timeout=self._timeout,
        )
        _strip_authorization_header(put_request)
        try:
            put_response = await self._client.send(
                put_request,
                auth=None,
                follow_redirects=False,
            )
        except httpx.TimeoutException as exc:
            raise TimeoutError(f"Timed out uploading input file {clean_name!r}") from exc
        except httpx.TransportError as exc:
            raise HarnyxError(f"Failed uploading input file {clean_name!r}: {exc}") from exc

        if not (200 <= put_response.status_code < 300):
            raise build_api_error(put_response)

        return UploadedInput(
            file_id=reservation.file_id,
            filename=clean_name,
            size_bytes=len(data),
            sha256=digest,
        )

    async def champions(self) -> list[ResearchChampion]:
        response = await self._request("GET", "/v1/research/champions")
        return _CHAMPIONS_ADAPTER.validate_python(response.json())

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
        json_body: Mapping[str, Any] | None = None,
        extra_headers: Mapping[str, str] | None = None,
        deadline: float | None = None,
    ) -> httpx.Response:
        url = f"{self._base_url}{path}"
        headers = build_api_headers(self._api_key, extra=extra_headers)

        for attempt in range(self._max_retries + 1):
            attempt_timeout = self._timeout
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(f"Request timed out: {method} {path}")
                attempt_timeout = min(self._timeout, remaining)

            try:
                response = await self._client.request(
                    method,
                    url,
                    params=params,
                    json=json_body,
                    headers=headers,
                    timeout=attempt_timeout,
                )
            except httpx.TimeoutException as exc:
                if attempt >= self._max_retries:
                    raise TimeoutError(f"Request timed out: {method} {path}") from exc
                await self._sleep_for_retry(compute_backoff(attempt), deadline, method, path)
                continue
            except httpx.TransportError as exc:
                if attempt >= self._max_retries:
                    raise HarnyxError(f"Network error during {method} {path}: {exc}") from exc
                await self._sleep_for_retry(compute_backoff(attempt), deadline, method, path)
                continue

            if response.status_code in RETRYABLE_STATUS_CODES and attempt < self._max_retries:
                delay = compute_backoff(attempt, parse_retry_after(response.headers))
                await self._sleep_for_retry(delay, deadline, method, path)
                continue

            if response.status_code >= 400:
                raise build_api_error(response)

            return response

        raise AssertionError("unreachable")

    @staticmethod
    async def _sleep_for_retry(
        delay: float,
        deadline: float | None,
        method: str,
        path: str,
    ) -> None:
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or delay >= remaining:
                raise TimeoutError(f"Request timed out: {method} {path}")
        await asyncio.sleep(delay)

    @staticmethod
    async def _sleep_before_deadline(
        delay: float,
        deadline: float,
        total_timeout: float,
        task_id: str,
    ) -> None:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or delay >= remaining:
            raise TimeoutError(
                f"Timed out after {total_timeout}s streaming research task {task_id}"
            )
        await asyncio.sleep(delay)
