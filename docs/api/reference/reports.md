# Reports

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## createReport

Report a thread, comment, message or person to the workspace admins

`POST /api/v1/reports` · scopes: `inbox:write`

Body fields: `targetType` (required), `targetId` (required), `reason` (required), `note`, `workspaceId`

```sh
curl -X POST "$HIDOKI_URL/api/v1/reports" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"targetType":"thread","targetId":1,"reason":"spam"}'
```

```ts
await hidoki.call('createReport', { body: {"targetType":"thread","targetId":1,"reason":"spam"} });
```

## listReports

List the reports made in a workspace (admins only), open ones by default

`GET /api/v1/workspaces/{ws}/reports` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `status` | query | string |  |
| `limit` | query | integer |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/reports" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listReports', { params: { ws: 1 } });
```

## resolveReport

Mark a report as dealt with (admins only)

`POST /api/v1/workspaces/{ws}/reports/{reportId}/resolve` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `reportId` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/reports/1/resolve" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('resolveReport', { params: { ws: 1, reportId: 1 } });
```
