# Meta

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## getHealth

Report whether the server is up and its schema is current

`GET /api/v1/health` · no authentication

```sh
curl -X GET "$HIDOKI_URL/api/v1/health" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getHealth');
```
