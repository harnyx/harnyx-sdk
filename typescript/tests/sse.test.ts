import { describe, expect, it } from "vitest";
import { HarnyxError } from "../src/errors.js";
import { parseResearchEvent, SSELineParser } from "../src/sse.js";

const TASK_ID = "48e06953-fc0f-44af-bb97-886031083e26";

describe("SSELineParser", () => {
  it("ignores comment pings and joins multi-line data frames across CRLF", () => {
    const parser = new SSELineParser();
    const lines = [
      ": ping\r",
      "\r",
      "event: task.snapshot\r",
      'data: {"hello":\r',
      'data: "world"}\r',
      "\r",
    ];
    const frames = lines
      .map((line) => parser.feedLine(line))
      .filter((frame) => frame !== null);

    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      event: "task.snapshot",
      data: '{"hello":\n"world"}',
    });
  });

  it("rejects mismatched event header vs payload type", () => {
    expect(() =>
      parseResearchEvent(
        {
          event: "task.completed",
          data: JSON.stringify({ type: "task.failed", task_id: TASK_ID }),
        },
        TASK_ID,
      ),
    ).toThrow(HarnyxError);
  });
});
