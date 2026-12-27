# Recurring-threads

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## listRecurringThreads

List a channel's recurring threads, next to run first, paused last

`GET /api/v1/channels/{id}/recurring-threads` · scopes: `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/channels/1/recurring-threads" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listRecurringThreads', { params: { id: 1 } });
```

## createRecurringThread

Set up a thread that posts on a schedule, as you

`POST /api/v1/channels/{id}/recurring-threads` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `title` (required), `content`, `recipients`, `groups`, `notifyAudience`, `rule` (required), `startsAt` (required), `timezone`, `templateId`

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/recurring-threads" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"title":"Release plan","rule":{"freq":"weekly","interval":1,"weekdays":[1],"time":"09:00"},"startsAt":1798794000}'
```

```ts
await hidoki.call('createRecurringThread', { params: { id: 1 }, body: {"title":"Release plan","rule":{"freq":"weekly","interval":1,"weekdays":[1],"time":"09:00"},"startsAt":1798794000} });
```

## deleteRecurringThread

Stop a recurring thread. Threads it already posted stay

`DELETE /api/v1/recurring-threads/{id}` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/recurring-threads/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteRecurringThread', { params: { id: 1 } });
```

## updateRecurringThread

Change, pause or resume a recurring thread

`PATCH /api/v1/recurring-threads/{id}` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `title`, `content`, `recipients`, `groups`, `notifyAudience`, `rule`, `startsAt`, `timezone`, `paused`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/recurring-threads/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateRecurringThread', { params: { id: 1 }, body: {} });
```

## postRecurringThreadNow

Post one now, without moving the schedule

`POST /api/v1/recurring-threads/{id}/post` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/recurring-threads/1/post" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('postRecurringThreadNow', { params: { id: 1 } });
```
