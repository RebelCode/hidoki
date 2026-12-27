# Butler

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## suggestFollowUps

Have the model suggest follow-ups from a thread or a conversation, for you to review. Nothing is created

`POST /api/v1/follow-up-suggestions` · scopes: `threads:write` · beta

Body fields: `threadId`, `conversationId`, `fromCommentId`, `fromMessageId`

```sh
curl -X POST "$HIDOKI_URL/api/v1/follow-up-suggestions" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"threadId":1}'
```

```ts
await hidoki.call('suggestFollowUps', { body: {"threadId":1} });
```

## askButler

Ask the butler to change your own experience in plain language

`POST /api/v1/workspaces/{ws}/butler` · scopes: `inbox:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `messages` (required), `threadId`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/butler" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"Draft attached."}]}'
```

```ts
await hidoki.call('askButler', { params: { ws: 1 }, body: {"messages":[{"role":"user","content":"Draft attached."}]} });
```

## executeButlerPlan

Run a plan or an undo the butler signed, step by step

`POST /api/v1/workspaces/{ws}/butler/plans/execute` · scopes: `inbox:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `plan` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/butler/plans/execute" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"plan":"plan"}'
```

```ts
await hidoki.call('executeButlerPlan', { params: { ws: 1 }, body: {"plan":"plan"} });
```

## polishDraft

Have the model rewrite your draft concisely, keeping its meaning, language, links and mentions

`POST /api/v1/workspaces/{ws}/polish` · scopes: `inbox:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `text` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/polish" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"text":"text"}'
```

```ts
await hidoki.call('polishDraft', { params: { ws: 1 }, body: {"text":"text"} });
```
