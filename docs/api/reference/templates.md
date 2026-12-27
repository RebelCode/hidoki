# Templates

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## listThreadTemplates

List a channel's thread templates, by name

`GET /api/v1/channels/{id}/templates` · scopes: `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `list_thread_templates`

```sh
curl -X GET "$HIDOKI_URL/api/v1/channels/1/templates" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listThreadTemplates', { params: { id: 1 } });
```

## createThreadTemplate

Save a thread template in a channel

`POST /api/v1/channels/{id}/templates` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `name` (required), `title`, `content`, `recipients`, `groups`, `notifyAudience`

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/templates" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"name":"Example"}'
```

```ts
await hidoki.call('createThreadTemplate', { params: { id: 1 }, body: {"name":"Example"} });
```

## deleteThreadTemplate

Delete a thread template. Recurring threads made from it keep their own copy

`DELETE /api/v1/templates/{id}` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/templates/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteThreadTemplate', { params: { id: 1 } });
```

## updateThreadTemplate

Change a thread template's name, text or notify choice

`PATCH /api/v1/templates/{id}` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `name`, `title`, `content`, `recipients`, `groups`, `notifyAudience`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/templates/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateThreadTemplate', { params: { id: 1 }, body: {} });
```

## postThreadFromTemplate

Start a thread from a template now, with {date} as today

`POST /api/v1/templates/{id}/threads` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `post_from_template`

```sh
curl -X POST "$HIDOKI_URL/api/v1/templates/1/threads" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('postThreadFromTemplate', { params: { id: 1 } });
```
