import type { MissingKeyFix, ResearchTask } from "./types.js";

export class HarnyxError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface APIErrorInit {
  statusCode: number;
  errorCode?: string | null;
  retryAfter?: number | null;
  fix?: MissingKeyFix | null;
  responseBody?: unknown;
  cause?: unknown;
}

export class APIError extends HarnyxError {
  readonly statusCode: number;
  readonly errorCode: string | null;
  readonly retryAfter: number | null;
  readonly fix: MissingKeyFix | null;
  readonly responseBody: unknown;

  constructor(message: string, init: APIErrorInit) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.statusCode = init.statusCode;
    this.errorCode = init.errorCode ?? null;
    this.retryAfter = init.retryAfter ?? null;
    this.fix = init.fix ?? null;
    this.responseBody = init.responseBody;
  }
}

export class AuthenticationError extends APIError {}

export class ValidationError extends APIError {}

export class NotFoundError extends APIError {}

export class ConflictError extends APIError {}

export class RateLimitError extends APIError {}

export class ServerError extends APIError {}

export interface TaskFailedErrorInit {
  code: string;
  task?: ResearchTask | null;
  statusCode?: number | null;
}

export class TaskFailedError extends HarnyxError {
  readonly code: string;
  readonly task: ResearchTask | null;
  readonly statusCode: number | null;

  constructor(message: string, init: TaskFailedErrorInit) {
    super(message);
    this.code = init.code;
    this.task = init.task ?? null;
    this.statusCode = init.statusCode ?? null;
  }
}

export class InsufficientCreditsError extends TaskFailedError {}

export class TimeoutError extends HarnyxError {}
