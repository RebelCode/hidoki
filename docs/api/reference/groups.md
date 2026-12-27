# Groups

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## deleteGroup

Delete a group

`DELETE /api/v1/groups/{id}` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/groups/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteGroup', { params: { id: 1 } });
```

## updateGroup

Change a group's name or description

`PATCH /api/v1/groups/{id}` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `name`, `description`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/groups/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateGroup', { params: { id: 1 }, body: {} });
```

## setGroupMembers

Replace a group's member list

`PUT /api/v1/groups/{id}/members` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `userIds` (required)

```sh
curl -X PUT "$HIDOKI_URL/api/v1/groups/1/members" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"userIds":[1]}'
```

```ts
await hidoki.call('setGroupMembers', { params: { id: 1 }, body: {"userIds":[1]} });
```

## createGroup

Create a group of people

`POST /api/v1/workspaces/{ws}/groups` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `name` (required), `description`, `userIds`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/groups" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"name":"Example"}'
```

```ts
await hidoki.call('createGroup', { params: { ws: 1 }, body: {"name":"Example"} });
```
