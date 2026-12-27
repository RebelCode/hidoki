# Reactions

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## removeReaction

Remove your reaction

`DELETE /api/v1/reactions` · scopes: `reactions:write`

Body fields: `targetType` (required), `targetId` (required), `emoji` (required)

MCP tool: `remove_reaction`

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/reactions" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"targetType":"thread","targetId":1,"emoji":"👍"}'
```

```ts
await hidoki.call('removeReaction', { body: {"targetType":"thread","targetId":1,"emoji":"👍"} });
```

## addReaction

React to a thread, comment or message

`POST /api/v1/reactions` · scopes: `reactions:write`

Body fields: `targetType` (required), `targetId` (required), `emoji` (required)

MCP tool: `react`

```sh
curl -X POST "$HIDOKI_URL/api/v1/reactions" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"targetType":"thread","targetId":1,"emoji":"👍"}'
```

```ts
await hidoki.call('addReaction', { body: {"targetType":"thread","targetId":1,"emoji":"👍"} });
```
