# Jobs

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## getJob

Read a job's status and progress

`GET /api/v1/jobs/{id}` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/jobs/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getJob', { params: { id: 1 } });
```

## cancelJob

Ask a job to stop

`POST /api/v1/jobs/{id}/cancel` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/jobs/1/cancel" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('cancelJob', { params: { id: 1 } });
```

## getJobResult

Download a finished job's result

`GET /api/v1/jobs/{id}/result` · scopes: `export:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/jobs/1/result" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getJobResult', { params: { id: 1 } });
```

## createExportJob

Export the workspace as a zip, as a background job

`POST /api/v1/workspaces/{ws}/exports` · scopes: `export:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/exports" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('createExportJob', { params: { ws: 1 } });
```
