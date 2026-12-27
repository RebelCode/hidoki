# Messages

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## listMessages

List the messages in a conversation, newest first unless reading forward

`GET /api/v1/conversations/{id}/messages` · scopes: `messages:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `afterObjIndex` | query | string |  |
| `beforeObjIndex` | query | string |  |
| `includeDeleted` | query | string |  |
| `order` | query | string |  |
| `limit` | query | string |  |
| `cursor` | query | string |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/conversations/1/messages" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listMessages', { params: { id: 1 } });
```

## createMessage

Post a message in a conversation

`POST /api/v1/conversations/{id}/messages` · scopes: `messages:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `content`, `attachments`, `parts`, `poll`

MCP tool: `send_message`

```sh
curl -X POST "$HIDOKI_URL/api/v1/conversations/1/messages" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('createMessage', { params: { id: 1 }, body: {} });
```

## deleteMessage

Delete a message

`DELETE /api/v1/messages/{id}` · scopes: `messages:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `delete_message`

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/messages/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteMessage', { params: { id: 1 } });
```

## updateMessage

Edit a message

`PATCH /api/v1/messages/{id}` · scopes: `messages:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `content`, `attachments`, `parts`

MCP tool: `edit_message`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/messages/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateMessage', { params: { id: 1 }, body: {} });
```

## removeMessageLinkPreview

Remove a message's link preview for everyone

`DELETE /api/v1/messages/{id}/link-preview` · scopes: `messages:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/messages/1/link-preview" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('removeMessageLinkPreview', { params: { id: 1 } });
```

## restoreMessageLinkPreview

Bring back a message's removed link preview

`POST /api/v1/messages/{id}/link-preview` · scopes: `messages:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/messages/1/link-preview" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('restoreMessageLinkPreview', { params: { id: 1 } });
```
