# Credentials

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## listCredentials

List the caller's personal access tokens, legacy ones included

`GET /api/v1/me/credentials` · session only · beta

```sh
curl -X GET "$HIDOKI_URL/api/v1/me/credentials" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listCredentials');
```

## createCredential

Create a personal access token; the token is returned once

`POST /api/v1/me/credentials` · session only · beta

Body fields: `name` (required), `scopes` (required), `resources`, `workspaceId`, `channelIds`, `expiresInDays`

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/credentials" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"name":"Example","scopes":["workspace:read"]}'
```

```ts
await hidoki.call('createCredential', { body: {"name":"Example","scopes":["workspace:read"]} });
```

## revokeCredential

Revoke a personal access token; anything using it gets 401 at once

`DELETE /api/v1/me/credentials/{id}` · session only · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/me/credentials/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('revokeCredential', { params: { id: 1 } });
```

## rotateCredential

Replace a personal access token with a new one carrying the same grant; the old one stops at once

`POST /api/v1/me/credentials/{id}/rotate` · session only · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/credentials/1/rotate" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('rotateCredential', { params: { id: 1 } });
```

## reauthenticate

Confirm the password to make this session fresh for 10 minutes

`POST /api/v1/me/reauth` · session only · beta

Body fields: `password` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/reauth" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"password":"your-password"}'
```

```ts
await hidoki.call('reauthenticate', { body: {"password":"your-password"} });
```
