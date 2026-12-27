# Webhooks

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## deleteWorkspaceWebhookEndpoint

Delete a webhook endpoint and its delivery log

`DELETE /api/v1/admin/webhook-endpoints/{id}` · scopes: `webhooks:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/admin/webhook-endpoints/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteWorkspaceWebhookEndpoint', { params: { id: 1 } });
```

## getWorkspaceWebhookEndpoint

Read a webhook endpoint

`GET /api/v1/admin/webhook-endpoints/{id}` · scopes: `webhooks:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/admin/webhook-endpoints/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getWorkspaceWebhookEndpoint', { params: { id: 1 } });
```

## listWorkspaceWebhookDeliveries

List an endpoint's deliveries, newest first

`GET /api/v1/admin/webhook-endpoints/{id}/deliveries` · scopes: `webhooks:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `limit` | query | integer |  |
| `cursor` | query | string |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/admin/webhook-endpoints/1/deliveries" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listWorkspaceWebhookDeliveries', { params: { id: 1 } });
```

## rotateWorkspaceWebhookSecret

Replace the signing secret; the old one also signs for 24 hours

`POST /api/v1/admin/webhook-endpoints/{id}/rotate-secret` · scopes: `webhooks:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/admin/webhook-endpoints/1/rotate-secret" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('rotateWorkspaceWebhookSecret', { params: { id: 1 } });
```

## testWorkspaceWebhookEndpoint

Queue a signed webhook.test delivery to the endpoint

`POST /api/v1/admin/webhook-endpoints/{id}/test` · scopes: `webhooks:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/admin/webhook-endpoints/1/test" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('testWorkspaceWebhookEndpoint', { params: { id: 1 } });
```

## redeliverWebhookDelivery

Send a finished delivery again, once, under the same webhook-id; a pending one is left as it is

`POST /api/v1/deliveries/{id}/redeliver` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/deliveries/1/redeliver" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('redeliverWebhookDelivery', { params: { id: 1 } });
```

## deleteWebhookEndpoint

Delete a webhook endpoint and its delivery log

`DELETE /api/v1/webhook-endpoints/{id}` · scopes: `agents:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/webhook-endpoints/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteWebhookEndpoint', { params: { id: 1 } });
```

## getWebhookEndpoint

Read a webhook endpoint

`GET /api/v1/webhook-endpoints/{id}` · scopes: `agents:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/webhook-endpoints/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getWebhookEndpoint', { params: { id: 1 } });
```

## listWebhookDeliveries

List an endpoint's deliveries, newest first

`GET /api/v1/webhook-endpoints/{id}/deliveries` · scopes: `agents:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |
| `limit` | query | integer |  |
| `cursor` | query | string |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/webhook-endpoints/1/deliveries" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listWebhookDeliveries', { params: { id: 1 } });
```

## rotateWebhookSecret

Replace the signing secret; the old one also signs for 24 hours

`POST /api/v1/webhook-endpoints/{id}/rotate-secret` · scopes: `agents:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/webhook-endpoints/1/rotate-secret" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('rotateWebhookSecret', { params: { id: 1 } });
```

## testWebhookEndpoint

Queue a signed webhook.test delivery to the endpoint

`POST /api/v1/webhook-endpoints/{id}/test` · scopes: `agents:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/webhook-endpoints/1/test" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('testWebhookEndpoint', { params: { id: 1 } });
```

## listWorkspaceWebhookEndpoints

List the workspace's webhook endpoints, legacy outgoing webhooks included

`GET /api/v1/workspaces/{ws}/admin/webhook-endpoints` · scopes: `webhooks:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/admin/webhook-endpoints" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listWorkspaceWebhookEndpoints', { params: { ws: 1 } });
```

## createWorkspaceWebhookEndpoint

Create a workspace webhook endpoint for the channels and conversations granted it; the secret is shown once

`POST /api/v1/workspaces/{ws}/admin/webhook-endpoints` · scopes: `webhooks:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `url` (required), `types` (required), `description`, `channelIds`, `conversationIds`, `payload`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/admin/webhook-endpoints" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/hook","types":["thread.created"]}'
```

```ts
await hidoki.call('createWorkspaceWebhookEndpoint', { params: { ws: 1 }, body: {"url":"https://example.com/hook","types":["thread.created"]} });
```

## listWebhookEndpoints

List the webhook endpoints you manage

`GET /api/v1/workspaces/{ws}/webhook-endpoints` · scopes: `agents:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/webhook-endpoints" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listWebhookEndpoints', { params: { ws: 1 } });
```

## createWebhookEndpoint

Create a thin, signed webhook endpoint; the secret is shown once

`POST /api/v1/workspaces/{ws}/webhook-endpoints` · scopes: `agents:admin` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `url` (required), `types` (required), `description`, `ownerId`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/webhook-endpoints" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/hook","types":["thread.created"]}'
```

```ts
await hidoki.call('createWebhookEndpoint', { params: { ws: 1 }, body: {"url":"https://example.com/hook","types":["thread.created"]} });
```
