# Push

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## registerPushDevice

Register a phone or desktop app for push through the relay

`POST /api/v1/push/devices`

Body fields: `platform` (required), `token` (required), `environment`

```sh
curl -X POST "$HIDOKI_URL/api/v1/push/devices" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"platform":"ios","token":"tokenxxx"}'
```

```ts
await hidoki.call('registerPushDevice', { body: {"platform":"ios","token":"tokenxxx"} });
```

## createPushSubscription

Register a browser for Web Push

`POST /api/v1/push/subscriptions`

Body fields: `endpoint` (required), `keys` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/push/subscriptions" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"endpoint":"endpoint","keys":{"p256dh":"p256dhxx","auth":"authxxxx"}}'
```

```ts
await hidoki.call('createPushSubscription', { body: {"endpoint":"endpoint","keys":{"p256dh":"p256dhxx","auth":"authxxxx"}} });
```

## deletePushSubscription

Stop push to a device

`DELETE /api/v1/push/subscriptions/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/push/subscriptions/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deletePushSubscription', { params: { id: 1 } });
```

## getVapidPublicKey

The server's public key for Web Push subscriptions

`GET /api/v1/push/vapid-public-key`

```sh
curl -X GET "$HIDOKI_URL/api/v1/push/vapid-public-key" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getVapidPublicKey');
```
