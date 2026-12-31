from __future__ import annotations

import hashlib
import os
import random
from collections.abc import Mapping, Sequence
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import IO, Any, cast
from uuid import UUID

import httpx

from harnyx._version import __version__
from harnyx.errors import (
    APIError,
    AuthenticationError,
    ConflictError,
    InsufficientCreditsError,
    NotFoundError,
    RateLimitError,
    ServerError,
    TaskFailedError,
    ValidationError,
)
from harnyx.models import (
    FallbackPolicy,
    ResearchMode,
    ResearchRuntime,
    ResearchTask,
)

DEFAULT_BASE_URL = "https://api.harnyx.ai"
DEFAULT_TIMEOUT = 60.0
DEFAULT_WAIT_TIMEOUT = 600.0
DEFAULT_POLL_INTERVAL = 2.0
DEFAULT_MAX_POLL_INTERVAL = 5.0
DEFAULT_MAX_RETRIES = 3
HEALTHY_STREAM_SECONDS = 30.0
MAX_UPLOAD_BYTES = 1024**3
RETRYABLE_STATUS_CODES = frozenset({429, 502, 503, 504})
USER_AGENT = f"harnyx-python/{__version__}"


def resolve_api_key(api_key: str | None) -> str:
    value = api_key if api_key is not None else os.environ.get("HARNYX_API_KEY")
    if value is None or not value.strip():
        raise AuthenticationError(
            "Missing Harnyx API key. Pass api_key=... or set HARNYX_API_KEY.",
            status_code=401,
            error_code="missing_authorization",
        )
    return value.strip()


def resolve_base_url(base_url: str | None) -> str:
    value = base_url if base_url is not None else os.environ.get("HARNYX_API_BASE_URL")
    raw = (value or DEFAULT_BASE_URL).strip()
    if not raw:
        raw = DEFAULT_BASE_URL
    return raw.rstrip("/")


def validate_positive(name: str, value: float) -> float:
    if value <= 0:
        raise ValueError(f"{name} must be greater than 0")
    return value


def validate_non_negative_int(name: str, value: int) -> int:
    if value < 0:
        raise ValueError(f"{name} must be >= 0")
    return value


def build_api_headers(
    api_key: str,
    *,
    extra: Mapping[str, str] | None = None,
) -> dict[str, str]:
    headers: dict[str, str] = {
        "Authorization": f"Bearer {api_key}",
        "User-Agent": USER_AGENT,
    }
    if extra:
        headers.update(extra)
    return headers


def build_create_payload(
    *,
    input: str,
    mode: ResearchMode | None = None,
    runtime: ResearchRuntime | None = None,
    fallback: FallbackPolicy | None = None,
    artifact_id: str | UUID | None = None,
    output_schema: Mapping[str, Any] | None = None,
    post_processing: bool | None = None,
    share: bool | None = None,
    input_file_ids: Sequence[str | UUID] | None = None,
    stream: bool | None = None,
    include_raw_tool_calls: bool | None = None,
) -> dict[str, Any]:
    if not input:
        raise ValueError("input must be a non-empty string")
    payload: dict[str, Any] = {"input": input}
    if mode is not None:
        payload["mode"] = mode
    if runtime is not None:
        payload["runtime"] = runtime
    if fallback is not None:
        payload["fallback"] = fallback
    if artifact_id is not None:
        payload["artifact_id"] = str(artifact_id)
    if output_schema is not None:
        payload["output_schema"] = dict(output_schema)
    if post_processing is not None:
        payload["post_processing"] = post_processing
    if share is not None:
        payload["share"] = share
    if input_file_ids is not None:
        payload["input_file_ids"] = [str(file_id) for file_id in input_file_ids]
    if stream is not None:
        payload["stream"] = stream
    if include_raw_tool_calls is not None:
        payload["include_raw_tool_calls"] = include_raw_tool_calls
    return payload


def parse_retry_after(headers: httpx.Headers) -> float | None:
    raw = headers.get("retry-after")
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return None
    try:
        seconds = float(text)
        return max(0.0, seconds)
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(text)
    except (TypeError, ValueError):
        return None
    if dt.tzinfo is None:
        return None
    from datetime import datetime, timezone

    delta = (dt - datetime.now(timezone.utc)).total_seconds()
    return max(0.0, delta)


def compute_backoff(attempt: int, retry_after: float | None = None) -> float:
    if retry_after is not None:
        return retry_after
    base = min(0.5 * (2**attempt), 16.0)
    jitter = random.uniform(0.0, base * 0.25)
    return base + jitter


