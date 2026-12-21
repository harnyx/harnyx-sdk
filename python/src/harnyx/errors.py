from __future__ import annotations

import builtins
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from harnyx.models import ResearchTask


class HarnyxError(Exception):
    """Base exception for all errors raised by the Harnyx SDK."""


class APIError(HarnyxError):
    """HTTP error returned by the Harnyx API."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int,
        error_code: str | None = None,
        retry_after: float | None = None,
        response_body: Any = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.error_code = error_code
        self.retry_after = retry_after
        self.response_body = response_body


class AuthenticationError(APIError):
    """Authentication or authorization failure (HTTP 401/403 or missing API key)."""


class ValidationError(APIError):
    """Invalid request payload, parameters, or cursor (HTTP 400/422)."""


class NotFoundError(APIError):
    """Requested resource was not found (HTTP 404)."""


class ConflictError(APIError):
    """Conflict such as idempotency key mismatch, task limit, or inactive account (HTTP 409)."""


class RateLimitError(APIError):
    """Rate limit or daily cap exceeded (HTTP 429)."""


class ServerError(APIError):
    """Server-side failure (HTTP 5xx)."""


class TaskFailedError(HarnyxError):
    """Raised when a research task settles in the `failed` state."""

    def __init__(
        self,
        message: str,
        *,
        code: str,
        task: ResearchTask | None = None,
        status_code: int | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.task = task
        self.status_code = status_code


class InsufficientCreditsError(TaskFailedError):
    """Raised when the account has insufficient credits to run a research task."""


class TimeoutError(HarnyxError, builtins.TimeoutError):
    """Raised when an HTTP request, wait loop, or stream exceeds its timeout."""
