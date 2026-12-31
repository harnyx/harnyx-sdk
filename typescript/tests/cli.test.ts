import { spawn } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const api_key = "hnyx_" + "a".repeat(43);
const claim_url = "https://developer.harnyx.ai/claim#token=private";
const account_id = "48e06953-fc0f-44af-bb97-886031083e26";
const id = "task-1";
const signup = "/v1/agents/signup";
const tasks = "/v1/research/tasks";
const bin = resolve("dist/cli.mjs");
let home: string, directory: string, file: string, preload: string;
let requests: { url: string; body: string; headers: IncomingMessage["headers"] }[];
let handle: (url: string, res: ServerResponse) => void;
let server: ReturnType<typeof createServer>;

function event(res: ServerResponse, type: string, task: object) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(`event: ${type}\ndata: ${JSON.stringify({ type, task_id: id, task, raw: "PRIVATE" })}\n\n`);
}

function respond(url: string, res: ServerResponse) {
  if (url === signup) return res.end(JSON.stringify({ account_id, api_key, claim_url }));
  if (url === tasks) return res.end(JSON.stringify({ id, status: "queued" }));
  event(res, "task.completed", { id, status: "completed", output: "report" });
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "harnyx-"));
  directory = join(home, "harnyx");
  file = join(directory, "credentials.json");
  preload = join(home, "mock.mjs");
  requests = [];
  handle = respond;
  server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url!, headers: req.headers, body });
    handle(req.url!, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error();
  // Only the production origin is trusted unless a test overrides the API host.
  writeFileSync(preload, `
    const request = globalThis.fetch;
    const origin = process.env.TEST_API_ORIGIN ?? "https://api.harnyx.ai";
    globalThis.fetch = (url, init) => {
      if (!url.startsWith(origin + "/") || init.credentials !== "omit" ||
          init.redirect !== "error") throw Error("Unsafe request");
      return request("http://127.0.0.1:${address.port}" + new URL(url).pathname, init);
    };
  `);
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  rmSync(home, { recursive: true, force: true });
});

async function run(args: string[], key?: string, interrupt = false, overrides: Record<string, string> = {}) {
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, LOCALAPPDATA: home };
  for (const name of ["HARNYX_API_KEY", "HARNYX_API_BASE_URL", "HARNYX_API_URL"]) {
    delete (env as NodeJS.ProcessEnv)[name];
  }
  Object.assign(env, overrides);
  if (key !== undefined) Object.assign(env, { HARNYX_API_KEY: key });
  const child = spawn(process.execPath, ["--import", preload, bin, ...args], { env, cwd: home });
  let out = "", err = "";
  child.stdout.on("data", chunk => { out += chunk; });
  child.stderr.on("data", chunk => {
    err += chunk;
    if (interrupt && String(chunk).includes("Task:")) child.kill("SIGINT");
  });
  const exit = await new Promise<number | null>((done, reject) => {
    child.on("error", reject);
    child.on("close", done);
  });
  expect(out + err).not.toMatch(/PRIVATE|hnyx_|#token=|\x1b/);
  if (exit !== 0) expect(out).toBe("");
  return { exit, out, err };
}

