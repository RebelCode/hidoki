# Conversations

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## getConversation

Get a conversation

`GET /api/v1/conversations/{id}` · scopes: `messages:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `get_conversation`

```sh
curl -X GET "$HIDOKI_URL/api/v1/conversations/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getConversation', { params: { id: 1 } });
```

## updateConversation

Set or clear a conversation's title

`PATCH /api/v1/conversations/{id}` · scopes: `messages:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `title` (required)

MCP tool: `rename_conversation`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/conversations/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"title":"Release plan"}'
```

```ts
await hidoki.call('updateConversation', { params: { id: 1 }, body: {"title":"Release plan"} });
```

## archiveConversation

Archive a conversation for the caller

`POST /api/v1/conversations/{id}/archive` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `archive_conversation`

```sh
curl -X POST "$HIDOKI_URL/api/v1/conversations/1/archive" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('archiveConversation', { params: { id: 1 } });
```

## getConversationEmailAddress

Get the private email address that posts into this conversation, making one the first time

`POST /api/v1/conversations/{id}/email-address` · scopes: `messages:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/conversations/1/email-address" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getConversationEmailAddress', { params: { id: 1 } });
```

## resetConversationEmailAddress

Disable this conversation's email address and get a new one

`POST /api/v1/conversations/{id}/email-address/reset` · scopes: `messages:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/conversations/1/email-address/reset" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('resetConversationEmailAddress', { params: { id: 1 } });
```

## muteConversation

Mute a conversation until a time, or unmute it with null

`POST /api/v1/conversations/{id}/mute` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `until` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/conversations/1/mute" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"until":4102444800}'
```

```ts
await hidoki.call('muteConversation', { params: { id: 1 }, body: {"until":4102444800} });
```

## markConversationRead

Mark a conversation read up to a message

`POST /api/v1/conversations/{id}/read` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `objIndex`

MCP tool: `mark_conversation_read`

```sh
curl -X POST "$HIDOKI_URL/api/v1/conversations/1/read" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('markConversationRead', { params: { id: 1 }, body: {} });
```

## getConversationTranscript

A compact rendering of a conversation for a model's context window

`GET /api/v1/conversations/{id}/transcript` · scopes: `messages:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `format` | query | string |  |
| `sinceObjIndex` | query | integer |  |
| `since` | query | any |  |
| `maxChars` | query | integer |  |

MCP tool: `read_conversation`

```sh
curl -X GET "$HIDOKI_URL/api/v1/conversations/1/transcript" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getConversationTranscript', { params: { id: 1 } });
```

## unarchiveConversation

Unarchive a conversation for the caller

`POST /api/v1/conversations/{id}/unarchive` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `unarchive_conversation`

```sh
curl -X POST "$HIDOKI_URL/api/v1/conversations/1/unarchive" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('unarchiveConversation', { params: { id: 1 } });
```

## markConversationUnread

Mark a conversation unread from a message

`POST /api/v1/conversations/{id}/unread` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `objIndex`

MCP tool: `mark_conversation_unread`

```sh
curl -X POST "$HIDOKI_URL/api/v1/conversations/1/unread" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('markConversationUnread', { params: { id: 1 }, body: {} });
```

## addConversationUsers

Add people to a conversation

`POST /api/v1/conversations/{id}/users` · scopes: `messages:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `userIds` (required)

MCP tool: `add_participants`

```sh
curl -X POST "$HIDOKI_URL/api/v1/conversations/1/users" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"userIds":[1]}'
```

```ts
await hidoki.call('addConversationUsers', { params: { id: 1 }, body: {"userIds":[1]} });
```

## removeConversationUser

Leave a conversation, or remove someone from it

`DELETE /api/v1/conversations/{id}/users/{uid}` · scopes: `messages:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `uid` | path | integer | required |

MCP tool: `remove_participant`

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/conversations/1/users/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('removeConversationUser', { params: { id: 1, uid: 1 } });
```

## listConversations

List the caller's conversations, read or unread, most recently active first. Filter by kind: direct (two people), group (three or more) or self (a note to yourself)

`GET /api/v1/workspaces/{ws}/conversations` · scopes: `messages:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `archived` | query | string |  |
| `unreadOnly` | query | string |  |
| `since` | query | string |  |
| `until` | query | string |  |
| `limit` | query | string |  |
| `cursor` | query | string |  |
| `kind` | query | string |  |

MCP tool: `list_conversations`

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/conversations" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listConversations', { params: { ws: 1 } });
```

## createConversation

Start a conversation, or reopen the untitled one with the same people

`POST /api/v1/workspaces/{ws}/conversations` · scopes: `messages:write`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `userIds` (required), `title`, `content`, `attachments`

MCP tool: `start_conversation`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/conversations" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"userIds":[1]}'
```

```ts
await hidoki.call('createConversation', { params: { ws: 1 }, body: {"userIds":[1]} });
```

## markAllConversationsRead

Mark every one of the caller's conversations read

`POST /api/v1/workspaces/{ws}/conversations/mark-all-read` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

MCP tool: `mark_all_conversations_read`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/conversations/mark-all-read" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('markAllConversationsRead', { params: { ws: 1 } });
```
