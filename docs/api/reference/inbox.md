# Inbox

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## markChannelRead

Mark every thread in a channel read

`POST /api/v1/channels/{id}/mark-all-read` · scopes: `inbox:write`, `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `mark_channel_read`

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/mark-all-read" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('markChannelRead', { params: { id: 1 } });
```

## unsaveItem

Remove a thread, comment or message from Saved

`DELETE /api/v1/saved-items/{targetType}/{targetId}` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `targetType` | path | string | required |
| `targetId` | path | integer | required |

MCP tool: `unsave_item`

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/saved-items/thread/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('unsaveItem', { params: { targetType: "thread", targetId: 1 } });
```

## saveItem

Save a thread, comment or message, or change its state, due date or reminder

`PUT /api/v1/saved-items/{targetType}/{targetId}` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `targetType` | path | string | required |
| `targetId` | path | integer | required |

Body fields: `state`, `dueAt`, `remindAt`

MCP tool: `save_item`

```sh
curl -X PUT "$HIDOKI_URL/api/v1/saved-items/thread/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('saveItem', { params: { targetType: "thread", targetId: 1 }, body: {} });
```

## markThreadDone

Mark a thread done

`POST /api/v1/threads/{id}/done` · scopes: `inbox:write`, `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `mark_done`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/done" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('markThreadDone', { params: { id: 1 } });
```

## muteThread

Mute a thread until a time, or unmute it

`POST /api/v1/threads/{id}/mute` · scopes: `inbox:write`, `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `until` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/mute" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"until":4102444800}'
```

```ts
await hidoki.call('muteThread', { params: { id: 1 }, body: {"until":4102444800} });
```

## markThreadRead

Mark a thread read up to a post

`POST /api/v1/threads/{id}/read` · scopes: `inbox:write`, `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `objIndex`

MCP tool: `mark_thread_read`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/read" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('markThreadRead', { params: { id: 1 }, body: {} });
```

## starThread

Star a thread

`POST /api/v1/threads/{id}/star` · scopes: `inbox:write`, `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `save_thread`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/star" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('starThread', { params: { id: 1 } });
```

## markThreadUndone

Move a thread back to the inbox

`POST /api/v1/threads/{id}/undone` · scopes: `inbox:write`, `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `reminderAt`

MCP tool: `mark_not_done`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/undone" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('markThreadUndone', { params: { id: 1 }, body: {} });
```

## markThreadUnread

Mark a thread unread from a post

`POST /api/v1/threads/{id}/unread` · scopes: `inbox:write`, `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `objIndex`

MCP tool: `mark_thread_unread`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/unread" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('markThreadUnread', { params: { id: 1 }, body: {} });
```

## unstarThread

Unstar a thread

`POST /api/v1/threads/{id}/unstar` · scopes: `inbox:write`, `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `unsave_thread`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/unstar" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('unstarThread', { params: { id: 1 } });
```

## listInbox

The caller's inbox threads, read or unread, most recently updated first; scope=channels widens it to every thread in the caller's channels; scope=alerts lists every thread in the alerts channels the caller has joined. Each thread carries triage: why it is in the inbox (reason), its priority bucket and why, and whether it has gone quiet. Filter with unreadOnly, mentionsOnly, quiet (exclude or only) and priority; groupBy adds sections for the page

`GET /api/v1/workspaces/{ws}/inbox` · scopes: `inbox:read`, `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `filter` | query | string |  |
| `scope` | query | string |  |
| `unreadOnly` | query | string |  |
| `favorites` | query | string |  |
| `mentionsOnly` | query | string |  |
| `quiet` | query | string |  |
| `priority` | query | string |  |
| `groupBy` | query | string |  |
| `since` | query | string |  |
| `until` | query | string |  |
| `limit` | query | string |  |
| `cursor` | query | string |  |
| `before` | query | string |  |
| `beforeId` | query | string |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/inbox" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listInbox', { params: { ws: 1 } });
```

## getInboxSettings

Read how you group your inbox and after how many days read threads go quiet

`GET /api/v1/workspaces/{ws}/inbox-settings` · scopes: `inbox:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/inbox-settings" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getInboxSettings', { params: { ws: 1 } });
```

## updateInboxSettings

Group your inbox by date, channel, reason, priority, and choose after how many days (0, 1, 2, 3, 7, 14; 0 is never) read threads with nothing new step aside into Quiet

`PATCH /api/v1/workspaces/{ws}/inbox-settings` · scopes: `inbox:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `groupBy`, `quietDays`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/workspaces/1/inbox-settings" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateInboxSettings', { params: { ws: 1 }, body: {} });
```

## bulkUpdateInbox

Mark several threads done, undone, read, unread, starred or unstarred, all or none

`POST /api/v1/workspaces/{ws}/inbox/bulk` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `threadIds` (required), `action` (required), `reminders`

MCP tool: `bulk_update_inbox`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/inbox/bulk" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"threadIds":[1],"action":"done"}'
```

```ts
await hidoki.call('bulkUpdateInbox', { params: { ws: 1 }, body: {"threadIds":[1],"action":"done"} });
```

## markAllInboxDone

Mark every inbox thread done

`POST /api/v1/workspaces/{ws}/inbox/mark-all-done` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

MCP tool: `mark_all_done`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/inbox/mark-all-done" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('markAllInboxDone', { params: { ws: 1 } });
```

## markAllInboxRead

Mark every inbox thread read

`POST /api/v1/workspaces/{ws}/inbox/mark-all-read` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

MCP tool: `mark_all_read`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/inbox/mark-all-read" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('markAllInboxRead', { params: { ws: 1 } });
```

## listMentions

Posts that mention the caller, newest first, read or not

`GET /api/v1/workspaces/{ws}/mentions` · scopes: `inbox:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `since` | query | string |  |
| `until` | query | string |  |
| `limit` | query | string |  |
| `cursor` | query | string |  |
| `before` | query | string |  |
| `offset` | query | string |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/mentions" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listMentions', { params: { ws: 1 } });
```

## listSavedItems

List your saved threads, comments and messages, in progress or completed

`GET /api/v1/workspaces/{ws}/saved` · scopes: `inbox:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `state` | query | string |  |
| `limit` | query | string |  |
| `cursor` | query | string |  |

MCP tool: `list_saved_items`

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/saved" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listSavedItems', { params: { ws: 1 } });
```

## listStarred

The caller's starred threads, most recently starred first

`GET /api/v1/workspaces/{ws}/starred` · scopes: `inbox:read`, `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `limit` | query | string |  |
| `cursor` | query | string |  |

MCP tool: `list_saved`

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/starred" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listStarred', { params: { ws: 1 } });
```

## getUnreadCounts

Unread counts for the inbox, messages and each channel

`GET /api/v1/workspaces/{ws}/unread` · scopes: `inbox:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/unread" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getUnreadCounts', { params: { ws: 1 } });
```
