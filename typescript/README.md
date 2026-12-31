# Harnyx TypeScript SDK (`harnyx`)

Official zero-dependency TypeScript/JavaScript client for the [Harnyx Research API](https://harnyx.ai/docs).

Works in Node.js 20+, Bun, Deno, and Edge runtimes with standard `fetch` and Web Crypto.

## Command line

With Node.js 20 or later, run a question directly. npm may ask to install the package.

```sh
npx harnyx "How do the two latest Node.js LTS releases differ?" > report.md
npx harnyx --timeout 120 --json "What changed in HTTP/3?" > task.json
printf '%s\n' '{"type":"array","items":{"type":"string"}}' > schema.json
npx harnyx --schema schema.json "List the sources for the HTTP/3 standard"
```

Pass one quoted question. Use `--` before a question that starts with a dash.
`--help` and `--version` run offline. The default `--mode hosted` uses managed
execution. **`--mode network` shares the question and schema with an independent
provider** and allows hosted fallback. Keep sensitive data out of network requests.
The CLI maps this flag to the API's `runtime` field.

On success stdout contains the report with a trailing newline. `--schema FILE`
sends a Draft 2020-12 JSON Schema object as `output_schema` (local fragment
references only, up to 80,000 compact characters) and prints a JSON value,
including `null` or a quoted string. `--json` takes precedence and prints the
entire completed task. Task IDs, event names and diagnostics go to stderr,
one JSON object per line with `--json`. Failures leave stdout empty.

| Exit | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Other API, task or connection failure |
| 2 | Invalid arguments or schema |
| 3 | Authentication, signup or credential storage failure |
| 4 | Insufficient credits |
| 5 | Local deadline or execution timeout |
| 6 | Invalid output. The diagnostic includes `Charged: $0.00` when confirmed by the task. |
| 130 | Interrupted with Ctrl-C |

`--timeout SECONDS` defaults to 600 and includes signup, task creation and
streaming. Local timeouts and interrupts do not cancel work on the server.
Retrieve the printed ID with `client.get(id)` before trying again. Each new
invocation can create another billable task.

### Share a report

```sh
npx harnyx --share "What changed in HTTP/3?" > report.md
npx harnyx share <task_id>
npx harnyx share <task_id> --revoke
```

**Anyone with the link can read the question, answer and evidence.** `--share`
publishes only if the task succeeds and prints `Share: <url>` to stderr, so
stdout still contains just the report. `harnyx share` prints the link for a
completed task to stdout, or `url` and `json_url` with `--json`. `--revoke`
turns the link off. These commands need the key that created the task and
never create an account.

### Credentials and recovery

The CLI checks `HARNYX_API_KEY` first, then `$XDG_CONFIG_HOME/harnyx/credentials.json`
(default `~/.config/harnyx/credentials.json`, Windows `%LOCALAPPDATA%\harnyx\credentials.json`).
Keep this directory outside Git checkouts. Only a missing key and file trigger
automatic signup. An empty key, unsafe file or rejected credential requires
manual correction.

The CLI contacts `https://api.harnyx.ai`. To target another deployment, set
`HARNYX_API_BASE_URL` (or `HARNYX_API_URL`, used if the first is empty) to an
http or https URL. An override also requires `HARNYX_API_KEY`: the CLI never
sends stored credentials to another host or signs up there.

On first signup the CLI saves both `api_key` and `claim_url` **in plaintext**.
The directory is owner-only (0700), the file is private (0600), and Windows
uses user-only access controls. Protect backups as well. Open the file privately
to retrieve your claim link. Never paste either secret into logs or chat.

If signup stops unexpectedly, first ensure no other CLI is running. Check the
same directory privately for `credentials.json` and `signup.pending`. An
intact pending file may contain the only copy of both secrets. Preserve it
and restore it as `credentials.json` only if the destination is absent.
If the response was lost, the claim link may be unrecoverable. Contact support
before removing an unresolved pending file or stale `signup.lock`. Alternatively,
supply an existing key through the environment. Library imports and
`new Harnyx()` never perform signup or read the CLI's file.

## Installation

```sh
npm install harnyx
```

## Quickstart

Set `HARNYX_API_KEY` in your environment (or pass `{ apiKey }` to `new Harnyx()`):

```ts
import { Harnyx } from "harnyx";

const client = new Harnyx();

const task = await client.run({
  input: "Compare the published data-retention policies of Pinecone and Weaviate Cloud.",
  mode: "deep",       // "deep" (default) or "fast"
  runtime: "hosted",  // "hosted" (default) or "network"
});

console.log(task.output);
console.log(task.citations);
```

## Streaming Progress Events

```ts
const task = await client.run(
  { input: "Compare Pinecone and Weaviate Cloud privacy policies." },
  {
    onEvent: (event) => {
      console.log(event.type);
    },
  },
);
```

Or observe an existing task with `for await (const event of client.stream(taskId))`. The client automatically reconnects if the server's 5-minute SSE window closes before the task reaches a terminal state.

## File Uploads (Hosted Runtime)

```ts
import { readFile } from "node:fs/promises";
import { Harnyx } from "harnyx";

const client = new Harnyx();
const uploaded = await client.uploadInput(await readFile("brief.pdf"), "brief.pdf");

const task = await client.run({
  input: "Extract every compliance obligation mentioned in input/brief.pdf.",
  input_file_ids: [uploaded.file_id],
});
```

## Low-Level Methods

- `client.create(params)` — submit a task (`POST /v1/research/tasks`) with automatic `Idempotency-Key`. Set `share: true` to publish on success and receive `share_url` and `json_url` on the completed task
- `client.get(taskId)` — fetch task state (`GET /v1/research/tasks/{id}`)
- `client.wait(taskId, options?)` — poll until terminal status
- `client.stream(taskId, options?)` — iterate SSE events with automatic reconnect
- `client.list(params?)` — paginate account tasks (`GET /v1/research/tasks`)
- `client.share(taskId)` — publish a completed task and get its public `url` and `json_url` (`POST /v1/research/tasks/{id}/share`)
- `client.revokeShare(taskId)` — turn off the public links (`DELETE /v1/research/tasks/{id}/share`)
- `client.uploadInput(file, filename)` / `client.reserveInputUpload(params)` — upload input files
- `client.champions()` — list runnable champions and benchmark medians

## License

MIT. See [LICENSE](LICENSE).