it("serializes first signup and reuses private credentials", async () => {
  handle = (url, res) => {
    if (url === signup) setTimeout(() => respond(url, res), 200);
    else respond(url, res);
  };
  const results = await Promise.all([run(["q"]), run(["q"])]);
  for (const result of results) {
    expect(result).toMatchObject({ exit: 0, out: "report\n" });
    expect(result.err).toContain("Task: task-1\ntask.completed");
  }
  expect(results.some(r => r.err.includes("credentials.json"))).toBe(true);
  expect(requests.filter(r => r.url === signup)).toMatchObject([{ body: "{}" }]);
  expect(requests[0]!.headers.authorization).toBeUndefined();
  expect(requests[0]!.headers.cookie).toBeUndefined();
  expect(new Set(requests.filter(r => r.url === tasks).map(r => r.headers["idempotency-key"])).size).toBe(2);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ api_key, claim_url });
  expect(statSync(directory).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

it("checks arguments before credentials or network", async () => {
  for (const flag of ["--version", "--help"]) expect((await run([flag], "")).exit).toBe(0);
  writeFileSync(join(home, "bad"), '{"type":"nonsense"}');
  writeFileSync(join(home, "external"), '{"items":{"$ref":"https://example.org/schema"}}');
  for (const args of [["q", "--schema", "external"], [], [" "], ["a", "b"], ["q", "--mode", "fast"], ["q", "--timeout", "0"],
    ["q", "--schema", "bad"], ["q", "--schema", "missing"], ["q", "--unknown"]]) {
    const result = await run([...args, "--json"], "");
    expect(JSON.parse(result.err).exit).toBe(2);
    expect(result.exit).toBe(2);
  }
  expect(requests).toHaveLength(0);
  expect(existsSync(directory)).toBe(false);
});

it("fails closed on bad configuration unless an environment key overrides it", async () => {
  for (const bad of ["", "bogus"]) expect((await run(["q"], bad)).exit).toBe(3);
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(file, "{", { mode: 0o600 });
  expect((await run(["q"])).exit).toBe(3);
  writeFileSync(file, JSON.stringify({ api_key, claim_url }));
  chmodSync(file, 0o644);
  expect((await run(["q"])).exit).toBe(3);
  rmSync(file);
  symlinkSync("missing", file);
  expect((await run(["q"])).exit).toBe(3);
  rmSync(directory, { recursive: true });
  symlinkSync(home, directory);
  expect((await run(["q"])).exit).toBe(3);
  expect(requests).toHaveLength(0);
  expect((await run(["q"], api_key)).exit).toBe(0);
  expect(requests[0]!.headers.authorization).toBe("Bearer " + api_key);
});

it.each([307, 429, 503, 200])("does not retry denied or uncertain signup (HTTP %s)", async status => {
  handle = (_, res) => {
    res.writeHead(status, { Location: "/unexpected" });
    res.end("{}");
  };
  expect((await run(["q"])).exit).toBe(3);
  if (status !== 429) expect((await run(["q"])).exit).toBe(3);
  expect(requests).toHaveLength(1);
  expect(existsSync(join(directory, "signup.pending"))).toBe(status !== 429);
});

it.each([[401, 3], [429, 1], [402, 4], [422, 1]])("maps HTTP %s and never signs up again", async (status, exit) => {
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(file, JSON.stringify({ api_key, claim_url }), { mode: 0o600 });
  handle = (_, res) => {
    res.writeHead(status!, { "Retry-After": "0" });
    res.end(JSON.stringify({ message: api_key, error_code: status === 402 ? "insufficient_credits" : "error" }));
  };
  const result = await run(["q", "--json"]);
  expect(result.exit).toBe(exit);
  expect(JSON.parse(result.err).exit).toBe(exit);
  expect(requests.every(r => r.url === tasks)).toBe(true);
  expect(new Set(requests.map(r => r.headers["idempotency-key"])).size).toBe(1);
});

it("uses schema output including null, string and full JSON precedence", async () => {
  writeFileSync(join(home, "schema"), '{"type":["string","null"]}');
  const args = ["q", "--schema", "schema", "--mode", "network"];
  let output: string | null = null;
  handle = (url, res) => url === tasks ? respond(url, res) :
    event(res, "task.completed", { id, status: "completed", output });
  expect((await run(args, api_key)).out).toBe("null\n");
  expect(JSON.parse(requests[0]!.body)).toEqual({
    input: "q", runtime: "network", output_schema: { type: ["string", "null"] },
  });
  output = "answer";
  expect((await run(args, api_key)).out).toBe('"answer"\n');
  const result = await run([...args, "--json"], api_key);
  expect(JSON.parse(result.out)).toEqual({ id, status: "completed", output });
  expect(result.err.trim().split("\n").map(line => JSON.parse(line).message)).toEqual(["Task: task-1", "task.completed"]);
});

it.each([["invalid_output", 6], ["execution_timeout", 5], ["insufficient_credits", 4], ["other", 1]])(
  "reconnects by ID and reports late %s", async (code, exit) => {
    let first = true;
    handle = (url, res) => {
      if (url === tasks) return respond(url, res);
      if (first) {
        first = false;
        return event(res, "task.snapshot", { id, status: "in_progress" });
      }
      event(res, "task.failed", {
        id, status: "failed", credits_charged: "0.00",
        error: { code, message: "error: wrong type\n --> /answer" },
      });
    };
    const result = await run(["q"], api_key);
    expect(result.exit).toBe(exit);
    expect(requests.map(r => r.url)).toEqual([tasks, tasks + "/" + id, tasks + "/" + id]);
    if (exit === 6) expect(result.err).toContain("error: wrong type\n --> /answer\nCharged: $0.00");
  },
);

it("bounds create and handles interrupt before the first SSE event", async () => {
  handle = () => {};
  expect((await run(["q", "--timeout", "0.2"], api_key)).exit).toBe(5);
  handle = (url, res) => { if (url === tasks) respond(url, res); };
  const result = await run(["q"], api_key, true);
  expect(result.exit).toBe(130);
  expect(result.err).toContain("Retrieve task task-1");
});

it("distinguishes a payment challenge from insufficient credits", async () => {
  handle = (_, res) => {
    res.writeHead(402, { "Payment-Required": "PRIVATE" });
    res.end("{}");
  };
  expect((await run(["q"], api_key)).exit).toBe(1);
});

it("keeps private recovery data if another file appears during signup", async () => {
  handle = (url, res) => {
    writeFileSync(file, "existing", { mode: 0o600 });
    respond(url, res);
  };
  const result = await run(["q"]);
  expect(result.exit).toBe(3);
  expect(result.err).toContain("signup.pending");
  expect(readFileSync(file, "utf8")).toBe("existing");
  const pending = join(directory, "signup.pending");
  expect(statSync(pending).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(pending, "utf8"))).toEqual({ api_key, claim_url });
});

