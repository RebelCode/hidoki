# Sync

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## completeTwistConnection

Where Twist sends you back after connecting

`GET /api/v1/sync/twist/oauth/callback` · no authentication

```sh
curl -X GET "$HIDOKI_URL/api/v1/sync/twist/oauth/callback" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('completeTwistConnection');
```

## getTwistSync

Read the Twist sync settings and status

`GET /api/v1/workspaces/{ws}/sync/twist` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/sync/twist" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getTwistSync', { params: { ws: 1 } });
```

## updateTwistSync

Change the Twist sync settings

`PUT /api/v1/workspaces/{ws}/sync/twist` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `twistWorkspaceId`, `clientId`, `clientSecret`, `syncToken`, `fallbackPrefix`

```sh
curl -X PUT "$HIDOKI_URL/api/v1/workspaces/1/sync/twist" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateTwistSync', { params: { ws: 1 }, body: {} });
```

## connectTwist

Start connecting your Twist account

`POST /api/v1/workspaces/{ws}/sync/twist/connect` · session only

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/connect" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('connectTwist', { params: { ws: 1 } });
```

## disableTwistSync

Turn Twist sync off; changes made meanwhile wait

`POST /api/v1/workspaces/{ws}/sync/twist/disable` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/disable" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('disableTwistSync', { params: { ws: 1 } });
```

## enableTwistSync

Turn Twist sync on

`POST /api/v1/workspaces/{ws}/sync/twist/enable` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/enable" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('enableTwistSync', { params: { ws: 1 } });
```

## resolveTwistHold

Keep a held conversation here only, or try it again

`POST /api/v1/workspaces/{ws}/sync/twist/holds/resolve` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `kind` (required), `localId` (required), `action` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/holds/resolve" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"kind":"conversation","localId":1,"action":"local_only"}'
```

```ts
await hidoki.call('resolveTwistHold', { params: { ws: 1 }, body: {"kind":"conversation","localId":1,"action":"local_only"} });
```

## listTwistSyncLog

Read the Twist sync log, newest first

`GET /api/v1/workspaces/{ws}/sync/twist/log` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/log" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listTwistSyncLog', { params: { ws: 1 } });
```

## removeMissingTwistThread

Remove a thread here that Twist no longer has

`POST /api/v1/workspaces/{ws}/sync/twist/mappings/remove-here` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `localId` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/mappings/remove-here" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"localId":1}'
```

```ts
await hidoki.call('removeMissingTwistThread', { params: { ws: 1 }, body: {"localId":1} });
```

## resumeTwistMapping

Resume syncing a paused channel, thread or post

`POST /api/v1/workspaces/{ws}/sync/twist/mappings/resume` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `kind` (required), `localId` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/mappings/resume" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"kind":"channel","localId":1}'
```

```ts
await hidoki.call('resumeTwistMapping', { params: { ws: 1 }, body: {"kind":"channel","localId":1} });
```

## disconnectTwist

Disconnect your Twist account

`DELETE /api/v1/workspaces/{ws}/sync/twist/me` · session only

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/me" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('disconnectTwist', { params: { ws: 1 } });
```

## getTwistConnection

Whether your Twist account is connected

`GET /api/v1/workspaces/{ws}/sync/twist/me` · scopes: `workspace:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/me" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getTwistConnection', { params: { ws: 1 } });
```

## listTwistQuarantine

List sends held for review

`GET /api/v1/workspaces/{ws}/sync/twist/quarantine` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/quarantine" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listTwistQuarantine', { params: { ws: 1 } });
```

## decideTwistQuarantine

Link, resend or drop a send held for review

`POST /api/v1/workspaces/{ws}/sync/twist/quarantine/{id}` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `id` | path | integer | required |

Body fields: `action` (required), `twistId`, `confirmNone`, `ruledOut`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/quarantine/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"action":"bind"}'
```

```ts
await hidoki.call('decideTwistQuarantine', { params: { ws: 1, id: 1 }, body: {"action":"bind"} });
```

## runTwistSync

Run a Twist sync cycle now

`POST /api/v1/workspaces/{ws}/sync/twist/run` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/run" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('runTwistSync', { params: { ws: 1 } });
```

## setTwistSyncScope

Choose the channels, and whether direct messages, sync with Twist

`PUT /api/v1/workspaces/{ws}/sync/twist/scope` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `channelIds` (required), `dms` (required)

```sh
curl -X PUT "$HIDOKI_URL/api/v1/workspaces/1/sync/twist/scope" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"channelIds":[1],"dms":true}'
```

```ts
await hidoki.call('setTwistSyncScope', { params: { ws: 1 }, body: {"channelIds":[1],"dms":true} });
```
