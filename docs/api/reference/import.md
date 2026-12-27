# Import

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## getImportJob

Read an import job's progress (an alias of the job resource)

`GET /api/v1/import-jobs/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/import-jobs/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getImportJob', { params: { id: 1 } });
```

## startTwistConversationsImport

Import your own Twist DMs and private channels as a background job

`POST /api/v1/me/import/twist-conversations`

Body fields: `token` (required), `twistWorkspaceId`, `workspaceId`

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/import/twist-conversations" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"token":"token"}'
```

```ts
await hidoki.call('startTwistConversationsImport', { body: {"token":"token"} });
```

## startTwistImport

Import a Twist workspace as a background job

`POST /api/v1/workspaces/{ws}/import/twist`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `token` (required), `cookie`, `twistWorkspaceId`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/import/twist" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"token":"token"}'
```

```ts
await hidoki.call('startTwistImport', { params: { ws: 1 }, body: {"token":"token"} });
```
