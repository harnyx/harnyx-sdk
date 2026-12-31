# Harnyx Python SDK (`harnyx-sdk`)

Official Python client for the [Harnyx Research API](https://harnyx.ai/docs).

## Installation

```sh
pip install harnyx-sdk
```

Requires Python 3.10+.

## Quickstart

Set `HARNYX_API_KEY` in your environment (or pass `api_key=...` to `Harnyx()`):

```python
from harnyx import Harnyx

with Harnyx() as client:
    task = client.run(
        "Compare the published data-retention policies of Pinecone and Weaviate Cloud.",
        mode="deep",       # "deep" (default) or "fast"
        runtime="hosted",  # "hosted" (default) or "network"
    )
    print(task.output)
    for idx, citation in enumerate(task.citations or [], start=1):
        if citation is not None:
            print(f"[[{idx}]] {citation.url}")
```

## Async Client

```python
import asyncio
from harnyx import AsyncHarnyx


async def main() -> None:
    async with AsyncHarnyx() as client:
        task = await client.run("Summarize recent US SEC climate disclosure updates.", mode="fast")
        print(task.output)


asyncio.run(main())
```

## Streaming Progress Events

```python
from harnyx import Harnyx

with Harnyx() as client:
    task = client.run(
        "Compare Pinecone and Weaviate Cloud privacy policies.",
        on_event=lambda event: print(event.type),
    )
```

Or observe an existing task directly via `client.stream(task.id)`. Connections automatically reconnect if the server's 5-minute SSE window expires before task completion.

## File Uploads (Hosted Runtime)

```python
from pathlib import Path
from harnyx import Harnyx

with Harnyx() as client:
    uploaded = client.upload_input(Path("brief.pdf"))
    task = client.run(
        "Extract every compliance obligation mentioned in input/brief.pdf.",
        input_file_ids=[uploaded.file_id],
    )
```

## Low-Level Methods

- `client.create(...)` — submit a task (`POST /v1/research/tasks`) with automatic `Idempotency-Key`. Pass `share=True` to publish on success and receive `share_url` and `json_url` on the completed task
- `client.get(task_id)` — fetch task state (`GET /v1/research/tasks/{id}`)
- `client.wait(task_id)` — poll until terminal status
- `client.stream(task_id)` — iterate SSE task and tool-call events with automatic reconnect
- `client.list(limit=50, cursor=None)` — paginate account tasks (`GET /v1/research/tasks`)
- `client.share(task_id)` — publish a completed task and get its public `url` and `json_url` (`POST /v1/research/tasks/{id}/share`)
- `client.revoke_share(task_id)` — turn off the public links (`DELETE /v1/research/tasks/{id}/share`)
- `client.upload_input(file, filename=None)` / `client.reserve_input_upload(...)` — upload files (`POST /v1/research/tasks/input-uploads`)
- `client.champions()` — list runnable champions and benchmark medians (`GET /v1/research/champions`)

## License

MIT. See [LICENSE](LICENSE).
