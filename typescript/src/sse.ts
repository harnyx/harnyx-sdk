import { HarnyxError } from "./errors.js";
import type { ResearchTaskEvent } from "./types.js";

const KNOWN_EVENT_TYPES = new Set([
  "task.snapshot",
  "task.completed",
  "task.failed",
  "tool_call.started",
  "tool_call.completed",
  "tool_call.failed",
]);

export interface SSEFrame {
  event: string | null;
  data: string;
}

export class SSELineParser {
  private eventName: string | null = null;
  private dataLines: string[] = [];

  feedLine(rawLine: string): SSEFrame | null {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      return this.flush();
    }
    if (line.startsWith(":")) {
      return null;
    }
    const colonIndex = line.indexOf(":");
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? "" : line.slice(colonIndex + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      this.eventName = value;
    } else if (field === "data") {
      this.dataLines.push(value);
    }
    return null;
  }

  flush(): SSEFrame | null {
    if (this.dataLines.length === 0) {
      this.eventName = null;
      return null;
    }
    const frame: SSEFrame = {
      event: this.eventName,
      data: this.dataLines.join("\n"),
    };
    this.eventName = null;
    this.dataLines = [];
    return frame;
  }
}

export async function* iterSSEFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SSEFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parser = new SSELineParser();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const frame = parser.feedLine(line);
        if (frame !== null) {
          yield frame;
        }
        newlineIndex = buffer.indexOf("\n");
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      const frame = parser.feedLine(buffer);
      if (frame !== null) {
        yield frame;
      }
    }
    const trailing = parser.flush();
    if (trailing !== null) {
      yield trailing;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors on closed/aborted streams.
    }
    reader.releaseLock();
  }
}

export function parseResearchEvent(
  frame: SSEFrame,
  expectedTaskId: string,
): ResearchTaskEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.data);
  } catch (error) {
    throw new HarnyxError(`Malformed JSON in SSE event: ${String(error)}`, { cause: error });
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HarnyxError("Unexpected non-object SSE event payload");
  }

  const record = parsed as Record<string, unknown>;
  const eventType = record["type"];
  if (typeof eventType !== "string" || !KNOWN_EVENT_TYPES.has(eventType)) {
    throw new HarnyxError(`Unknown research task SSE event type: ${String(eventType)}`);
  }
  if (frame.event !== null && frame.event !== eventType) {
    throw new HarnyxError(
      `SSE event name "${frame.event}" does not match payload type "${eventType}"`,
    );
  }
  const taskId = record["task_id"];
  if (taskId !== expectedTaskId) {
    throw new HarnyxError(
      `SSE event task_id "${String(taskId)}" does not match expected task "${expectedTaskId}"`,
    );
  }

  return parsed as ResearchTaskEvent;
}

export class ToolCallTracker {
  private readonly settledCallIds = new Set<string>();

  shouldEmit(event: ResearchTaskEvent): boolean {
    if (
      event.type === "tool_call.started" &&
      this.settledCallIds.has(event.call_id)
    ) {
      return false;
    }
    if (
      event.type === "tool_call.completed" ||
      event.type === "tool_call.failed"
    ) {
      this.settledCallIds.add(event.call_id);
    }
    return true;
  }
}
