import {
  APIError,
  AuthenticationError,
  ConflictError,
  HarnyxError,
  InsufficientCreditsError,
  NotFoundError,
  RateLimitError,
  ServerError,
  TaskFailedError,
  TimeoutError,
  ValidationError,
} from "./errors.js";
import { iterSSEFrames, parseResearchEvent, ToolCallTracker } from "./sse.js";
import type {
  CreateTaskParams,
  HarnyxOptions,
  InputUploadRequest,
  InputUploadReservation,
  ListTasksParams,
  ReceiptLinks,
  RequestOptions,
  ResearchChampion,
  ResearchTask,
  ResearchTaskEvent,
  ResearchTaskPage,
  RunOptions,
  StreamOptions,
  UploadedInput,
  WaitOptions,
} from "./types.js";

const SDK_VERSION = "0.3.0";
const DEFAULT_BASE_URL = "https://api.harnyx.ai";
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_TIMEOUT_MS = 600_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_POLL_INTERVAL_MS = 5_000;
const DEFAULT_MAX_RETRIES = 3;
const HEALTHY_STREAM_MS = 30_000;
const MAX_UPLOAD_BYTES = 1024 ** 3;
const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);
const TERMINAL_STATUSES = new Set(["completed", "failed"]);
const TERMINAL_EVENTS = new Set(["task.completed", "task.failed"]);

function readEnv(name: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.[name];
}

function resolveApiKey(apiKey?: string): string {
  const value = apiKey ?? readEnv("HARNYX_API_KEY");
  if (!value || !value.trim()) {
    throw new AuthenticationError(
      "Missing Harnyx API key. Pass { apiKey } or set HARNYX_API_KEY.",
      { statusCode: 401, errorCode: "missing_authorization" },
    );
  }
  return value.trim();
}

function resolveBaseUrl(baseUrl?: string): string {
  const raw = (baseUrl ?? readEnv("HARNYX_API_BASE_URL") ?? DEFAULT_BASE_URL).trim();
  return (raw || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function sanitizeUploadHeaders(headers: Record<string, string>): Record<string, string> {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "authorization") {
      throw new ValidationError(
        "Input upload reservation headers must not include Authorization",
        { statusCode: 400, errorCode: "invalid_upload_headers" },
      );
    }
  }
  return { ...headers };
}

function validateFilename(filename: string): string {
  const encoded = new TextEncoder().encode(filename);
  if (
    !filename ||
    filename === "." ||
    filename === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("\0") ||
    encoded.byteLength > 255
  ) {
    throw new HarnyxError("filename must be a single basename of at most 255 UTF-8 bytes");
  }
  return filename;
}

