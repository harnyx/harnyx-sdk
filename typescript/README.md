# Harnyx TypeScript SDK (`harnyx`)

Official zero-dependency TypeScript/JavaScript client for the [Harnyx Research API](https://harnyx.ai/docs).

Works in Node.js 20+, Bun, Deno, and Edge runtimes with standard `fetch` and Web Crypto.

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

- `client.create(params)` — submit a task (`POST /v1/research/tasks`) with automatic `Idempotency-Key`
- `client.get(taskId)` — fetch task state (`GET /v1/research/tasks/{id}`)
- `client.wait(taskId, options?)` — poll until terminal status
- `client.stream(taskId, options?)` — iterate SSE events with automatic reconnect
- `client.list(params?)` — paginate account tasks (`GET /v1/research/tasks`)
- `client.uploadInput(file, filename)` / `client.reserveInputUpload(params)` — upload input files
- `client.champions()` — list runnable champions and benchmark medians

## License

MIT. See [LICENSE](LICENSE).
