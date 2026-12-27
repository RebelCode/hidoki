# Follow-ups

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## createFollowUp

Ask someone to follow up on a thread's first post, a comment or a message, with an optional due day

`POST /api/v1/follow-ups`

Body fields: `targetType` (required), `targetId` (required), `assigneeId` (required), `dueOn`, `note`, `source`

MCP tool: `create_follow_up`

```sh
curl -X POST "$HIDOKI_URL/api/v1/follow-ups" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"targetType":"thread","targetId":1,"assigneeId":1}'
```

```ts
await hidoki.call('createFollowUp', { body: {"targetType":"thread","targetId":1,"assigneeId":1} });
```

## deleteFollowUp

Remove a follow-up

`DELETE /api/v1/follow-ups/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/follow-ups/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteFollowUp', { params: { id: 1 } });
```

## getFollowUp

Read a follow-up

`GET /api/v1/follow-ups/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/follow-ups/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getFollowUp', { params: { id: 1 } });
```

## updateFollowUp

Complete or reopen a follow-up, or change its due day, note or assignee

`PATCH /api/v1/follow-ups/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `state`, `dueOn`, `assigneeId`, `note`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/follow-ups/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateFollowUp', { params: { id: 1 }, body: {} });
```

## listFollowUps

List follow-ups assigned to you (role=assignee) or asked by you (role=creator); with threadId or conversationId, role=all lists every one there

`GET /api/v1/workspaces/{ws}/follow-ups`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `role` | query | string |  |
| `state` | query | string |  |
| `threadId` | query | string |  |
| `conversationId` | query | string |  |
| `limit` | query | string |  |
| `cursor` | query | string |  |

MCP tool: `list_follow_ups`

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/follow-ups" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listFollowUps', { params: { ws: 1 } });
```
