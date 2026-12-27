# Events

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## listEvents

Read the event log after a cursor

`GET /api/v1/workspaces/{ws}/events` · scopes: `events:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `after` | query | string |  |
| `types` | query | string |  |
| `channelIds` | query | string |  |
| `limit` | query | integer |  |
| `wait` | query | integer |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/events" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listEvents', { params: { ws: 1 } });
```

## streamEvents

Stream the event log over SSE, resuming from Last-Event-ID

`GET /api/v1/workspaces/{ws}/events/stream` · scopes: `events:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `after` | query | string |  |
| `types` | query | string |  |
| `channelIds` | query | string |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/events/stream" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('streamEvents', { params: { ws: 1 } });
```
