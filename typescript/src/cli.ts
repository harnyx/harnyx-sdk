#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  APIError, AuthenticationError, Harnyx, TaskFailedError, TimeoutError,
  type JsonObject,
} from "./index.js";
import { apiOrigin, credentials, CredentialError } from "./credentials.js";

const help = `Usage: harnyx "question" [--schema FILE] [--json] [--timeout SECONDS] [--mode hosted|network]
  --schema FILE  Request JSON output matching a Draft 2020-12 schema
  --json         Print the full completed task
  --timeout N    Total seconds (default 600)
  --mode         Execution runtime (network shares input with an independent provider)
  --help         Show this help
  --version      Show the installed version
If no key is configured, creates an account and stores credentials privately.`;

class Failure extends Error {
  constructor(readonly exit: number, message: string) { super(message); }
}

// Draft 2020-12 applies subschemas only at specific keywords. Literal data
// in const, enum, examples, default and extension keywords is opaque.
function checkReferences(node: unknown): void {
  if (!node || typeof node !== "object") return;
  for (const [name, value] of Object.entries(node)) {
    switch (name) {
      case "$ref": case "$dynamicRef":
        if (typeof value !== "string" || !value.startsWith("#")) throw new Error();
        break;
      case "$defs": case "definitions": case "properties": case "patternProperties":
      case "dependentSchemas": case "dependencies":
      case "allOf": case "anyOf": case "oneOf": case "prefixItems":
        Object.values(value).forEach(checkReferences);
        break;
      case "items": case "contains": case "additionalProperties": case "propertyNames":
      case "unevaluatedItems": case "unevaluatedProperties": case "contentSchema":
      case "if": case "then": case "else": case "not":
        checkReferences(value);
    }
  }
}

function schema(file: string): JsonObject {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        [...JSON.stringify(value)].length > 80_000 ||
        !new Ajv2020().validateSchema(value)) throw new Error();
    checkReferences(value);
    return value;
  } catch {
    throw new Failure(2, "Expected a readable Draft 2020-12 JSON Schema object (local references only, max 80,000 characters).");
  }
}

function argumentsForRun() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        json: { type: "boolean" }, schema: { type: "string" },
        mode: { type: "string" }, timeout: { type: "string", default: "600" },
        help: { type: "boolean" }, version: { type: "boolean" },
      },
    });
  } catch {
    throw new Failure(2, "Invalid options. See harnyx --help.");
  }
}

let json = process.argv.slice(2).includes("--json");
let taskId: string | undefined;
let apiKey: string | undefined;
function diagnostic(message: string, exit?: number) {
  const safe = stripVTControlCharacters(message)
    .replaceAll(apiKey ?? "\0", "[redacted]")
    .replace(/hnyx_[a-zA-Z0-9]+|\S*\/claim#token=\S+|authorization:(?! Bearer <api_key>\.?$)[^\n]*|cookie:[^\n]*/gi, "[redacted]")
    .replaceAll("\r", "").replaceAll("\x1b", "");
  console.error(json ? JSON.stringify({ message: safe, exit, task_id: taskId }) : safe);
}

function taskFailure(code?: string | null, detail?: string, charged?: string | null) {
  switch (code) {
    case "execution_timeout": return new Failure(5, "Execution timed out.");
    case "insufficient_credits": return new Failure(4, "Insufficient credits.");
    case "invalid_output": {
      const message = stripVTControlCharacters(detail ?? "")
        .replaceAll("\r", "").replaceAll("\x1b", "")
        .split("\n").filter(line => !/\bcharged\s*:/i.test(line)).join("\n").trimEnd();
      return new Failure(6, (message || "Invalid output.") + (charged === "0.00" ? "\nCharged: $0.00" : ""));
    }
    default: return new Failure(1, "Research task failed.");
  }
}

function failure(error: unknown) {
  if (error instanceof Failure) return error;
  if (error instanceof CredentialError) return new Failure(3, error.message);
  if (error instanceof AuthenticationError) {
    return new Failure(3, error.errorCode === "missing_authorization"
      ? error.message : "Authentication failed. Check your API key.");
  }
  if (error instanceof TimeoutError) return new Failure(5, "Timed out.");
  if (error instanceof TaskFailedError) {
    return taskFailure(error.code, error.message, error.task?.credits_charged);
  }
  if (error instanceof APIError) {
    if (["execution_timeout", "insufficient_credits", "invalid_output"].includes(error.errorCode ?? "")) {
      const body = error.responseBody;
      const charged = body && typeof body === "object" && "credits_charged" in body
        ? body.credits_charged : null;
      return taskFailure(error.errorCode, error.message, typeof charged === "string" ? charged : null);
    }
    return new Failure(1, `Research API error (HTTP ${error.statusCode}).`);
  }
  return new Failure(1, "Research request failed. Check your connection.");
}

const controller = new AbortController();
const { signal } = controller;
process.on("SIGINT", () => controller.abort(new Failure(130, "Interrupted.")));
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", () => {
    process.exitCode = 1;
    controller.abort(new Failure(1, "Output pipe closed."));
  });
}

