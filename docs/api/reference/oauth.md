# Oauth

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## listConnectedApps

List the apps the signed-in person has allowed to act as them

`GET /api/v1/me/apps` · session only · beta

```sh
curl -X GET "$HIDOKI_URL/api/v1/me/apps" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listConnectedApps');
```

## revokeConnectedApp

Disconnect an app: its grant and every token from it stop working at once

`DELETE /api/v1/me/apps/{id}` · session only · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/me/apps/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('revokeConnectedApp', { params: { id: 1 } });
```

## getOAuthAuthorization

Describe a pending OAuth authorization request for the consent screen

`GET /api/v1/oauth/authorization` · session only · beta

```sh
curl -X GET "$HIDOKI_URL/api/v1/oauth/authorization" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getOAuthAuthorization');
```

## decideOAuthAuthorization

Approve or deny an app's request to act as the signed-in person or to be installed as an agent; returns where to send the browser

`POST /api/v1/oauth/authorization` · session only · beta

Body fields: `request` (required), `approve` (required), `workspaceId`, `channelIds`, `scopes`

```sh
curl -X POST "$HIDOKI_URL/api/v1/oauth/authorization" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"request":"request","approve":true}'
```

```ts
await hidoki.call('decideOAuthAuthorization', { body: {"request":"request","approve":true} });
```

## listOAuthApps

List the OAuth apps registered in a workspace

`GET /api/v1/workspaces/{ws}/apps` · scopes: `apps:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/apps" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listOAuthApps', { params: { ws: 1 } });
```

## createOAuthApp

Register an OAuth app (a public client using PKCE) for a workspace

`POST /api/v1/workspaces/{ws}/apps` · scopes: `apps:admin` · session only · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `name` (required), `redirectUris` (required), `uri`, `logoUri`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/apps" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"name":"Example","redirectUris":["text"]}'
```

```ts
await hidoki.call('createOAuthApp', { params: { ws: 1 }, body: {"name":"Example","redirectUris":["text"]} });
```

## createOAuthAppSecret

Issue a client secret for an app, replacing any earlier one; the app can then use the client credentials grant as the agent it was installed as

`POST /api/v1/workspaces/{ws}/apps/{id}/secret` · scopes: `apps:admin` · session only · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/apps/1/secret" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('createOAuthAppSecret', { params: { ws: 1, id: 1 } });
```
