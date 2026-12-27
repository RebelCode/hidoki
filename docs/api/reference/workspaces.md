# Workspaces

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## listWorkspaces

List the workspaces you're in

`GET /api/v1/workspaces` · scopes: `workspace:read`

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listWorkspaces');
```

## createWorkspace

Create a workspace with you as its admin

`POST /api/v1/workspaces` · session only

Body fields: `name` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"name":"Example"}'
```

```ts
await hidoki.call('createWorkspace', { body: {"name":"Example"} });
```

## getWorkspace

Read a workspace

`GET /api/v1/workspaces/{ws}` · scopes: `workspace:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getWorkspace', { params: { ws: 1 } });
```

## updateWorkspace

Change a workspace's name, default channel, avatar, accent colour, link previews, AI or security settings

`PATCH /api/v1/workspaces/{ws}` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `name`, `defaultChannelId`, `avatarFileId`, `preventInviting`, `preventGuests`, `preventIntegrations`, `accent`, `linkPreviews`, `aiEnabled`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/workspaces/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateWorkspace', { params: { ws: 1 }, body: {} });
```

## getWorkspaceAi

Read whether AI is on for a workspace, and which provider and model it uses

`GET /api/v1/workspaces/{ws}/ai` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/ai" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getWorkspaceAi', { params: { ws: 1 } });
```

## deleteWorkspace

Delete a team and everything in it

`POST /api/v1/workspaces/{ws}/delete` · session only

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `password`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/delete" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"password":"your-password"}'
```

```ts
await hidoki.call('deleteWorkspace', { params: { ws: 1 }, body: {"password":"your-password"} });
```

## exportWorkspace

Download the whole workspace as a zip

`GET /api/v1/workspaces/{ws}/export` · scopes: `export:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/export" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('exportWorkspace', { params: { ws: 1 } });
```

## removeWorkspaceUser

Remove someone from a workspace, or leave it yourself when signed in

`DELETE /api/v1/workspaces/{ws}/users/{uid}` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `uid` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/workspaces/1/users/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('removeWorkspaceUser', { params: { ws: 1, uid: 1 } });
```

## updateWorkspaceUserRole

Change a member's role

`PATCH /api/v1/workspaces/{ws}/users/{uid}` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `uid` | path | integer | required |

Body fields: `role` (required)

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/workspaces/1/users/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"role":"ADMIN"}'
```

```ts
await hidoki.call('updateWorkspaceUserRole', { params: { ws: 1, uid: 1 }, body: {"role":"ADMIN"} });
```

## removeGuestFromChannels

Remove a guest from every channel they are in

`DELETE /api/v1/workspaces/{ws}/users/{uid}/channels` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `uid` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/workspaces/1/users/1/channels" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('removeGuestFromChannels', { params: { ws: 1, uid: 1 } });
```

## listWorkspaceUserChannels

List the channels a workspace member is in

`GET /api/v1/workspaces/{ws}/users/{uid}/channels` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `uid` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/users/1/channels" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listWorkspaceUserChannels', { params: { ws: 1, uid: 1 } });
```
