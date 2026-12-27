# Audit

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## listAuditEntries

List the workspace's audit log, newest first

`GET /api/v1/workspaces/{ws}/audit` · scopes: `audit:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `limit` | query | integer |  |
| `cursor` | query | string |  |
| `actorId` | query | integer |  |
| `actorKind` | query | string |  |
| `operationId` | query | string |  |
| `targetType` | query | string |  |
| `targetId` | query | integer |  |
| `createdAfter` | query | integer |  |
| `createdBefore` | query | integer |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/audit" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listAuditEntries', { params: { ws: 1 } });
```

## exportAuditEntries

Export the audit log as JSON Lines, newest first

`GET /api/v1/workspaces/{ws}/audit/export` · scopes: `audit:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `limit` | query | integer |  |
| `cursor` | query | string |  |
| `actorId` | query | integer |  |
| `actorKind` | query | string |  |
| `operationId` | query | string |  |
| `targetType` | query | string |  |
| `targetId` | query | integer |  |
| `createdAfter` | query | integer |  |
| `createdBefore` | query | integer |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/audit/export" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('exportAuditEntries', { params: { ws: 1 } });
```