it("never puts credentials in a checkout", async () => {
  mkdirSync(join(home, ".git"));
  expect((await run(["q"])).exit).toBe(3);
  expect(requests).toHaveLength(0);
  expect(existsSync(directory)).toBe(false);
});

it("redacts secrets and preserves structured invalid-output diagnostics", async () => {
  handle = (_, res) => {
    res.writeHead(422);
    res.end(JSON.stringify({
      error_code: "invalid_output", credits_charged: "0.00",
      message: `error: wrong type\nAuthorization: Bearer ${api_key}\n${claim_url}`,
    }));
  };
  const result = await run(["q", "--json"], api_key);
  expect(result.exit).toBe(6);
  expect(JSON.parse(result.err).message).toContain("Charged: $0.00");
});

it("redacts echoed credentials in reports, schema output and full task JSON", async () => {
  writeFileSync(join(home, "schema"), "{}");
  handle = (url, res) => {
    if (url === tasks || url === signup) return respond(url, res);
    event(res, "task.completed", {
      id, status: "completed", output: `before ${api_key} ${claim_url} after`,
      metadata: { api_key, claim_url },
    });
  };
  const report = "before [redacted] [redacted] after";
  expect((await run(["q"])).out).toBe(report + "\n");
  expect(JSON.parse((await run(["q", "--schema", "schema"])).out)).toBe(report);
  const result = await run(["q", "--json"], api_key);
  expect(JSON.parse(result.out)).toMatchObject({
    output: report, metadata: { api_key: "[redacted]", claim_url: "[redacted]" },
  });
});

it.each(["1.00", null, "0.00"])("only prints verified charge summaries for %s", async charged => {
  const message = "error: wrong type\n --> /answer\nCharged: $0.00\n  Ch\x1b[31marged: $9.99";
  handle = (url, res) => {
    if (url === tasks) return respond(url, res);
    event(res, "task.failed", {
      id, status: "failed", credits_charged: charged, error: { code: "invalid_output", message },
    });
  };
  const result = await run(["q"], api_key);
  expect(result.exit).toBe(6);
  expect(result.err).toContain("error: wrong type\n --> /answer");
  expect(result.err.match(/Charged:.*/g) ?? []).toEqual(charged === "0.00" ? ["Charged: $0.00"] : []);
  handle = (_, res) => {
    res.writeHead(422);
    res.end(JSON.stringify({ error_code: "invalid_output", message, credits_charged: charged }));
  };
  const api = await run(["q", "--json"], api_key);
  expect(api.exit).toBe(6);
  expect(JSON.parse(api.err).message).toBe("error: wrong type\n --> /answer" +
    (charged === "0.00" ? "\nCharged: $0.00" : ""));
});

it("checks local references only in schema positions", async () => {
  const args = ["q", "--schema", "schema"];
  const literal = { $ref: "literal", $dynamicRef: "data" };
  const schema = {
    const: literal, enum: [literal], examples: [literal], default: literal,
    properties: { $ref: { const: literal }, nested: { $ref: "#/$defs/local" } },
    $defs: { local: { type: "string" } },
  };
  writeFileSync(join(home, "schema"), JSON.stringify(schema));
  expect((await run(args, api_key)).exit).toBe(0);
  expect(JSON.parse(requests[0]!.body).output_schema).toEqual(schema);
  requests = [];
  for (const invalid of [
    { $defs: { nested: { $ref: "external" } } },
    { properties: { value: { anyOf: [{ $dynamicRef: "external" }] } } },
    { prefixItems: [{ contains: { $ref: "external" } }] },
  ]) {
    writeFileSync(join(home, "schema"), JSON.stringify(invalid));
    expect((await run(args)).exit).toBe(2);
  }
  expect(requests).toHaveLength(0);
});

