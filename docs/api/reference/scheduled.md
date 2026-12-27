# Scheduled

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## deleteScheduledPost

Delete a scheduled post, so it's never sent

`DELETE /api/v1/scheduled-posts/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `cancel_scheduled_post`

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/scheduled-posts/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteScheduledPost', { params: { id: 1 } });
```

## getScheduledPost

Read one of your scheduled posts

`GET /api/v1/scheduled-posts/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/scheduled-posts/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getScheduledPost', { params: { id: 1 } });
```

## updateScheduledPost

Change what a scheduled post says, who it notifies, or when it goes

`PATCH /api/v1/scheduled-posts/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `title`, `content`, `attachments`, `recipients`, `groups`, `notifyAudience`, `parts`, `poll`, `sendAt`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/scheduled-posts/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateScheduledPost', { params: { id: 1 }, body: {} });
```

## sendScheduledPostNow

Post a scheduled post now

`POST /api/v1/scheduled-posts/{id}/send`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/scheduled-posts/1/send" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('sendScheduledPostNow', { params: { id: 1 } });
```

## listScheduledPosts

List your scheduled posts in a workspace, soonest first

`GET /api/v1/workspaces/{ws}/scheduled-posts`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `limit` | query | string |  |
| `cursor` | query | string |  |

MCP tool: `list_scheduled_posts`

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/scheduled-posts" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listScheduledPosts', { params: { ws: 1 } });
```

## createScheduledPost

Schedule a thread, comment or message to be posted later

`POST /api/v1/workspaces/{ws}/scheduled-posts`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `kind` (required), `channelId`, `threadId`, `conversationId`, `title`, `content`, `attachments`, `recipients`, `groups`, `notifyAudience`, `parts`, `poll`, `sendAt` (required)

MCP tool: `schedule_post`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/scheduled-posts" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"kind":"thread","sendAt":1798794000,"channelId":1,"title":"Release plan","content":"Draft attached."}'
```

```ts
await hidoki.call('createScheduledPost', { params: { ws: 1 }, body: {"kind":"thread","sendAt":1798794000,"channelId":1,"title":"Release plan","content":"Draft attached."} });
```
