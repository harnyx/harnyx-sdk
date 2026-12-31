#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  APIError, AuthenticationError, ConflictError, Harnyx, NotFoundError, TaskFailedError, TimeoutError,
  type JsonObject,
} from "./index.js";
import { apiOrigin, credentials, CredentialError } from "./credentials.js";

const help = `Usage: harnyx "question" [--schema FILE] [--json] [--timeout SECONDS] [--mode hosted|network] [--share]
       harnyx share TASK_ID [--revoke] [--json] [--timeout SECONDS]
  --schema FILE  Request JSON output matching a Draft 2020-12 schema
  --json         Print the full completed task
  --timeout N    Total seconds (default 600)
  --mode         Execution runtime (network shares input with an independent provider)
  --share        Publish the question, answer and evidence at a public link on success
  --revoke       Turn off a task's public link
  --help         Show this help
  --version      Show the installed version
If no key is configured, asking a question creates an account and stores credentials privately.`;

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
        share: { type: "boolean" }, revoke: { type: "boolean" },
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

type Secrets = Awaited<ReturnType<typeof credentials>>;

function print(output: string, secrets: Secrets, serialized: boolean) {
  // Match serialized secrets too, including object keys. Only replace URL
  // token characters in the fallback so surrounding JSON stays intact.
  let safe = output.replaceAll(secrets.api_key, "[redacted]");
  if (secrets.claim_url) {
    const url = serialized ? JSON.stringify(secrets.claim_url).slice(1, -1) : secrets.claim_url;
    safe = safe.replaceAll(url, "[redacted]");
  }
  safe = safe.replace(/https:\/\/[\w.-]+\.harnyx\.ai\/claim#token=[\w-]+/gi, "[redacted]");
  process.stdout.write(safe.endsWith("\n") ? safe : safe + "\n");
}

const productionReceipts = "https://harnyx.ai";

// Receipts live on the site next to the API: api.staging.harnyx.ai publishes
// to staging.harnyx.ai. Local and mock servers may serve both from one origin.
function apiTarget() {
  const override = [process.env.HARNYX_API_BASE_URL, process.env.HARNYX_API_URL]
    .map(value => value?.trim()).find(Boolean);
  let url: URL;
  try {
    url = new URL(override ?? apiOrigin);
    if (!["http:", "https:"].includes(url.protocol) ||
        url.username || url.password || url.search || url.hash) throw new Error();
  } catch {
    throw new Failure(2, "Expected HARNYX_API_BASE_URL or HARNYX_API_URL to be an http or https URL.");
  }
  const baseUrl = (url.origin + url.pathname).replace(/\/+$/, "");
  if (baseUrl === apiOrigin) return { baseUrl, custom: false, receiptOrigins: [productionReceipts] };
  const receiptOrigins = [url.origin, url.origin.replace(/\/\/api\.(?=[^/]*\.)/, "//")];
  // Harnyx deployments can also return the canonical production site.
  if (url.protocol === "https:" && url.hostname.endsWith(".harnyx.ai")) receiptOrigins.push(productionReceipts);
  return { baseUrl, custom: true, receiptOrigins };
}

type Target = ReturnType<typeof apiTarget>;

function isReceiptUrl(value: unknown, { receiptOrigins }: Target): value is string {
  return typeof value === "string" && receiptOrigins.some(origin =>
    value.startsWith(origin + "/r/") && /^[\w-]+(?:\.json)?$/.test(value.slice(origin.length + 3)));
}

async function shareTask(client: Harnyx, id: string, revoke: boolean, secrets: Secrets, target: Target) {
  try {
    if (revoke) {
      await client.revokeShare(id, { signal });
      return diagnostic("Share link revoked.");
    }
    const links = await client.share(id, { signal });
    if (!isReceiptUrl(links?.url, target) || !isReceiptUrl(links.json_url, target)) {
      throw new Failure(1, "Unexpected share response.");
    }
    print(json ? JSON.stringify(links) : links.url, secrets, json);
  } catch (error) {
    if (error instanceof NotFoundError) throw new Failure(1, "Research task not found for this API key.");
    if (error instanceof ConflictError) throw new Failure(1, "Only successfully completed tasks can be shared.");
    throw error;
  }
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
  const sharing = positionals[0] === "share" && positionals.length <= 2;
  const [input] = positionals;
  const timeoutMs = Number(values.timeout) * 1000;
  const runtime = values.mode;
  if (sharing && (
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(positionals[1] ?? "") ||
    values.share || values.schema !== undefined || runtime !== undefined)) {
    throw new Failure(2, "Expected harnyx share TASK_ID [--revoke]. See harnyx --help.");
  }
  if (!input?.trim() || (!sharing && (positionals.length !== 1 || values.revoke)) ||
      !/^(?:\d+\.?\d*|\.\d+)$/.test(values.timeout) ||
      !(timeoutMs >= 1 && timeoutMs <= 2_147_483_647) ||
      (runtime !== undefined && runtime !== "hosted" && runtime !== "network")) {
    throw new Failure(2, "Expected one question, a positive timeout and hosted or network. See harnyx --help.");
  }
  const output_schema = values.schema === undefined ? undefined : schema(values.schema);
  const target = apiTarget();
  // Stored keys belong to production. Never send them to another host, and
  // never save another host's signup in their place.
  if (target.custom && process.env.HARNYX_API_KEY === undefined) {
    throw new Failure(3, "Set HARNYX_API_KEY when overriding the API host. Stored credentials are for production only.");
  }
  const timer = setTimeout(() => controller.abort(new Failure(5, "Timed out.")), timeoutMs);
  try {
    const secrets = await credentials(signal, diagnostic, !sharing);
    apiKey = secrets.api_key;
    signal.throwIfAborted();
    const client = new Harnyx({
      apiKey, baseUrl: target.baseUrl,
      fetch: (url, init) => fetch(url, { ...init, redirect: "error", credentials: "omit" }),
    });
    if (sharing) return await shareTask(client, positionals[1]!, !!values.revoke, secrets, target);
    const task = await client.run({
      input, output_schema, runtime, share: values.share, idempotencyKey: crypto.randomUUID(),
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
    print(output, secrets, json || !!output_schema);
    if (values.share) {
      diagnostic(isReceiptUrl(task.share_url, target) ? `Share: ${task.share_url}`
        : `No share link was returned. Try: harnyx share ${taskId}`);
    }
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
