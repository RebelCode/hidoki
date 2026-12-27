# Channels

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## deleteChannel

Delete a channel and everything in it

`DELETE /api/v1/channels/{id}` · scopes: `channels:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/channels/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteChannel', { params: { id: 1 } });
```

## getChannel

Read a channel

`GET /api/v1/channels/{id}` · scopes: `channels:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/channels/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getChannel', { params: { id: 1 } });
```

## updateChannel

Change a channel's name, description, look, visibility or default recipients. Only admins may set alerts

`PATCH /api/v1/channels/{id}` · scopes: `channels:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `name`, `description`, `public`, `color`, `icon`, `symbol`, `defaultRecipients`, `defaultGroups`, `useDefaultRecipients`, `alerts`, `logoFileId`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/channels/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateChannel', { params: { id: 1 }, body: {} });
```

## archiveChannel

Archive a channel

`POST /api/v1/channels/{id}/archive` · scopes: `channels:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/archive" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('archiveChannel', { params: { id: 1 } });
```

## setChannelAutoRead

Turn on or off marking the channel read at the end of each day in your timezone

`POST /api/v1/channels/{id}/auto-read` · scopes: `inbox:write`, `channels:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `enabled` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/auto-read" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"enabled":true}'
```

```ts
await hidoki.call('setChannelAutoRead', { params: { id: 1 }, body: {"enabled":true} });
```

## getChannelEmailAddress

Get the private email address that posts into this channel, making one the first time

`POST /api/v1/channels/{id}/email-address` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/email-address" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getChannelEmailAddress', { params: { id: 1 } });
```

## resetChannelEmailAddress

Disable this channel's email address and get a new one

`POST /api/v1/channels/{id}/email-address/reset` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/email-address/reset" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('resetChannelEmailAddress', { params: { id: 1 } });
```

## favoriteChannel

Add a channel to your favorites

`POST /api/v1/channels/{id}/favorite` · scopes: `inbox:write`, `channels:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/favorite" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('favoriteChannel', { params: { id: 1 } });
```

## joinChannel

Join a channel

`POST /api/v1/channels/{id}/join` · scopes: `channels:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `join_channel`

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/join" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('joinChannel', { params: { id: 1 } });
```

## leaveChannel

Leave a channel

`POST /api/v1/channels/{id}/leave` · scopes: `channels:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `leave_channel`

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/leave" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('leaveChannel', { params: { id: 1 } });
```

## setChannelMembers

Replace a channel's member list

`PUT /api/v1/channels/{id}/members` · scopes: `channels:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `userIds` (required)

```sh
curl -X PUT "$HIDOKI_URL/api/v1/channels/1/members" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"userIds":[1]}'
```

```ts
await hidoki.call('setChannelMembers', { params: { id: 1 }, body: {"userIds":[1]} });
```

## muteChannel

Mute a channel until a time, or unmute it

`POST /api/v1/channels/{id}/mute` · scopes: `inbox:write`, `channels:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `until` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/mute" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"until":4102444800}'
```

```ts
await hidoki.call('muteChannel', { params: { id: 1 }, body: {"until":4102444800} });
```

## setChannelNotify

Choose which posts in an alerts channel notify you: all, mentions (the default, also null) or none. Ignored while the channel isn't an alerts channel

`POST /api/v1/channels/{id}/notify` · scopes: `inbox:write`, `channels:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `level` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/notify" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"level":"all"}'
```

```ts
await hidoki.call('setChannelNotify', { params: { id: 1 }, body: {"level":"all"} });
```

## unarchiveChannel

Unarchive a channel

`POST /api/v1/channels/{id}/unarchive` · scopes: `channels:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/unarchive" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('unarchiveChannel', { params: { id: 1 } });
```

## unfavoriteChannel

Remove a channel from your favorites

`POST /api/v1/channels/{id}/unfavorite` · scopes: `inbox:write`, `channels:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/channels/1/unfavorite" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('unfavoriteChannel', { params: { id: 1 } });
```

## listChannels

List the channels you can see in a workspace

`GET /api/v1/workspaces/{ws}/channels` · scopes: `channels:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `archived` | query | string |  |
| `limit` | query | string |  |
| `cursor` | query | string |  |

MCP tool: `list_channels`

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/channels" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listChannels', { params: { ws: 1 } });
```

## createChannel

Create a channel

`POST /api/v1/workspaces/{ws}/channels` · scopes: `channels:write`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `name` (required), `description`, `public`, `color`, `icon`, `symbol`, `defaultRecipients`, `defaultGroups`, `useDefaultRecipients`, `userIds`, `generalThread`, `alerts`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/channels" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"name":"Example"}'
```

```ts
await hidoki.call('createChannel', { params: { ws: 1 }, body: {"name":"Example"} });
```