it("surfaces missing-key guidance without attempting signup", async () => {
  const message = "Use the original account’s API key and retry with Authorization: Bearer <api_key>.";
  handle = (_, res) => {
    res.writeHead(401);
    res.end(JSON.stringify({ error_code: "missing_authorization", message }));
  };
  const result = await run(["q"], api_key);
  expect(result).toEqual({ exit: 3, out: "", err: message + "\n" });
  expect(requests.map(request => request.url)).toEqual([tasks]);
});

const share_url = "https://harnyx.ai/r/" + "t".repeat(43);
const links = { url: share_url, json_url: share_url + ".json" };

it("publishes on request and keeps the share link out of the report", async () => {
  let task: object = { id, status: "completed", output: "report", share_url, json_url: links.json_url };
  handle = (url, res) => url === tasks ? respond(url, res) : event(res, "task.completed", task);
  expect(await run(["q", "--share"], api_key)).toEqual({
    exit: 0, out: "report\n", err: `Task: task-1\ntask.completed\nShare: ${share_url}\n`,
  });
  expect(JSON.parse(requests[0]!.body)).toEqual({ input: "q", share: true });
  const full = await run(["q", "--share", "--json"], api_key);
  expect(JSON.parse(full.out)).toEqual(task);
  expect(JSON.parse(full.err.trim().split("\n").at(-1)!).message).toBe("Share: " + share_url);
  for (const bad of [undefined, null, claim_url, "https://example.org/r/x"]) {
    task = { id, status: "completed", output: "report", share_url: bad };
    const result = await run(["q", "--share"], api_key);
    expect(result).toMatchObject({ exit: 0, out: "report\n" });
    expect(result.err).toContain("No share link was returned. Try: harnyx share task-1");
  }
});

it("shares and revokes an existing task", async () => {
  const methods: string[] = [];
  server.prependListener("request", req => { methods.push(req.method!); });
  handle = (_, res) => {
    if (methods.at(-1) === "DELETE") { res.writeHead(204); return res.end(); }
    res.end(JSON.stringify(links));
  };
  expect(await run(["share", account_id], api_key)).toEqual({ exit: 0, out: share_url + "\n", err: "" });
  expect(JSON.parse((await run(["share", account_id, "--json"], api_key)).out)).toEqual(links);
  expect(await run(["share", account_id, "--revoke"], api_key)).toEqual({
    exit: 0, out: "", err: "Share link revoked.\n",
  });
  expect(methods).toEqual(["POST", "POST", "DELETE"]);
  expect(requests.every(r => r.url === `${tasks}/${account_id}/share`)).toBe(true);
  expect(requests.every(r => r.headers.authorization === "Bearer " + api_key)).toBe(true);
});

it.each([[404, 1, "not found"], [409, 1, "Only successfully completed"], [401, 3, "Authentication failed"]])(
  "reports share HTTP %s without echoing secrets", async (status, exit, message) => {
    handle = (_, res) => {
      res.writeHead(status);
      res.end(JSON.stringify({ error_code: "error", message: `${api_key} ${claim_url}` }));
    };
    const result = await run(["share", account_id], api_key);
    expect(result.exit).toBe(exit);
    expect(result.err).toContain(message);
  },
);

it("rejects unexpected share links", async () => {
  for (const url of [claim_url, api_key, null]) {
    handle = (_, res) => { res.end(JSON.stringify({ ...links, url })); };
    expect((await run(["share", account_id], api_key)).exit).toBe(1);
  }
});

it("checks share arguments and never signs up to share", async () => {
  for (const args of [["share"], ["share", "task-1"], ["share", account_id, "extra"], ["q", "--revoke"],
    ["share", account_id, "--share"], ["share", account_id, "--mode", "hosted"],
    ["share", account_id, "--schema", "missing"], ["share", account_id, "--timeout", "0"]]) {
    expect((await run(args, api_key)).exit).toBe(2);
  }
  const result = await run(["share", account_id]);
  expect(result.exit).toBe(3);
  expect(result.err).toContain("No API key found");
  expect(requests).toHaveLength(0);
});

const staging = "https://api.staging.harnyx.ai";
const receipt = (origin: string) => ({ url: `${origin}/r/token`, json_url: `${origin}/r/token.json` });

