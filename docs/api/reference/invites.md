# Invites

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## deleteInvite

Withdraw an invite

`DELETE /api/v1/invites/{id}` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/invites/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteInvite', { params: { id: 1 } });
```

## resendInvite

Send an invite again with a fresh link

`POST /api/v1/invites/{id}/resend` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/invites/1/resend" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('resendInvite', { params: { id: 1 } });
```

## getInviteByToken

Read what an invite link offers

`GET /api/v1/invites/{token}` · no authentication

| Parameter | In | Type | |
|---|---|---|---|
| `token` | path | string | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/invites/token" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getInviteByToken', { params: { token: "token" } });
```

## acceptInvite

Accept an invite, creating an account if you have none

`POST /api/v1/invites/{token}/accept` · no authentication

| Parameter | In | Type | |
|---|---|---|---|
| `token` | path | string | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/invites/token/accept" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('acceptInvite', { params: { token: "token" } });
```

## getJoinLink

Read which team a shareable invite link opens

`GET /api/v1/join/{token}` · no authentication

| Parameter | In | Type | |
|---|---|---|---|
| `token` | path | string | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/join/token" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getJoinLink', { params: { token: "token" } });
```

## joinByLink

Join a team from its shareable invite link

`POST /api/v1/join/{token}/accept` · session only

| Parameter | In | Type | |
|---|---|---|---|
| `token` | path | string | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/join/token/accept" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('joinByLink', { params: { token: "token" } });
```

## requestJoinByLink

Ask for an email invite from a shareable invite link

`POST /api/v1/join/{token}/request` · no authentication

| Parameter | In | Type | |
|---|---|---|---|
| `token` | path | string | required |

Body fields: `email` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/join/token/request" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com"}'
```

```ts
await hidoki.call('requestJoinByLink', { params: { token: "token" }, body: {"email":"ada@example.com"} });
```

## getInviteLink

Read the team's shareable invite link

`GET /api/v1/workspaces/{ws}/invite-link` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/invite-link" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getInviteLink', { params: { ws: 1 } });
```

## resetInviteLink

Replace the team's shareable invite link, so the old one stops working

`POST /api/v1/workspaces/{ws}/invite-link/reset` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/invite-link/reset" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('resetInviteLink', { params: { ws: 1 } });
```

## listInvites

List a workspace's open invites

`GET /api/v1/workspaces/{ws}/invites` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/invites" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listInvites', { params: { ws: 1 } });
```

## createInvite

Invite someone to a workspace by email

`POST /api/v1/workspaces/{ws}/invites` · scopes: `members:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `email` (required), `role`, `channelIds`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/invites" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com"}'
```

```ts
await hidoki.call('createInvite', { params: { ws: 1 }, body: {"email":"ada@example.com"} });
```
