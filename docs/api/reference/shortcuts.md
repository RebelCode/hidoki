# Shortcuts

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## deleteShortcut

Delete a shortcut

`DELETE /api/v1/shortcuts/{id}` · scopes: `inbox:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/shortcuts/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteShortcut', { params: { id: 1 } });
```

## updateShortcut

Change a shortcut: its keys, its label, or what it does

`PATCH /api/v1/shortcuts/{id}` · scopes: `inbox:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `keys`, `label`, `kind`, `target`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/shortcuts/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateShortcut', { params: { id: 1 }, body: {} });
```

## runShortcut

Replay a routine step by step, without the model

`POST /api/v1/shortcuts/{id}/run` · scopes: `inbox:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/shortcuts/1/run" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('runShortcut', { params: { id: 1 } });
```

## listShortcuts

List your own custom shortcuts in a workspace

`GET /api/v1/workspaces/{ws}/shortcuts` · scopes: `inbox:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/shortcuts" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listShortcuts', { params: { ws: 1 } });
```

## createShortcut

Bind keys to a built-in action, a place or a routine

`POST /api/v1/workspaces/{ws}/shortcuts` · scopes: `inbox:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/shortcuts" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"keys":"g i","kind":"action","target":{"action":"action"}}'
```

```ts
await hidoki.call('createShortcut', { params: { ws: 1 }, body: {"keys":"g i","kind":"action","target":{"action":"action"}} });
```