function parseRetryAfterMs(headers: Headers): number | null {
  const raw = headers.get("retry-after");
  if (!raw) {
    return null;
  }
  const text = raw.trim();
  if (!text) {
    return null;
  }
  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const timestamp = Date.parse(text);
  if (!Number.isNaN(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

function computeBackoffMs(attempt: number, retryAfterMs: number | null = null): number {
  if (retryAfterMs !== null) {
    return retryAfterMs;
  }
  const base = Math.min(500 * 2 ** attempt, 16_000);
  const jitter = Math.random() * base * 0.25;
  return Math.round(base + jitter);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new HarnyxError("Request aborted"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new HarnyxError("Request aborted"));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createTimedSignal(
  timeoutMs: number,
  userSignal?: AbortSignal,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new TimeoutError(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onUserAbort = () => {
    controller.abort(userSignal?.reason ?? new HarnyxError("Request aborted"));
  };

  if (userSignal) {
    if (userSignal.aborted) {
      clearTimeout(timer);
      controller.abort(userSignal.reason ?? new HarnyxError("Request aborted"));
    } else {
      userSignal.addEventListener("abort", onUserAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      userSignal?.removeEventListener("abort", onUserAbort);
    },
  };
}

async function buildApiError(response: Response): Promise<APIError | InsufficientCreditsError> {
  const statusCode = response.status;
  const retryAfterMs = parseRetryAfterMs(response.headers);
  const retryAfter = retryAfterMs === null ? null : retryAfterMs / 1000;
  let body: unknown = null;
  let text = "";

  try {
    text = await response.text();
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  let errorCode: string | null = null;
  let message = `Harnyx API error (HTTP ${statusCode})`;

  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    const rawCode = record["error_code"] ?? record["error"];
    const rawMessage = record["message"] ?? record["detail"];
    if (typeof rawCode === "string") {
      errorCode = rawCode;
    }
    if (typeof rawMessage === "string" && rawMessage.length > 0) {
      message = rawMessage;
    } else if (errorCode !== null) {
      message = `Harnyx API error (${statusCode}): ${errorCode}`;
    }
  } else if (text.trim().length > 0) {
    message = `Harnyx API error (${statusCode}): ${text.trim().slice(0, 300)}`;
  }

  if (statusCode === 402 && !response.headers.has("payment-required")) {
    return new InsufficientCreditsError(message, {
      code: errorCode ?? "insufficient_credits",
      task: null,
      statusCode: 402,
    });
  }

  const init = { statusCode, errorCode, retryAfter, responseBody: body };
  if (statusCode === 401 || statusCode === 403) {
    return new AuthenticationError(message, init);
  }
  if (statusCode === 400 || statusCode === 422) {
    return new ValidationError(message, init);
  }
  if (statusCode === 404) {
    return new NotFoundError(message, init);
  }
  if (statusCode === 409) {
    return new ConflictError(message, init);
  }
  if (statusCode === 429) {
    return new RateLimitError(message, init);
  }
  if (statusCode >= 500) {
    return new ServerError(message, init);
  }
  return new APIError(message, init);
}

function raiseIfTaskFailed(task: ResearchTask): void {
  if (task.status !== "failed") {
    return;
  }
  const code = task.error?.code ?? "execution_failed";
  const message = task.error?.message ?? `Research task ${task.id} failed`;
  if (code === "insufficient_credits") {
    throw new InsufficientCreditsError(message, { code, task });
  }
  throw new TaskFailedError(message, { code, task });
}

function buildCreatePayload(params: CreateTaskParams): Record<string, unknown> {
  if (!params.input) {
    throw new HarnyxError("input must be a non-empty string");
  }
  const payload: Record<string, unknown> = { input: params.input };
  if (params.mode !== undefined) {
    payload["mode"] = params.mode;
  }
  if (params.runtime !== undefined) {
    payload["runtime"] = params.runtime;
  }
  if (params.fallback !== undefined) {
    payload["fallback"] = params.fallback;
  }
  if (params.artifact_id !== undefined) {
    payload["artifact_id"] = params.artifact_id;
  }
  if (params.output_schema !== undefined) {
    payload["output_schema"] = params.output_schema;
  }
  if (params.post_processing !== undefined) {
    payload["post_processing"] = params.post_processing;
  }
  if (params.share !== undefined) {
    payload["share"] = params.share;
  }
  if (params.input_file_ids !== undefined) {
    payload["input_file_ids"] = params.input_file_ids;
  }
  return payload;
}

async function toUploadBytes(
  file: Uint8Array | ArrayBuffer | Blob | string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof file === "string") {
    return new Uint8Array(new TextEncoder().encode(file));
  }
  if (file instanceof Uint8Array) {
    return new Uint8Array(file);
  }
  if (file instanceof ArrayBuffer) {
    return new Uint8Array(file.slice(0));
  }
  return new Uint8Array(await file.arrayBuffer());
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export class Harnyx {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: HarnyxOptions = {}) {
    this.apiKey = resolveApiKey(options.apiKey);
    this.baseUrl = resolveBaseUrl(options.baseUrl);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (this.timeoutMs <= 0) {
      throw new HarnyxError("timeoutMs must be greater than 0");
    }
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (!Number.isInteger(this.maxRetries) || this.maxRetries < 0) {
      throw new HarnyxError("maxRetries must be an integer >= 0");
    }
    const fetchFn = options.fetch ?? globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new HarnyxError("A global fetch implementation or options.fetch is required");
    }
    this.fetchImpl = fetchFn;
  }

  async create(
    params: CreateTaskParams,
    options: RequestOptions = {},
  ): Promise<ResearchTask> {
    const payload = buildCreatePayload(params);
    const idempotencyKey = params.idempotencyKey ?? globalThis.crypto.randomUUID();
    return this.requestJson<ResearchTask>("POST", "/v1/research/tasks", {
      body: JSON.stringify(payload),
      extraHeaders: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      signal: options.signal,
    });
  }

  async get(
    taskId: string,
    options: RequestOptions = {},
  ): Promise<ResearchTask> {
    return this.getTask(taskId, options);
  }

  private async getTask(
    taskId: string,
    options: RequestOptions = {},
    deadlineMs?: number,
  ): Promise<ResearchTask> {
    return this.requestJson<ResearchTask>(
      "GET",
      `/v1/research/tasks/${encodeURIComponent(taskId)}`,
      { signal: options.signal, deadlineMs },
    );
  }

  /** Publish a completed task, or return its existing public links. */
  async share(taskId: string, options: RequestOptions = {}): Promise<ReceiptLinks> {
    return this.requestJson<ReceiptLinks>(
      "POST",
      `/v1/research/tasks/${encodeURIComponent(taskId)}/share`,
      { signal: options.signal },
    );
  }

  /** Revoke a task's public links. Succeeds if the task is not shared. */
  async revokeShare(taskId: string, options: RequestOptions = {}): Promise<void> {
    await this.requestJson<void>(
      "DELETE",
      `/v1/research/tasks/${encodeURIComponent(taskId)}/share`,
      { signal: options.signal, noContent: true },
    );
  }

  async list(
    params: ListTasksParams = {},
    options: RequestOptions = {},
  ): Promise<ResearchTaskPage> {
    const search = new URLSearchParams();
    if (params.limit !== undefined) {
      search.set("limit", String(params.limit));
    }
    if (params.cursor !== undefined) {
      search.set("cursor", params.cursor);
    }
    const query = search.toString();
    const path = query ? `/v1/research/tasks?${query}` : "/v1/research/tasks";
    return this.requestJson<ResearchTaskPage>("GET", path, { signal: options.signal });
  }

  async wait(
    taskId: string,
    options: WaitOptions = {},
  ): Promise<ResearchTask> {
    let intervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const maxIntervalMs = Math.max(
      intervalMs,
      options.maxPollIntervalMs ?? DEFAULT_MAX_POLL_INTERVAL_MS,
    );
    const totalTimeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const raiseOnFailure = options.raiseOnFailure ?? true;
    if (intervalMs <= 0 || totalTimeoutMs <= 0) {
      throw new HarnyxError("pollIntervalMs and timeoutMs must be greater than 0");
    }

    const deadline = Date.now() + totalTimeoutMs;

    while (true) {
      if (Date.now() >= deadline) {
        throw new TimeoutError(
          `Timed out after ${totalTimeoutMs}ms waiting for research task ${taskId}`,
        );
      }
      const task = await this.getTask(taskId, { signal: options.signal }, deadline);
      if (TERMINAL_STATUSES.has(task.status)) {
        if (raiseOnFailure) {
          raiseIfTaskFailed(task);
        }
        return task;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new TimeoutError(
          `Timed out after ${totalTimeoutMs}ms waiting for research task ${taskId}`,
        );
      }
      await sleep(Math.min(intervalMs, remaining), options.signal);
      intervalMs = Math.min(Math.round(intervalMs * 1.5), maxIntervalMs);
    }
  }

  async *stream(
    taskId: string,
    options: StreamOptions = {},
  ): AsyncGenerator<ResearchTaskEvent> {
    const totalTimeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    if (totalTimeoutMs <= 0) {
      throw new HarnyxError("timeoutMs must be greater than 0");
    }
    const deadline = Date.now() + totalTimeoutMs;
    const query = options.includeRawToolCalls ? "?include_raw_tool_calls=true" : "";
    const url = `${this.baseUrl}/v1/research/tasks/${encodeURIComponent(taskId)}${query}`;
    const tracker = new ToolCallTracker();
    let consecutiveErrors = 0;

    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new TimeoutError(
          `Timed out after ${totalTimeoutMs}ms streaming research task ${taskId}`,
        );
      }

      const attemptStarted = Date.now();
      const timed = createTimedSignal(remaining, options.signal);
      try {
        const response = await this.fetchImpl(url, {
          method: "GET",
          headers: this.apiHeaders({ Accept: "text/event-stream" }),
          signal: timed.signal,
        });

        if (!response.ok) {
          if (
            RETRYABLE_STATUS_CODES.has(response.status) &&
            consecutiveErrors < this.maxRetries
          ) {
            const delayMs = computeBackoffMs(
              consecutiveErrors,
              parseRetryAfterMs(response.headers),
            );
            consecutiveErrors += 1;
            await response.body?.cancel();
            await this.sleepBeforeDeadline(delayMs, deadline, totalTimeoutMs, taskId, options.signal);
            continue;
          }
          throw await buildApiError(response);
        }

        if (!response.body) {
          throw new HarnyxError("Streaming response did not include a readable body");
        }

        let eventsInAttempt = 0;

        for await (const frame of iterSSEFrames(response.body)) {
          if (Date.now() >= deadline) {
            throw new TimeoutError(
              `Timed out after ${totalTimeoutMs}ms streaming research task ${taskId}`,
            );
          }
          const event = parseResearchEvent(frame, taskId);
          eventsInAttempt += 1;
          if (tracker.shouldEmit(event)) {
            yield event;
          }
          if (TERMINAL_EVENTS.has(event.type)) {
            return;
          }
        }

        // Normal renewal: events arrived or connection stayed open across renewal window.
        const streamElapsedMs = Date.now() - attemptStarted;
        if (eventsInAttempt > 0 || streamElapsedMs >= HEALTHY_STREAM_MS) {
          consecutiveErrors = 0;
          continue;
        }

        // Premature empty EOF: bound reconnect attempts by maxRetries with backoff.
        if (consecutiveErrors >= this.maxRetries) {
          throw new HarnyxError(
            `Stream ended prematurely before research task ${taskId} settled`,
          );
        }
        const delayMs = computeBackoffMs(consecutiveErrors);
        consecutiveErrors += 1;
        await this.sleepBeforeDeadline(delayMs, deadline, totalTimeoutMs, taskId, options.signal);
      } catch (error) {
        if (options.signal?.aborted) {
          throw error;
        }
        if (error instanceof HarnyxError) {
          throw error;
        }
        if (timed.didTimeout() || Date.now() >= deadline) {
          throw new TimeoutError(
            `Timed out after ${totalTimeoutMs}ms streaming research task ${taskId}`,
            { cause: error },
          );
        }
        if (consecutiveErrors >= this.maxRetries) {
          throw new HarnyxError(
            `Stream connection failed for task ${taskId}: ${String(error)}`,
            { cause: error },
          );
        }
        const delayMs = computeBackoffMs(consecutiveErrors);
        consecutiveErrors += 1;
        await this.sleepBeforeDeadline(delayMs, deadline, totalTimeoutMs, taskId, options.signal);
      } finally {
        timed.cleanup();
      }
    }
  }

  async run(
    params: CreateTaskParams,
    options: RunOptions = {},
  ): Promise<ResearchTask> {
    const raiseOnFailure = options.raiseOnFailure ?? true;
    const task = await this.create(params, { signal: options.signal });

    options.onCreated?.(task);
    if (TERMINAL_STATUSES.has(task.status) && !options.onEvent) {
      if (raiseOnFailure) {
        raiseIfTaskFailed(task);
      }
      return task;
    }

    if (options.onEvent) {
      let finalTask: ResearchTask | null = null;
      for await (const event of this.stream(task.id, {
        includeRawToolCalls: options.includeRawToolCalls,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      })) {
        await options.onEvent(event);
        if (event.type === "task.completed" || event.type === "task.failed") {
          finalTask = event.task;
        }
      }
      const settled = finalTask ?? (await this.get(task.id, { signal: options.signal }));
      if (raiseOnFailure) {
        raiseIfTaskFailed(settled);
      }
      return settled;
    }

    return this.wait(task.id, options);
  }

  async reserveInputUpload(
    params: InputUploadRequest,
    options: RequestOptions = {},
  ): Promise<InputUploadReservation> {
    const filename = validateFilename(params.filename);
    if (!Number.isInteger(params.size_bytes) || params.size_bytes < 0) {
      throw new HarnyxError("size_bytes must be a non-negative integer");
    }
    return this.requestJson<InputUploadReservation>("POST", "/v1/research/tasks/input-uploads", {
      body: JSON.stringify({
        filename,
        size_bytes: params.size_bytes,
        sha256: params.sha256,
      }),
      extraHeaders: { "Content-Type": "application/json" },
      signal: options.signal,
    });
  }

  async uploadInput(
    file: Uint8Array | ArrayBuffer | Blob | string,
    filename: string,
    options: RequestOptions = {},
  ): Promise<UploadedInput> {
    const cleanName = validateFilename(filename);
    const bytes = await toUploadBytes(file);
    if (bytes.byteLength > MAX_UPLOAD_BYTES) {
      throw new HarnyxError(`file exceeds maximum supported size of ${MAX_UPLOAD_BYTES} bytes`);
    }
    const sha256 = await sha256Hex(bytes);
    const reservation = await this.reserveInputUpload(
      {
        filename: cleanName,
        size_bytes: bytes.byteLength,
        sha256,
      },
      options,
    );

    // Reject reservation-supplied Authorization and never send Bearer to S3.
    const uploadHeaders = sanitizeUploadHeaders(reservation.headers);
    const timed = createTimedSignal(this.timeoutMs, options.signal);
    try {
      const putResponse = await this.fetchImpl(reservation.upload_url, {
        method: "PUT",
        headers: uploadHeaders,
        body: bytes,
        redirect: "manual",
        signal: timed.signal,
      });
      if (putResponse.status < 200 || putResponse.status >= 300) {
        throw await buildApiError(putResponse);
      }
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }
      if (error instanceof HarnyxError) {
        throw error;
      }
      if (timed.didTimeout()) {
        throw new TimeoutError(`Timed out uploading input file "${cleanName}"`, {
          cause: error,
        });
      }
      throw new HarnyxError(`Failed uploading input file "${cleanName}": ${String(error)}`, {
        cause: error,
      });
    } finally {
      timed.cleanup();
    }

    return {
      file_id: reservation.file_id,
      filename: cleanName,
      size_bytes: bytes.byteLength,
      sha256,
    };
  }

  async champions(options: RequestOptions = {}): Promise<ResearchChampion[]> {
    return this.requestJson<ResearchChampion[]>("GET", "/v1/research/champions", {
      signal: options.signal,
    });
  }

  private apiHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      "User-Agent": `harnyx-ts/${SDK_VERSION}`,
      ...extra,
    };
  }

  private async requestJson<T>(
    method: string,
    path: string,
    opts: {
      body?: string;
      extraHeaders?: Record<string, string>;
      signal?: AbortSignal;
      deadlineMs?: number;
      noContent?: boolean;
    } = {},
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers = this.apiHeaders(opts.extraHeaders);

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      let attemptTimeoutMs = this.timeoutMs;
      if (opts.deadlineMs !== undefined) {
        const remaining = opts.deadlineMs - Date.now();
        if (remaining <= 0) {
          throw new TimeoutError(`Request timed out: ${method} ${path}`);
        }
        attemptTimeoutMs = Math.min(this.timeoutMs, remaining);
      }

      const timed = createTimedSignal(attemptTimeoutMs, opts.signal);
      try {
        const response = await this.fetchImpl(url, {
          method,
          headers,
          body: opts.body,
          signal: timed.signal,
        });

        if (RETRYABLE_STATUS_CODES.has(response.status) && attempt < this.maxRetries) {
          const delayMs = computeBackoffMs(attempt, parseRetryAfterMs(response.headers));
          await response.body?.cancel();
          timed.cleanup();
          await this.sleepForRetry(delayMs, opts.deadlineMs, method, path, opts.signal);
          continue;
        }

        if (!response.ok) {
          throw await buildApiError(response);
        }

        if (opts.noContent) {
          await response.body?.cancel();
          return undefined as T;
        }

        const text = await response.text();
        try {
          return JSON.parse(text) as T;
        } catch (parseError) {
          throw new HarnyxError(
            `Invalid JSON response from Harnyx API during ${method} ${path}`,
            { cause: parseError },
          );
        }
      } catch (error) {
        if (opts.signal?.aborted) {
          throw error;
        }
        if (error instanceof HarnyxError && !timed.didTimeout()) {
          throw error;
        }
        if (attempt >= this.maxRetries) {
          if (timed.didTimeout()) {
            throw error instanceof TimeoutError
              ? error
              : new TimeoutError(`Request timed out: ${method} ${path}`, { cause: error });
          }
          throw new HarnyxError(`Network error during ${method} ${path}: ${String(error)}`, {
            cause: error,
          });
        }
        timed.cleanup();
        await this.sleepForRetry(
          computeBackoffMs(attempt),
          opts.deadlineMs,
          method,
          path,
          opts.signal,
        );
        continue;
      } finally {
        timed.cleanup();
      }
    }

    throw new HarnyxError("Unreachable retry state");
  }

  private async sleepForRetry(
    delayMs: number,
    deadlineMs: number | undefined,
    method: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (deadlineMs !== undefined) {
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0 || delayMs >= remaining) {
        throw new TimeoutError(`Request timed out: ${method} ${path}`);
      }
    }
    await sleep(delayMs, signal);
  }

  private async sleepBeforeDeadline(
    delayMs: number,
    deadline: number,
    totalTimeoutMs: number,
    taskId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || delayMs >= remaining) {
      throw new TimeoutError(
        `Timed out after ${totalTimeoutMs}ms streaming research task ${taskId}`,
      );
    }
    await sleep(delayMs, signal);
  }
}