async function main() {
  const { values, positionals } = argumentsForRun();
  json = !!values.json;
  if (values.help) return console.log(help);
  if (values.version) {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return console.log(pkg.version);
  }
  const [input] = positionals;
  const timeoutMs = Number(values.timeout) * 1000;
  const runtime = values.mode;
  if (!input?.trim() || positionals.length !== 1 ||
      !/^(?:\d+\.?\d*|\.\d+)$/.test(values.timeout) ||
      !(timeoutMs >= 1 && timeoutMs <= 2_147_483_647) ||
      (runtime !== undefined && runtime !== "hosted" && runtime !== "network")) {
    throw new Failure(2, "Expected one question, a positive timeout and hosted or network. See harnyx --help.");
  }
  const output_schema = values.schema === undefined ? undefined : schema(values.schema);
  const timer = setTimeout(() => controller.abort(new Failure(5, "Timed out.")), timeoutMs);
  try {
    const secrets = await credentials(signal, diagnostic);
    apiKey = secrets.api_key;
    signal.throwIfAborted();
    const client = new Harnyx({
      apiKey, baseUrl: apiOrigin,
      fetch: (url, init) => fetch(url, { ...init, redirect: "error", credentials: "omit" }),
    });
    const task = await client.run({
      input, output_schema, runtime, idempotencyKey: crypto.randomUUID(),
    }, {
      signal, timeoutMs, raiseOnFailure: false,
      onCreated({ id }) {
        if (typeof id !== "string" || id.includes("hnyx_") || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Failure(1, "Invalid task ID.");
        taskId = id;
        diagnostic(`Task: ${id}`);
      },
      onEvent(event) { diagnostic(event.type); },
    });
    signal.throwIfAborted();
    if (task.status === "failed") {
      throw taskFailure(task.error?.code, task.error?.message, task.credits_charged);
    }
    if (task.status !== "completed") throw new Failure(1, "Task did not complete.");
    const output = json ? JSON.stringify(task) : output_schema ? JSON.stringify(task.output) : task.output;
    if (typeof output !== "string") throw new Failure(1, "Unexpected task output.");
    // Match serialized secrets too, including object keys. Only replace URL
    // token characters in the fallback so surrounding JSON stays intact.
    let safe = output.replaceAll(apiKey, "[redacted]");
    if (secrets.claim_url) {
      const url = json || output_schema ? JSON.stringify(secrets.claim_url).slice(1, -1) : secrets.claim_url;
      safe = safe.replaceAll(url, "[redacted]");
    }
    safe = safe.replace(/https:\/\/[\w.-]+\.harnyx\.ai\/claim#token=[\w-]+/gi, "[redacted]");
    process.stdout.write(safe.endsWith("\n") ? safe : safe + "\n");
  } finally {
    clearTimeout(timer);
  }
}

main().catch((error) => {
  const problem = failure(signal.aborted ? signal.reason : error);
  const resume = taskId && [5, 130].includes(problem.exit)
    ? ` Retrieve task ${taskId} before rerunning. Local abort does not cancel server work.` : "";
  diagnostic(problem.message + resume, problem.exit);
  process.exitCode = problem.exit;
});
