# Users

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## listGroups

List a workspace's groups, by name

`GET /api/v1/workspaces/{ws}/groups` · scopes: `users:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `limit` | query | string |  |
| `cursor` | query | string |  |

MCP tool: `list_groups`

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/groups" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listGroups', { params: { ws: 1 } });
```

## listUsers

List the people in a workspace, by name

`GET /api/v1/workspaces/{ws}/users` · scopes: `users:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `limit` | query | string |  |
| `cursor` | query | string |  |

MCP tool: `list_users`

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/users" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listUsers', { params: { ws: 1 } });
```
