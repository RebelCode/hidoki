# Threads

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## listChannelThreads

List the threads in a channel, most recently active first

`GET /api/v1/channels/{id}/threads` · scopes: `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `limit` | query | string |  |
| `cursor` | query | string |  |
| `pinned` | query | string |  |
| `closed` | query | string |  |
| `updatedAfter` | query | string |  |
| `authorId` | query | string |  |
| `include` | query | string |  |
| `before` | query | string |  |
| `beforeId` | query | string |  |

MCP tool: `list_channel_threads`

```sh
curl -X GET "$HIDOKI_URL/api/v1/channels/1/threads" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listChannelThreads', { params: { id: 1 } });
```

## createThread

Start a thread in a channel

`POST /api/v1/channels/{id}/threads` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `title` (required), `content`, `attachments`, `recipients`, `groups`, `notifyAudience`, `parts`, `poll`

MCP tool: `post_thread`

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/threads" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"title":"Release plan"}'
```

```ts
await hidoki.call('createThread', { params: { id: 1 }, body: {"title":"Release plan"} });
```

## deleteComment

Delete a comment

`DELETE /api/v1/comments/{id}` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `delete_comment`

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/comments/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteComment', { params: { id: 1 } });
```

## updateComment

Edit a comment's content or attachments

`PATCH /api/v1/comments/{id}` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `content`, `attachments`, `parts`

MCP tool: `edit_comment`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/comments/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateComment', { params: { id: 1 }, body: {} });
```

## removeCommentLinkPreview

Remove a comment's link preview for everyone

`DELETE /api/v1/comments/{id}/link-preview` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/comments/1/link-preview" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('removeCommentLinkPreview', { params: { id: 1 } });
```

## restoreCommentLinkPreview

Bring back a comment's removed link preview

`POST /api/v1/comments/{id}/link-preview` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/comments/1/link-preview" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('restoreCommentLinkPreview', { params: { id: 1 } });
```

## deleteThread

Delete a thread

`DELETE /api/v1/threads/{id}` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/threads/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteThread', { params: { id: 1 } });
```

## getThread

Read a thread

`GET /api/v1/threads/{id}` · scopes: `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `include` | query | string |  |

MCP tool: `get_thread`

```sh
curl -X GET "$HIDOKI_URL/api/v1/threads/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getThread', { params: { id: 1 } });
```

## updateThread

Edit a thread's title, content or attachments

`PATCH /api/v1/threads/{id}` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `title`, `content`, `attachments`, `parts`

MCP tool: `edit_thread`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/threads/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateThread', { params: { id: 1 }, body: {} });
```

## closeThread

Close a thread

`POST /api/v1/threads/{id}/close` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `summarize`, `saveToNotion`

MCP tool: `close_thread`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/close" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('closeThread', { params: { id: 1 }, body: {} });
```

## listComments

List the comments in a thread, oldest first by default

`GET /api/v1/threads/{id}/comments` · scopes: `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `limit` | query | string |  |
| `cursor` | query | string |  |
| `order` | query | string |  |
| `afterObjIndex` | query | string |  |
| `around` | query | string |  |
| `includeDeleted` | query | string |  |
| `include` | query | string |  |
| `beforeObjIndex` | query | string |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/threads/1/comments" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listComments', { params: { id: 1 } });
```

## createComment

Comment on a thread, optionally closing or reopening it

`POST /api/v1/threads/{id}/comments` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `content` (required), `attachments`, `recipients`, `groups`, `notifyAudience`, `parts`, `poll`, `threadAction`, `summary`

MCP tool: `post_comment`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/comments" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"content":"Draft attached."}'
```

```ts
await hidoki.call('createComment', { params: { id: 1 }, body: {"content":"Draft attached."} });
```

## getThreadEmailAddress

Get the private email address that posts into this thread, making one the first time

`POST /api/v1/threads/{id}/email-address` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/email-address" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getThreadEmailAddress', { params: { id: 1 } });
```

## resetThreadEmailAddress

Disable this thread's email address and get a new one

`POST /api/v1/threads/{id}/email-address/reset` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/email-address/reset" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('resetThreadEmailAddress', { params: { id: 1 } });
```

## removeThreadLinkPreview

Remove a thread's link preview for everyone

`DELETE /api/v1/threads/{id}/link-preview` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/threads/1/link-preview" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('removeThreadLinkPreview', { params: { id: 1 } });
```

## restoreThreadLinkPreview

Bring back a thread's removed link preview

`POST /api/v1/threads/{id}/link-preview` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/link-preview" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('restoreThreadLinkPreview', { params: { id: 1 } });
```

## moveThread

Move a thread to another channel

`POST /api/v1/threads/{id}/move` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `channelId` (required)

MCP tool: `move_thread`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/move" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"channelId":1}'
```

```ts
await hidoki.call('moveThread', { params: { id: 1 }, body: {"channelId":1} });
```

## pinThread

Pin a thread

`POST /api/v1/threads/{id}/pin` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `pin_thread`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/pin" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('pinThread', { params: { id: 1 } });
```

## reopenThread

Reopen a closed thread

`POST /api/v1/threads/{id}/reopen` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `reopen_thread`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/reopen" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('reopenThread', { params: { id: 1 } });
```

## draftThreadSummary

Have the model draft a summary of a thread, for the comment that closes it

`POST /api/v1/threads/{id}/summary` · scopes: `threads:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `summarize_thread`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/summary" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('draftThreadSummary', { params: { id: 1 } });
```

## getThreadTranscript

A thread rendered compactly for a model's context window

`GET /api/v1/threads/{id}/transcript` · scopes: `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `format` | query | string |  |
| `sinceObjIndex` | query | string |  |
| `since` | query | string |  |
| `maxChars` | query | string |  |

MCP tool: `read_thread`

```sh
curl -X GET "$HIDOKI_URL/api/v1/threads/1/transcript" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getThreadTranscript', { params: { id: 1 } });
```

## unpinThread

Unpin a thread

`POST /api/v1/threads/{id}/unpin` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `unpin_thread`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/unpin" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('unpinThread', { params: { id: 1 } });
```

## bulkMoveThreads

Move several threads to another channel, all or none

`POST /api/v1/threads/bulk-move` · scopes: `threads:write`

Body fields: `threadIds` (required), `channelId` (required)

MCP tool: `bulk_move_threads`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/bulk-move" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"threadIds":[1],"channelId":1}'
```

```ts
await hidoki.call('bulkMoveThreads', { body: {"threadIds":[1],"channelId":1} });
```