def extract_error_fields(response: httpx.Response) -> tuple[str | None, str, Any]:
    body: Any = None
    try:
        body = response.json()
    except ValueError:
        body = response.text

    if isinstance(body, dict):
        body_dict = cast(dict[str, Any], body)
        raw_code: Any = body_dict.get("error_code") or body_dict.get("error")
        raw_message: Any = body_dict.get("message") or body_dict.get("detail")
        error_code = str(raw_code) if isinstance(raw_code, str) else None
        if isinstance(raw_message, str) and raw_message:
            return error_code, raw_message, body_dict
        if error_code:
            return error_code, f"Harnyx API error ({response.status_code}): {error_code}", body_dict

    snippet = response.text.strip()
    body_out = cast(Any, body)
    if snippet:
        return None, f"Harnyx API error ({response.status_code}): {snippet[:300]}", body_out
    return None, f"Harnyx API error (HTTP {response.status_code})", body_out


def build_api_error(response: httpx.Response) -> APIError | InsufficientCreditsError:
    status = response.status_code
    error_code, message, body = extract_error_fields(response)
    retry_after = parse_retry_after(response.headers)

    if status == 402:
        return InsufficientCreditsError(
            message,
            code=error_code or "insufficient_credits",
            task=None,
            status_code=402,
        )
    if status in (401, 403):
        return AuthenticationError(
            message,
            status_code=status,
            error_code=error_code,
            retry_after=retry_after,
            response_body=body,
        )
    if status in (400, 422):
        return ValidationError(
            message,
            status_code=status,
            error_code=error_code,
            retry_after=retry_after,
            response_body=body,
        )
    if status == 404:
        return NotFoundError(
            message,
            status_code=status,
            error_code=error_code,
            retry_after=retry_after,
            response_body=body,
        )
    if status == 409:
        return ConflictError(
            message,
            status_code=status,
            error_code=error_code,
            retry_after=retry_after,
            response_body=body,
        )
    if status == 429:
        return RateLimitError(
            message,
            status_code=status,
            error_code=error_code,
            retry_after=retry_after,
            response_body=body,
        )
    if status >= 500:
        return ServerError(
            message,
            status_code=status,
            error_code=error_code,
            retry_after=retry_after,
            response_body=body,
        )
    return APIError(
        message,
        status_code=status,
        error_code=error_code,
        retry_after=retry_after,
        response_body=body,
    )


def raise_if_task_failed(task: ResearchTask) -> None:
    if task.status != "failed":
        return
    code = task.error.code if task.error is not None else "execution_failed"
    message = (
        task.error.message
        if task.error is not None
        else f"Research task {task.id} failed"
    )
    if code == "insufficient_credits":
        raise InsufficientCreditsError(message, code=code, task=task)
    raise TaskFailedError(message, code=code, task=task)


def sanitize_upload_headers(headers: Mapping[str, str]) -> dict[str, str]:
    for key in headers:
        if key.lower() == "authorization":
            raise ValidationError(
                "Input upload reservation headers must not include Authorization",
                status_code=400,
                error_code="invalid_upload_headers",
            )
    return dict(headers)


def validate_filename(filename: str) -> str:
    if (
        not filename
        or filename in {".", ".."}
        or any(ch in filename for ch in ("/", "\\", "\x00"))
        or len(filename.encode("utf-8")) > 255
    ):
        raise ValueError("filename must be a single basename of at most 255 UTF-8 bytes")
    return filename


def read_upload_payload(
    file: str | os.PathLike[str] | bytes | bytearray | memoryview | IO[bytes],
    *,
    filename: str | None = None,
) -> tuple[str, bytes, str]:
    inferred_name = filename
    if isinstance(file, (str, os.PathLike)):
        path = Path(file)
        data = path.read_bytes()
        if inferred_name is None:
            inferred_name = path.name
    elif isinstance(file, (bytes, bytearray, memoryview)):
        data = bytes(file)
    else:
        raw: Any = file.read()
        if isinstance(raw, memoryview):
            data = raw.tobytes()
        elif isinstance(raw, (bytes, bytearray)):
            data = bytes(raw)
        else:
            raise TypeError("file stream must return bytes")
        if inferred_name is None:
            stream_name = getattr(file, "name", None)
            if isinstance(stream_name, str) and stream_name:
                inferred_name = Path(stream_name).name

    if inferred_name is None:
        raise ValueError("filename is required when uploading raw bytes or an unnamed stream")
    clean_name = validate_filename(inferred_name)
    if len(data) > MAX_UPLOAD_BYTES:
        raise ValueError(f"file exceeds maximum supported size of {MAX_UPLOAD_BYTES} bytes")
    digest = hashlib.sha256(data).hexdigest()
    return clean_name, data, digest
