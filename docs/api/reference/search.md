# Search

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## search

Search threads, comments and messages the caller can read, best match first (sort=newest for newest first)

`GET /api/v1/workspaces/{ws}/search` · scopes: `search:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `q` | query | string |  |
| `mode` | query | string |  |
| `kinds` | query | string |  |
| `channelId` | query | string |  |
| `conversationId` | query | string |  |
| `authorId` | query | string |  |
| `channelIds` | query | string |  |
| `authorIds` | query | string |  |
| `title` | query | string |  |
| `toId` | query | string |  |
| `before` | query | string |  |
| `after` | query | string |  |
| `highlight` | query | string |  |
| `sort` | query | string |  |
| `limit` | query | string |  |
| `cursor` | query | string |  |

MCP tool: `search`

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/search" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('search', { params: { ws: 1 } });
```