it.each([
  ["HARNYX_API_BASE_URL", staging, staging, "https://staging.harnyx.ai"],
  ["HARNYX_API_URL", staging + "/", staging, "https://staging.harnyx.ai"],
  ["HARNYX_API_BASE_URL", staging, staging, "https://harnyx.ai"],
  ["HARNYX_API_BASE_URL", "http://localhost:8080/", "http://localhost:8080", "http://localhost:8080"],
])("honors %s=%s for share, revoke and --share", async (name, value, origin, site) => {
  const overrides = { [name]: value, TEST_API_ORIGIN: origin };
  const { url, json_url } = receipt(site);
  handle = (path, res) => {
    if (path.endsWith("/share")) return res.end(JSON.stringify({ url, json_url }));
    if (path === tasks) return respond(path, res);
    event(res, "task.completed", { id, status: "completed", output: "report", share_url: url, json_url });
  };
  expect(await run(["share", account_id], api_key, false, overrides)).toEqual({ exit: 0, out: url + "\n", err: "" });
  const created = await run(["q", "--share"], api_key, false, overrides);
  expect(created).toMatchObject({ exit: 0, out: "report\n" });
  expect(created.err).toContain("Share: " + url);
  handle = (_, res) => { res.writeHead(204); res.end(); };
  expect((await run(["share", account_id, "--revoke"], api_key, false, overrides)).exit).toBe(0);
  expect(requests.map(r => r.url)).toEqual([
    `${tasks}/${account_id}/share`, tasks, `${tasks}/${id}`, `${tasks}/${account_id}/share`,
  ]);
});

it("prefers HARNYX_API_BASE_URL and falls back when it is empty", async () => {
  handle = (_, res) => { res.end(JSON.stringify(receipt("https://staging.harnyx.ai"))); };
  for (const overrides of [
    { HARNYX_API_BASE_URL: staging, HARNYX_API_URL: "https://other.example" },
    { HARNYX_API_BASE_URL: "", HARNYX_API_URL: staging },
  ]) {
    const result = await run(["share", account_id], api_key, false, { ...overrides, TEST_API_ORIGIN: staging });
    expect(result.exit).toBe(0);
  }
});

it("rejects receipt links outside the target deployment", async () => {
  const reject = async (urls: string[], overrides: Record<string, string>) => {
    // Each concurrent run uses its own task ID to select its response.
    const ids = urls.map((_, index) => account_id.slice(0, -1) + index);
    handle = (path, res) => {
      const url = urls[ids.findIndex(task => path === `${tasks}/${task}/share`)];
      res.end(JSON.stringify({ url, json_url: url }));
    };
    requests = [];
    const results = await Promise.all(ids.map(task => run(["share", task], api_key, false, overrides)));
    for (const result of results) {
      expect(result).toEqual({ exit: 1, out: "", err: "Unexpected share response.\n" });
    }
    expect(requests).toHaveLength(urls.length);
  };
  const hostile = [
    "https://evil.example/r/token", "javascript:alert(1)//harnyx.ai/r/token",
    "https://staging.harnyx.ai.evil.example/r/token", "https://staging.harnyx.ai@evil.example/r/token",
    "https://evilstaging.harnyx.ai/r/token", "http://staging.harnyx.ai/r/token",
    "https://staging.harnyx.ai/r/../claim", "https://staging.harnyx.ai/r/token?next=evil",
  ];
  await reject(hostile, { HARNYX_API_BASE_URL: staging, TEST_API_ORIGIN: staging });
  await reject(["https://staging.harnyx.ai/r/token", "https://api.harnyx.ai/r/token"], {});
  await reject(["http://localhost:9999/r/token", "https://harnyx.ai/r/token"], {
    HARNYX_API_BASE_URL: "http://localhost:8080", TEST_API_ORIGIN: "http://localhost:8080",
  });
});

it("rejects invalid API overrides before any request", async () => {
  for (const value of ["ftp://api.harnyx.ai", "javascript:alert(1)", "api.harnyx.ai", "https://user:pw@api.harnyx.ai"]) {
    const result = await run(["q"], api_key, false, { HARNYX_API_BASE_URL: value });
    expect(result.exit).toBe(2);
    expect(result.err).toContain("http or https URL");
  }
  expect(requests).toHaveLength(0);
});

it("never sends stored credentials to an overridden host or signs up there", async () => {
  const overrides = { HARNYX_API_BASE_URL: staging, TEST_API_ORIGIN: staging };
  expect((await run(["q"], undefined, false, overrides)).exit).toBe(3);
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(file, JSON.stringify({ api_key, claim_url }), { mode: 0o600 });
  for (const args of [["q"], ["share", account_id]]) {
    const result = await run(args, undefined, false, overrides);
    expect(result.exit).toBe(3);
    expect(result.err).toContain("Set HARNYX_API_KEY");
  }
  expect(requests).toHaveLength(0);
  // Spelling out the production host is not an override.
  expect((await run(["q"], undefined, false, { HARNYX_API_BASE_URL: "https://api.harnyx.ai/" })).exit).toBe(0);
});
