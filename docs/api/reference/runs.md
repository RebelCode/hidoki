# Runs

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## listAgentRuns

List an agent's runs, newest first

`GET /api/v1/agents/{id}/runs` · scopes: `runs:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `status` | query | string |  |
| `limit` | query | integer |  |
| `cursor` | query | string |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/agents/1/runs" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listAgentRuns', { params: { id: 1 } });
```

## getAgentInbox

The calling agent's open runs, unread mentions and unread DMs

`GET /api/v1/agents/me/inbox` · scopes: `inbox:read` · beta

```sh
curl -X GET "$HIDOKI_URL/api/v1/agents/me/inbox" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getAgentInbox');
```

## listConversationRuns

List the agent runs open in a conversation

`GET /api/v1/conversations/{id}/runs` · scopes: `messages:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/conversations/1/runs" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listConversationRuns', { params: { id: 1 } });
```

## getRun

Get a run

`GET /api/v1/runs/{id}` · scopes: `runs:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/runs/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getRun', { params: { id: 1 } });
```

## stopRun

Stop a run: its writes are refused at once, and it ends when the agent acknowledges or its lease lapses

`POST /api/v1/runs/{id}/cancel` · scopes: `runs:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: 

```sh
curl -X POST "$HIDOKI_URL/api/v1/runs/1/cancel" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('stopRun', { params: { id: 1 }, body: {} });
```

## acknowledgeRunCancel

Acknowledge a stop: the run ends cancelled

`POST /api/v1/runs/{id}/cancelled` · scopes: `runs:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `generation`

```sh
curl -X POST "$HIDOKI_URL/api/v1/runs/1/cancelled" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('acknowledgeRunCancel', { params: { id: 1 }, body: {} });
```

## claimRun

Claim a pending run and take a 60-second lease on it

`POST /api/v1/runs/{id}/claim` · scopes: `runs:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: 

```sh
curl -X POST "$HIDOKI_URL/api/v1/runs/1/claim" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('claimRun', { params: { id: 1 }, body: {} });
```

## finishRun

Finish a run as completed or failed

`POST /api/v1/runs/{id}/finish` · scopes: `runs:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `generation` (required), `status` (required), `statusText`

```sh
curl -X POST "$HIDOKI_URL/api/v1/runs/1/finish" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"generation":1,"status":"completed"}'
```

```ts
await hidoki.call('finishRun', { params: { id: 1 }, body: {"generation":1,"status":"completed"} });
```

## reportRunProgress

Report status and plan, renewing the lease; or say the run waits for input

`POST /api/v1/runs/{id}/progress` · scopes: `runs:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `generation` (required), `statusText`, `plan`, `awaitingInput`

MCP tool: `update_run`

```sh
curl -X POST "$HIDOKI_URL/api/v1/runs/1/progress" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"generation":1}'
```

```ts
await hidoki.call('reportRunProgress', { params: { id: 1 }, body: {"generation":1} });
```

## listThreadRuns

List the agent runs open in a thread, for the run chips under its posts

`GET /api/v1/threads/{id}/runs` · scopes: `threads:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/threads/1/runs" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listThreadRuns', { params: { id: 1 } });
```
