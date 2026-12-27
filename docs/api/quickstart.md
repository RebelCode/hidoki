# Quickstart

Create an API token under Settings, API tokens. Every example below reads the server address and the token from the environment:

```sh
export HIDOKI_URL=https://chat.example.com
export HIDOKI_TOKEN=<token>
```

Three commands: find your workspace, find a channel, start a thread.

```sh
curl -H "Authorization: Bearer $HIDOKI_TOKEN" -H "Hidoki-Version: 2026-11-24" $HIDOKI_URL/api/v1/workspaces
curl -H "Authorization: Bearer $HIDOKI_TOKEN" -H "Hidoki-Version: 2026-11-24" $HIDOKI_URL/api/v1/workspaces/1/channels
curl -H "Authorization: Bearer $HIDOKI_TOKEN" -H "Hidoki-Version: 2026-11-24" -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" -d '{"title": "Release plan", "content": "Draft attached."}' \
  $HIDOKI_URL/api/v1/channels/1/threads
```

The `Hidoki-Version` header pins the response shapes and turns errors into [problem+json](problems.md); see [versions](versions.md). `Idempotency-Key` makes a retried POST safe: the second request with the same key returns the first result.

The same thing with the [SDK](sdk.md):

```ts
// examples/quickstart.ts
import { Hidoki } from '@hidoki/sdk';

// Lists the channels in a workspace and starts a thread in the first one.
export async function quickstart(hidoki: Hidoki, workspaceId: number) {
  const channels = await hidoki.call('listChannels', { params: { ws: workspaceId } });
  const channel = channels.data[0];
  if (!channel) throw new Error('The workspace has no channels this token can see');
  const thread = await hidoki.call('createThread', {
    params: { id: channel.id },
    body: { title: 'Release plan', content: 'Draft attached.' },
  });
  return { channel: channel.name, threadId: thread.id };
}
```

Create a token with only the scopes a job needs (`POST /me/credentials`, from a fresh sign-in) and limit it to channels when it can be. The [reference](reference/README.md) lists the scopes each operation needs.
