# Harnyx SDKs

Official Python and TypeScript SDKs for the [Harnyx Research API](https://harnyx.ai/docs).

## Command line (Node.js 20+)

```sh
npx harnyx "What changed between the last two Node.js LTS releases?"
```

Add `--share` to publish the question, answer and evidence at a public link, or
run `npx harnyx share <task_id>` for a completed task (`--revoke` turns it off).

The CLI creates an account if you have no configured key. Read about
[private credential storage, recovery and output formats](typescript/README.md#command-line)
before running it on a shared machine. The SDKs require an explicit key.

## Authentication

Create an API key in the [Harnyx Developer Console](https://console.harnyx.ai/api-keys) and expose it as `HARNYX_API_KEY`:

```sh
export HARNYX_API_KEY="hnyx_..."
```

## Python (`harnyx-sdk`)

Requires Python 3.10+.

```sh
pip install harnyx-sdk
```

```python
from harnyx import Harnyx

with Harnyx() as client:
    task = client.run(
        "Compare the published data-retention policies of Pinecone and Weaviate Cloud.",
        mode="deep",        # "deep" (default) or "fast"
        runtime="hosted",   # "hosted" (default) or "network"
    )
    print(task.output)
    print(task.citations)
```

Async client (`AsyncHarnyx`), streaming (`client.stream(task_id)`), structured outputs (`output_schema`), file uploads (`client.upload_input(...)`), and champion discovery (`client.champions()`) are included. See [`python/README.md`](python/README.md).

## TypeScript (`harnyx`)

Zero runtime dependencies. Requires Node.js 20+, Bun, Deno, or any runtime with standard `fetch` and Web Crypto.

```sh
npm install harnyx
```

```ts
import { Harnyx } from "harnyx";

const client = new Harnyx(); // reads HARNYX_API_KEY

const task = await client.run({
  input: "Compare the published data-retention policies of Pinecone and Weaviate Cloud.",
  mode: "deep",       // "deep" (default) or "fast"
  runtime: "hosted",  // "hosted" (default) or "network"
});

console.log(task.output);
console.log(task.citations);
```

See [`typescript/README.md`](typescript/README.md).

## Documentation & Links

- API documentation: [harnyx.ai/docs](https://harnyx.ai/docs)
- OpenAPI specification: [harnyx.ai/api/research.openapi.json](https://harnyx.ai/api/research.openapi.json)
- Developer Console: [console.harnyx.ai](https://console.harnyx.ai)

## License

MIT. See [LICENSE](LICENSE).
