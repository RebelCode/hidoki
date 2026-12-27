# TypeScript SDK

`@hidoki/sdk` is a `fetch` client that runs in Node 24, browsers, Workers and Deno. Its types and operation table are generated from [openapi.json](openapi.json), so they follow the server.

```ts
import { Hidoki } from '@hidoki/sdk';

const hidoki = new Hidoki({ baseUrl: 'https://chat.example.com', token: process.env.HIDOKI_TOKEN });

const channels = await hidoki.call('listChannels', { params: { ws: 1 } });
```

`call(operationId, { params, query, body }, { idempotencyKey, signal, headers })` calls any operation and returns the parsed body, typed from the spec.

- Errors: a failed call throws `HidokiError` with `status`, `code`, `type`, `detail`, `requestId`, `retryable`, `errors` (field errors) and `retryAfterMs`. A legacy-shaped error becomes the same class.
- Idempotency: every POST sends an `Idempotency-Key` (yours, or a random one reused on each retry).
- Retries: see [rate limits](rate-limits.md).
- Pagination: `for await (const t of hidoki.paginate('listChannelThreads', { params: { id } })) { ... }` walks the cursors.
- Events: `hidoki.events.poll(ws, { after })` and `hidoki.events.stream(ws, { types, signal })`, which resumes from the last id ([events](events.md)).
- MCP-equivalent actions: `hidoki.tool('read_thread', { threadId })` takes the MCP tool's arguments. `MCP_TOOLS` lists them.
- Approvals: `hidoki.waitForApproval(id)`, and `const { approval, wait } = await hidoki.approvals.request(workspaceId, { title, command })` then `await wait()`.
- Agents: `hidoki.agent.onRun(handler)` claims each run, gives the handler `progress`, `reply`, `stream` and `transcript`, and finishes the run when the handler returns (failed if it throws). A run another worker claimed first is skipped; a reply a policy holds makes it wait for the person's decision, then claim the run again and finish it. A failed run's status text is a fixed "Handler failed"; `onError` receives the error locally, and `formatErrorStatus` opts in to showing something. `stream()` returns a writer with `write(chunk)` and `finish()`; the chunks post as one reply when you finish.
- Webhooks: `verifyWebhook(headers, rawBody, secret)` ([webhooks](webhooks.md)).
- Legacy tokens: with `onTokenExchanged: async (token) => save(token)`, a client holding a legacy API token trades it for a current one the first time the server announces the cut-off, switches to it and saves it through your callback. If the callback throws, it's called again with the same token after the next answer.

`token` can be a function, for tokens that refresh. After the spec changes, `npm run generate -w sdk` rewrites the types and `npm run docs -w sdk` the reference pages.
