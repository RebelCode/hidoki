# Files

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## uploadFile

Upload a file as multipart form data: workspaceId first, then file

`POST /api/v1/files` · scopes: `files:write`

```sh
curl -X POST "$HIDOKI_URL/api/v1/files" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('uploadFile');
```

## getFile

Get a file's name, type, size and download link

`GET /api/v1/files/{id}` · scopes: `files:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | string | required |

MCP tool: `get_file`

```sh
curl -X GET "$HIDOKI_URL/api/v1/files/id" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getFile', { params: { id: "id" } });
```

## downloadFile

Download a file's bytes

`GET /api/v1/files/{id}/{name}` · scopes: `files:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | string | required |
| `name` | path | string | required |
| `w` | query | string |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/files/id/Example" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('downloadFile', { params: { id: "id", name: "Example" } });
```

## proxyMedia

Fetch an external https image through the server, so the reader's address never reaches its host

`GET /api/v1/media/proxy` · scopes: `files:read`

| Parameter | In | Type | |
|---|---|---|---|
| `url` | query | string | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/media/proxy?url=https%3A%2F%2Fexample.com%2Fphoto.png" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('proxyMedia', { query: { url: "https://example.com/photo.png" } });
```
