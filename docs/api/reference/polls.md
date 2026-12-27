# Polls

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## getPoll

Read a poll: its options, counts and your own votes

`GET /api/v1/polls/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `get_poll`

```sh
curl -X GET "$HIDOKI_URL/api/v1/polls/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getPoll', { params: { id: 1 } });
```

## closePoll

Close a poll now (its creator or an admin)

`POST /api/v1/polls/{id}/close`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/polls/1/close" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('closePoll', { params: { id: 1 } });
```

## votePoll

Set your votes in a poll; an empty list removes your vote

`PUT /api/v1/polls/{id}/votes`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `optionIds` (required)

MCP tool: `vote_poll`

```sh
curl -X PUT "$HIDOKI_URL/api/v1/polls/1/votes" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"optionIds":[1]}'
```

```ts
await hidoki.call('votePoll', { params: { id: 1 }, body: {"optionIds":[1]} });
```
