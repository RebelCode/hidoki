# Agents

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## getAgent

Read an agent

`GET /api/v1/agents/{id}` · scopes: `users:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/agents/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getAgent', { params: { id: 1 } });
```

## updateAgent

Change an agent's profile, mention policy, visibility or status

`PATCH /api/v1/agents/{id}` · scopes: `agents:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `name`, `shortName`, `description`, `modelLabel`, `homepageUrl`, `mentionPolicy`, `visibility`, `status`, `ownerId`, `avatarFileId`, `budget`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/agents/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateAgent', { params: { id: 1 }, body: {} });
```

## listAgentCredentials

List an agent's live keys

`GET /api/v1/agents/{id}/credentials` · session only · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/agents/1/credentials" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listAgentCredentials', { params: { id: 1 } });
```

## createAgentCredential

Create an agent key; the token is returned once

`POST /api/v1/agents/{id}/credentials` · session only · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `name` (required), `scopes` (required), `resources`, `channelIds`, `expiresInDays`

```sh
curl -X POST "$HIDOKI_URL/api/v1/agents/1/credentials" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"name":"Example","scopes":["workspace:read"]}'
```

```ts
await hidoki.call('createAgentCredential', { params: { id: 1 }, body: {"name":"Example","scopes":["workspace:read"]} });
```

## revokeAgentCredential

Revoke an agent key; anything using it gets 401 at once

`DELETE /api/v1/agents/{id}/credentials/{credentialId}` · session only · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `credentialId` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/agents/1/credentials/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('revokeAgentCredential', { params: { id: 1, credentialId: 1 } });
```

## rotateAgentCredential

Replace an agent key; the old one keeps working for 24 hours

`POST /api/v1/agents/{id}/credentials/{credentialId}/rotate` · session only · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `credentialId` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/agents/1/credentials/1/rotate" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('rotateAgentCredential', { params: { id: 1, credentialId: 1 } });
```

## getAgentUsage

What an agent has spent this day or month, against its budget and the workspace's

`GET /api/v1/agents/{id}/usage` · scopes: `users:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `period` | query | string |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/agents/1/usage" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getAgentUsage', { params: { id: 1 } });
```

## getAgentSettings

Read the workspace's agent settings

`GET /api/v1/workspaces/{ws}/agent-settings` · scopes: `workspace:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/agent-settings" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getAgentSettings', { params: { ws: 1 } });
```

## updateAgentSettings

Let members create agents of their own, or not

`PUT /api/v1/workspaces/{ws}/agent-settings` · scopes: `agents:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `membersCanCreateAgents` (required)

```sh
curl -X PUT "$HIDOKI_URL/api/v1/workspaces/1/agent-settings" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"membersCanCreateAgents":true}'
```

```ts
await hidoki.call('updateAgentSettings', { params: { ws: 1 }, body: {"membersCanCreateAgents":true} });
```

## listAgents

List the workspace's agents

`GET /api/v1/workspaces/{ws}/agents` · scopes: `users:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/agents" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listAgents', { params: { ws: 1 } });
```

## createAgent

Create an agent owned by the caller

`POST /api/v1/workspaces/{ws}/agents` · scopes: `agents:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `name` (required), `shortName`, `description`, `modelLabel`, `homepageUrl`, `mentionPolicy`, `visibility`, `channelIds`, `ownerId`, `avatarFileId`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/agents" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"name":"Example"}'
```

```ts
await hidoki.call('createAgent', { params: { ws: 1 }, body: {"name":"Example"} });
```

## getWorkspaceBudget

Read the workspace's budget for all its agents together, and what they've spent

`GET /api/v1/workspaces/{ws}/budget` · scopes: `workspace:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/budget" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getWorkspaceBudget', { params: { ws: 1 } });
```

## updateWorkspaceBudget

Set the workspace's daily and monthly budget for all its agents together

`PUT /api/v1/workspaces/{ws}/budget` · scopes: `agents:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X PUT "$HIDOKI_URL/api/v1/workspaces/1/budget" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateWorkspaceBudget', { params: { ws: 1 }, body: {} });
```
