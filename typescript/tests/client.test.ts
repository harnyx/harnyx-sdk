import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  APIError,
  AuthenticationError,
  ConflictError,
  Harnyx,
  HarnyxError,
  InsufficientCreditsError,
  NotFoundError,
  RateLimitError,
  ServerError,
  TaskFailedError,
  TimeoutError,
  ValidationError,
  type ResearchTask,
} from "../src/index.js";

const TASK_ID = "48e06953-fc0f-44af-bb97-886031083e26";
const ARTIFACT_ID = "00176868-a95f-4087-8385-0ebb7aae1235";
const FILE_ID = "9b2a4b61-4d7c-4f88-8b2f-2b62165c9a11";

function taskPayload(overrides: Partial<ResearchTask> = {}): ResearchTask {
  return {
    id: TASK_ID,
    mode: "deep",
    runtime: "hosted",
    input: "Compare Pinecone and Weaviate Cloud.",
    status: "queued",
    created_at: "2026-12-21T06:00:00Z",
    finished_at: null,
    output: null,
    citations: null,
    error: null,
    credits_charged: null,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function sseResponse(text: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("Harnyx TypeScript client", () => {
  it("throws AuthenticationError when HARNYX_API_KEY is missing", () => {
    const prev = process.env["HARNYX_API_KEY"];
    delete process.env["HARNYX_API_KEY"];
    try {
      expect(() => new Harnyx()).toThrow(AuthenticationError);
    } finally {
      if (prev !== undefined) {
        process.env["HARNYX_API_KEY"] = prev;
      }
    }
  });

  it("omits unset optional fields and sends mode + runtime", async () => {
    const bodies: unknown[] = [];
    const keys: string[] = [];

    const mockFetch: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      keys.push(headers.get("Idempotency-Key") ?? "");
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse(taskPayload({ mode: "fast", runtime: "hosted" }), 202);
    };

    const client = new Harnyx({ apiKey: "hnx_test", fetch: mockFetch });
    const task = await client.create({ input: "Fast lookup", mode: "fast" });

    expect(task.mode).toBe("fast");
    expect(task.runtime).toBe("hosted");
    expect(bodies[0]).toEqual({ input: "Fast lookup", mode: "fast" });
    expect(keys[0]?.length).toBe(36);
  });

  it("reuses the same Idempotency-Key across 429 and 503 retries", async () => {
    const seenKeys: string[] = [];
    let calls = 0;

    const mockFetch: typeof fetch = async (_input, init) => {
      calls += 1;
      const headers = new Headers(init?.headers);
      seenKeys.push(headers.get("Idempotency-Key") ?? "");
      if (calls === 1) {
        return jsonResponse(
          { error_code: "rate_limit_exceeded", message: "slow down" },
          429,
          { "Retry-After": "0" },
        );
      }
      if (calls === 2) {
        return jsonResponse({ error_code: "platform_interrupted", message: "retry" }, 503);
      }
      return jsonResponse(taskPayload({ runtime: "network", fallback: "none" }), 202);
    };

    const client = new Harnyx({ apiKey: "hnx_test", fetch: mockFetch, maxRetries: 3 });
    const task = await client.create({
      input: "Retry me",
      mode: "deep",
      runtime: "network",
      fallback: "none",
    });

    expect(calls).toBe(3);
    expect(new Set(seenKeys).size).toBe(1);
    expect(task.runtime).toBe("network");
    expect(task.fallback).toBe("none");
  });

  it("creates shared tasks, shares completed tasks and revokes with an empty 204", async () => {
    const seen: Array<{ method?: string; path: string; body: unknown }> = [];
    const links = { url: "https://harnyx.ai/r/token", json_url: "https://harnyx.ai/r/token.json" };
    const mockFetch: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      seen.push({ method: init?.method, path, body: init?.body });
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (path.endsWith("/share")) return jsonResponse(links);
      return jsonResponse(taskPayload({
        status: "completed", output: "report", share_url: links.url, json_url: links.json_url,
      }), 202);
    };
    const client = new Harnyx({ apiKey: "hnx_test", fetch: mockFetch });

    const task = await client.run({ input: "Share me", share: true });
    expect([task.share_url, task.json_url]).toEqual([links.url, links.json_url]);
    await client.create({ input: "Keep private", share: false });
    expect(await client.share(TASK_ID)).toEqual(links);
    expect(await client.revokeShare(TASK_ID)).toBeUndefined();

    expect(seen.slice(0, 2).map(({ body }) => JSON.parse(String(body)))).toEqual([
      { input: "Share me", share: true }, { input: "Keep private", share: false },
    ]);
    const path = `/v1/research/tasks/${TASK_ID}/share`;
    expect(seen.slice(2)).toEqual([
      { method: "POST", path, body: undefined }, { method: "DELETE", path, body: undefined },
    ]);
  });

  it("raises typed errors from share() and revokeShare()", async () => {
    let status = 409;
    const client = new Harnyx({
      apiKey: "hnx_test",
      fetch: async () => jsonResponse({ error_code: "research_task_not_completed", message: "no" }, status),
    });
    await expect(client.share(TASK_ID)).rejects.toBeInstanceOf(ConflictError);
    status = 404;
    await expect(client.revokeShare(TASK_ID)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("maps HTTP error statuses to typed errors", async () => {
    const cases: Array<[number, Record<string, string>, new (...args: never[]) => Error]> = [
      [401, { error_code: "missing_authorization", message: "Set a Bearer API key." }, AuthenticationError],
      [401, { error_code: "invalid_authorization_header", message: "bad key" }, AuthenticationError],
      [403, { error_code: "caller_not_allowed", message: "forbidden" }, AuthenticationError],
      [400, { error_code: "invalid_cursor", message: "bad cursor" }, ValidationError],
      [422, { error_code: "validation_failed", message: "invalid" }, ValidationError],
      [404, { error_code: "not_found", message: "missing" }, NotFoundError],
      [409, { error_code: "idempotency_key_conflict", message: "conflict" }, ConflictError],
      [429, { error_code: "api_daily_cap_reached", message: "cap" }, RateLimitError],
      [503, { error_code: "query_execution_unavailable", message: "down" }, ServerError],
    ];

    for (const [status, body, ErrClass] of cases) {
      const client = new Harnyx({
        apiKey: "hnx_test",
        maxRetries: 0,
        fetch: async () =>
          jsonResponse(body, status, status === 429 ? { "Retry-After": "5" } : {}),
      });
      const request = client.get(TASK_ID);
      await expect(request).rejects.toBeInstanceOf(ErrClass);
      await expect(request).rejects.toMatchObject({ message: body.message, errorCode: body.error_code });
    }
  });

  it("polls run() to completion with sparse citations and raises InsufficientCreditsError on terminal credit failure", async () => {
    let step = 0;
    const mockFetch: typeof fetch = async (_input, init) => {
      step += 1;
      if (init?.method === "POST") {
        return jsonResponse(taskPayload({ status: "queued" }), 202);
      }
      if (step === 2) {
        return jsonResponse(taskPayload({ status: "in_progress" }), 200);
      }
      return jsonResponse(
        taskPayload({
          status: "completed",
          finished_at: "2026-12-21T06:01:00Z",
          output: "Verified [[1]]",
          citations: [{ url: "https://example.com", title: "Example", excerpts: ["Passage"] }, null],
          executed_by: { kind: "hosted", artifact_id: ARTIFACT_ID, fallback_used: false },
          credits_charged: "0.10",
        }),
        200,
      );
    };

    const client = new Harnyx({ apiKey: "hnx_test", fetch: mockFetch });
    const done = await client.run({ input: "Poll test" }, { pollIntervalMs: 5 });
    expect(done.status).toBe("completed");
    expect(done.credits_charged).toBe("0.10");
    expect(done.citations?.[0]?.url).toBe("https://example.com");
    expect(done.citations?.[1]).toBeNull();

    const failClient = new Harnyx({
      apiKey: "hnx_test",
      fetch: async (_input, init) => {
        if (init?.method === "POST") {
          return jsonResponse(taskPayload({ status: "queued" }), 202);
        }
        return jsonResponse(
          taskPayload({
            status: "failed",
            finished_at: "2026-12-21T06:00:05Z",
            error: {
              code: "insufficient_credits",
              message: "The account has insufficient credits to run this research task.",
            },
            credits_charged: "0.00",
          }),
        );
      },
    });

    try {
      await failClient.run({ input: "No credits" }, { pollIntervalMs: 5 });
      expect.unreachable("Expected InsufficientCreditsError");
    } catch (error) {
      expect(error).toBeInstanceOf(InsufficientCreditsError);
      expect(error).toBeInstanceOf(TaskFailedError);
      expect((error as InsufficientCreditsError).task?.credits_charged).toBe("0.00");
    }
  });

  it("streams SSE events, reconnects after 300s EOF, and suppresses regressed tool_call.started", async () => {
    let streamAttempts = 0;
    const tcStarted = JSON.stringify({
      type: "tool_call.started",
      task_id: TASK_ID,
      call_id: "call-1",
      tool: "search_web",
      started_at: "2026-12-21T06:00:01Z",
      finished_at: null,
      outcome: null,
    });
    const tcCompleted = JSON.stringify({
      type: "tool_call.completed",
      task_id: TASK_ID,
      call_id: "call-1",
      tool: "search_web",
      started_at: "2026-12-21T06:00:01Z",
      finished_at: "2026-12-21T06:00:02Z",
      outcome: "ok",
    });
    const completed = JSON.stringify({
      type: "task.completed",
      task_id: TASK_ID,
      task: taskPayload({
        status: "completed",
        finished_at: "2026-12-21T06:01:00Z",
        output: "Streamed output",
        credits_charged: "0.10",
      }),
    });

    const mockFetch: typeof fetch = async (_input, init) => {
      if (init?.method === "POST") {
        return jsonResponse(taskPayload({ status: "queued" }), 202);
      }
      streamAttempts += 1;
      const headers = new Headers(init?.headers);
      expect(headers.get("Accept")).toBe("text/event-stream");
      if (streamAttempts === 1) {
        return sseResponse(
          `: ping\n\nevent: tool_call.started\ndata: ${tcStarted}\n\nevent: tool_call.completed\ndata: ${tcCompleted}\n\n`,
        );
      }
      return sseResponse(
        `: ping\n\nevent: tool_call.started\ndata: ${tcStarted}\n\nevent: task.completed\ndata: ${completed}\n\n`,
      );
    };

    const seen: string[] = [];
    const client = new Harnyx({ apiKey: "hnx_test", fetch: mockFetch });
    const result = await client.run(
      { input: "Stream test" },
      {
        onEvent: (event) => {
          seen.push(event.type);
        },
      },
    );

    expect(streamAttempts).toBe(2);
    expect(seen).toEqual(["tool_call.started", "tool_call.completed", "task.completed"]);
    expect(result.output).toBe("Streamed output");
  });

  it("uploads inputs with SHA-256 and never sends Bearer Authorization to S3", async () => {
    const payload = new TextEncoder().encode("research input bytes");
    const expectedSha = createHash("sha256").update(payload).digest("hex");
    let sawS3Put = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      if (url.startsWith("https://api.harnyx.ai/")) {
        expect(headers.get("Authorization")).toBe("Bearer hnx_test");
        expect(JSON.parse(String(init?.body))).toEqual({
          filename: "notes.txt",
          size_bytes: payload.byteLength,
          sha256: expectedSha,
        });
        return jsonResponse(
          {
            file_id: FILE_ID,
            upload_url: "https://s3.example.com/uploads/notes.txt?sig=1",
            headers: { "if-none-match": "*", "x-amz-checksum-sha256": "abc" },
          },
          201,
        );
      }
      sawS3Put = true;
      expect(init?.method).toBe("PUT");
      expect(headers.has("Authorization")).toBe(false);
      expect(headers.get("if-none-match")).toBe("*");
      return new Response(null, { status: 200 });
    };

    const client = new Harnyx({ apiKey: "hnx_test", fetch: mockFetch });
    const uploaded = await client.uploadInput(payload, "notes.txt");
    expect(sawS3Put).toBe(true);
    expect(uploaded).toEqual({
      file_id: FILE_ID,
      filename: "notes.txt",
      size_bytes: payload.byteLength,
      sha256: expectedSha,
    });
  });

  it("supports list(), champions(), and request timeouts", async () => {
    const client = new Harnyx({
      apiKey: "hnx_test",
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        if (url.pathname === "/v1/research/tasks") {
          expect(url.searchParams.get("limit")).toBe("20");
          expect(url.searchParams.get("cursor")).toBe("c1");
          return jsonResponse({ items: [], next_cursor: null });
        }
        if (url.pathname === "/v1/research/champions") {
          return jsonResponse([
            {
              artifact_id: ARTIFACT_ID,
              inventory: { models: [], unavailable_reason: null },
              benchmark_medians: { draco: 0.7, deepsearchqa: 0.81, browsecomp: null },
            },
          ]);
        }
        throw new Error(`Unexpected URL ${url.toString()}`);
      },
    });

    const page = await client.list({ limit: 20, cursor: "c1" });
    expect(page.items).toEqual([]);
    const champs = await client.champions();
    expect(champs[0]?.artifact_id).toBe(ARTIFACT_ID);

    const slowClient = new Harnyx({
      apiKey: "hnx_test",
      timeoutMs: 25,
      maxRetries: 0,
      fetch: async (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    });
    await expect(slowClient.get(TASK_ID)).rejects.toBeInstanceOf(TimeoutError);
  });

  it("rejects reservation Authorization headers and 307 redirects on uploadInput", async () => {
    let s3Called = false;
    const authHeaderClient = new Harnyx({
      apiKey: "hnx_test",
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("https://api.harnyx.ai/")) {
          return jsonResponse(
            {
              file_id: FILE_ID,
              upload_url: "https://s3.example.com/upload",
              headers: { authorization: "Bearer should-reject" },
            },
            201,
          );
        }
        s3Called = true;
        return new Response(null, { status: 200 });
      },
    });

    await expect(authHeaderClient.uploadInput("abc", "a.txt")).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(s3Called).toBe(false);

    const redirectClient = new Harnyx({
      apiKey: "hnx_test",
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("https://api.harnyx.ai/")) {
          return jsonResponse(
            {
              file_id: FILE_ID,
              upload_url: "https://s3.example.com/upload",
              headers: { "if-none-match": "*" },
            },
            201,
          );
        }
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 307,
          headers: { Location: "https://other.example.com/upload" },
        });
      },
    });

    try {
      await redirectClient.uploadInput("abc", "a.txt");
      expect.unreachable("Expected APIError on 307");
    } catch (error) {
      expect(error).toBeInstanceOf(APIError);
      expect((error as APIError).statusCode).toBe(307);
    }
  });

  it("bounds premature empty SSE EOF by maxRetries while allowing event-bearing renewals", async () => {
    let emptyAttempts = 0;
    const emptyClient = new Harnyx({
      apiKey: "hnx_test",
      maxRetries: 1,
      fetch: async () => {
        emptyAttempts += 1;
        return sseResponse("");
      },
    });

    await expect(async () => {
      for await (const _event of emptyClient.stream(TASK_ID, { timeoutMs: 10_000 })) {
        // consume
      }
    }).rejects.toThrow(HarnyxError);
    expect(emptyAttempts).toBe(2);

    let renewalAttempts = 0;
    const snapshot = JSON.stringify({
      type: "task.snapshot",
      task_id: TASK_ID,
      task: taskPayload({ status: "in_progress" }),
    });
    const completed = JSON.stringify({
      type: "task.completed",
      task_id: TASK_ID,
      task: taskPayload({ status: "completed", output: "Done", credits_charged: "0.10" }),
    });

    const renewalClient = new Harnyx({
      apiKey: "hnx_test",
      maxRetries: 1,
      fetch: async () => {
        renewalAttempts += 1;
        if (renewalAttempts <= 3) {
          return sseResponse(`event: task.snapshot\ndata: ${snapshot}\n\n`);
        }
        return sseResponse(`event: task.completed\ndata: ${completed}\n\n`);
      },
    });

    const types: string[] = [];
    for await (const event of renewalClient.stream(TASK_ID, { timeoutMs: 10_000 })) {
      types.push(event.type);
    }
    expect(renewalAttempts).toBe(4);
    expect(types.at(-1)).toBe("task.completed");

    // Mid-stream body read error after yielding an event is STILL bounded by maxRetries.
    let brokenAttempts = 0;
    const brokenEvents: string[] = [];
    const brokenClient = new Harnyx({
      apiKey: "hnx_test",
      maxRetries: 1,
      fetch: async () => {
        brokenAttempts += 1;
        let pulled = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!pulled) {
              pulled = true;
              controller.enqueue(
                new TextEncoder().encode(`event: task.snapshot\ndata: ${snapshot}\n\n`),
              );
              return;
            }
            controller.error(new Error("connection reset mid-stream"));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    await expect(async () => {
      for await (const event of brokenClient.stream(TASK_ID, { timeoutMs: 10_000 })) {
        brokenEvents.push(event.type);
      }
    }).rejects.toThrow(HarnyxError);
    expect(brokenEvents).toEqual(["task.snapshot", "task.snapshot"]);
    expect(brokenAttempts).toBe(2);
  });

  it("keeps response body reads inside timeout and retry scope", async () => {
    let attempts = 0;
    const client = new Harnyx({
      apiKey: "hnx_test",
      timeoutMs: 40,
      maxRetries: 1,
      fetch: async (_input, init) => {
        attempts += 1;
        if (attempts === 1) {
          // Headers arrive immediately, but body read stalls until the request AbortSignal fires.
          const stallingBody = new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener(
                "abort",
                () => controller.error(init.signal?.reason ?? new Error("aborted")),
                { once: true },
              );
            },
          });
          return new Response(stallingBody, {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return jsonResponse(taskPayload({ status: "completed", output: "Recovered" }));
      },
    });

    const task = await client.get(TASK_ID);
    expect(attempts).toBe(2);
    expect(task.output).toBe("Recovered");
  });

  it("propagates wait() deadline into get() retry sleeps", async () => {
    const client = new Harnyx({
      apiKey: "hnx_test",
      maxRetries: 3,
      fetch: async () =>
        jsonResponse(
          { error_code: "rate_limit_exceeded", message: "rate limited" },
          429,
          { "Retry-After": "60" },
        ),
    });

    const started = Date.now();
    await expect(client.wait(TASK_ID, { pollIntervalMs: 10, timeoutMs: 50 })).rejects.toBeInstanceOf(
      TimeoutError,
    );
    expect(Date.now() - started).toBeLessThan(500);
  });
});
