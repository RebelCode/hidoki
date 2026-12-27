# Approvals

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## deleteApprovalPolicy

Remove an approval policy; pending requests stay as they are

`DELETE /api/v1/approval-policies/{id}` · session only

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/approval-policies/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteApprovalPolicy', { params: { id: 1 } });
```

## getApproval

Read an approval: its status, the exact command and the result

`GET /api/v1/approvals/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `get_approval`

```sh
curl -X GET "$HIDOKI_URL/api/v1/approvals/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getApproval', { params: { id: 1 } });
```

## cancelApproval

Withdraw a pending request

`POST /api/v1/approvals/{id}/cancel` · scopes: `approvals:request`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/approvals/1/cancel" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('cancelApproval', { params: { id: 1 } });
```

## claimApproval

Claim an approved custom request once; returns the stored command and its execution key

`POST /api/v1/approvals/{id}/claim` · scopes: `approvals:request`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/approvals/1/claim" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('claimApproval', { params: { id: 1 } });
```

## decideApproval

Approve or deny, naming the command hash the card showed; a gated command runs at once

`POST /api/v1/approvals/{id}/decision` · session only

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `decision` (required), `commandHash` (required), `note`, `source`, `token`

```sh
curl -X POST "$HIDOKI_URL/api/v1/approvals/1/decision" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"decision":"approve","commandHash":"commandHash"}'
```

```ts
await hidoki.call('decideApproval', { params: { id: 1 }, body: {"decision":"approve","commandHash":"commandHash"} });
```

## reportApprovalResult

Report how a claimed custom request went

`POST /api/v1/approvals/{id}/result` · scopes: `approvals:request`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `status` (required), `result`

```sh
curl -X POST "$HIDOKI_URL/api/v1/approvals/1/result" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"status":"executed"}'
```

```ts
await hidoki.call('reportApprovalResult', { params: { id: 1 }, body: {"status":"executed"} });
```

## listApprovalPolicies

List the workspace's approval policies

`GET /api/v1/workspaces/{ws}/approval-policies` · session only

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/approval-policies" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listApprovalPolicies', { params: { ws: 1 } });
```

## createApprovalPolicy

Make agents ask before posting, deleting, moving threads, changing channels or adding people, in one place or the whole workspace

`POST /api/v1/workspaces/{ws}/approval-policies` · session only

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `kind`, `channelId`, `conversationId`, `approvers`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/approval-policies" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('createApprovalPolicy', { params: { ws: 1 }, body: {} });
```

## listApprovals

List the approvals the caller can see, newest first

`GET /api/v1/workspaces/{ws}/approvals` · scopes: `approvals:request`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/approvals" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listApprovals', { params: { ws: 1 } });
```

## createApproval

Ask people to approve something done outside Hidoki; the command is stored exactly as sent

`POST /api/v1/workspaces/{ws}/approvals` · scopes: `approvals:request`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `title` (required), `body`, `command` (required), `approvers`, `expiresIn`, `threadId`, `conversationId`

MCP tool: `request_approval`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/approvals" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"title":"Release plan","command":{}}'
```

```ts
await hidoki.call('createApproval', { params: { ws: 1 }, body: {"title":"Release plan","command":{}} });
```
