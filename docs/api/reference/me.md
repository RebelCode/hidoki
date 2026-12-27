# Me

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## getMe

Get your profile and the workspaces you belong to

`GET /api/v1/auth/me` · scopes: `users:read`

MCP tool: `get_me`

```sh
curl -X GET "$HIDOKI_URL/api/v1/auth/me" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getMe');
```

## updateMe

Change your name, timezone and profile

`PATCH /api/v1/me`

Body fields: `name`, `shortName`, `email`, `timezone`, `profession`, `about`, `contact`, `displayEmail`, `lang`, `tourCompleted`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/me" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateMe', { body: {} });
```

## removeAvatar

Remove your avatar

`DELETE /api/v1/me/avatar`

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/me/avatar" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('removeAvatar');
```

## updateAvatar

Upload your avatar

`PUT /api/v1/me/avatar`

```sh
curl -X PUT "$HIDOKI_URL/api/v1/me/avatar" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('updateAvatar');
```

## clearAway

Clear your away status

`DELETE /api/v1/me/away` · scopes: `inbox:write`

MCP tool: `clear_away`

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/me/away" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('clearAway');
```

## setAway

Set an away status (vacation, parental leave, sick leave or other) for a span of time

`PUT /api/v1/me/away` · scopes: `inbox:write`

Body fields: `type` (required), `from`, `to`

MCP tool: `set_away`

```sh
curl -X PUT "$HIDOKI_URL/api/v1/me/away" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"type":"vacation"}'
```

```ts
await hidoki.call('setAway', { body: {"type":"vacation"} });
```

## listBlockedUsers

List the people you have blocked

`GET /api/v1/me/blocks` · scopes: `inbox:read`

```sh
curl -X GET "$HIDOKI_URL/api/v1/me/blocks" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listBlockedUsers');
```

## unblockUser

Unblock someone

`DELETE /api/v1/me/blocks/{userId}` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `userId` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/me/blocks/2" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('unblockUser', { params: { userId: 2 } });
```

## blockUser

Block someone: their posts are hidden from you, and they can't message you directly

`PUT /api/v1/me/blocks/{userId}` · scopes: `inbox:write`

| Parameter | In | Type | |
|---|---|---|---|
| `userId` | path | integer | required |

```sh
curl -X PUT "$HIDOKI_URL/api/v1/me/blocks/2" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('blockUser', { params: { userId: 2 } });
```

## deleteAccount

Delete your account

`POST /api/v1/me/delete` · session only

Body fields: `password`

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/delete" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"password":"your-password"}'
```

```ts
await hidoki.call('deleteAccount', { body: {"password":"your-password"} });
```

## previewAccountDeletion

See what deleting your account would do to your teams

`GET /api/v1/me/deletion` · session only

```sh
curl -X GET "$HIDOKI_URL/api/v1/me/deletion" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('previewAccountDeletion');
```

## clearDoNotDisturb

Clear your Do Not Disturb schedule

`DELETE /api/v1/me/dnd` · scopes: `inbox:write`

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/me/dnd" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('clearDoNotDisturb');
```

## setDoNotDisturb

Set your Do Not Disturb schedule

`PUT /api/v1/me/dnd` · scopes: `inbox:write`

Body fields: `daily` (required), `offDays` (required)

```sh
curl -X PUT "$HIDOKI_URL/api/v1/me/dnd" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"daily":{"start":"22:00","end":"07:00"},"offDays":[1]}'
```

```ts
await hidoki.call('setDoNotDisturb', { body: {"daily":{"start":"22:00","end":"07:00"},"offDays":[1]} });
```

## requestEmailChange

Ask to move your account to another email

`POST /api/v1/me/email` · session only

Body fields: `email` (required), `password` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/email" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","password":"your-password"}'
```

```ts
await hidoki.call('requestEmailChange', { body: {"email":"ada@example.com","password":"your-password"} });
```

## cancelEmailChange

Cancel an email change from its link

`POST /api/v1/me/email/cancel` · no authentication

Body fields: `token` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/email/cancel" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"token":"token"}'
```

```ts
await hidoki.call('cancelEmailChange', { body: {"token":"token"} });
```

## confirmEmailChange

Confirm a new email from its link

`POST /api/v1/me/email/confirm` · no authentication

Body fields: `token` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/email/confirm" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"token":"token"}'
```

```ts
await hidoki.call('confirmEmailChange', { body: {"token":"token"} });
```

## listEmails

List the extra email addresses on your account

`GET /api/v1/me/emails`

```sh
curl -X GET "$HIDOKI_URL/api/v1/me/emails" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listEmails');
```

## addEmail

Ask to add an extra email address to your account

`POST /api/v1/me/emails` · session only

Body fields: `email` (required), `password` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/emails" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","password":"your-password"}'
```

```ts
await hidoki.call('addEmail', { body: {"email":"ada@example.com","password":"your-password"} });
```

## deleteEmail

Remove an extra email address from your account

`DELETE /api/v1/me/emails/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/me/emails/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteEmail', { params: { id: 1 } });
```

## confirmAddedEmail

Confirm an added email from its link

`POST /api/v1/me/emails/confirm` · no authentication

Body fields: `token` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/emails/confirm" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"token":"token"}'
```

```ts
await hidoki.call('confirmAddedEmail', { body: {"token":"token"} });
```

## listLogins

List the Google and Apple logins on your account

`GET /api/v1/me/logins` · session only

```sh
curl -X GET "$HIDOKI_URL/api/v1/me/logins" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listLogins');
```

## deleteLogin

Disconnect a Google or Apple login from your account

`DELETE /api/v1/me/logins/{provider}` · session only

| Parameter | In | Type | |
|---|---|---|---|
| `provider` | path | string | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/me/logins/google" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('deleteLogin', { params: { provider: "google" } });
```

## changePassword

Change your password and sign out everywhere else

`POST /api/v1/me/password` · session only

Body fields: `currentPassword` (required), `newPassword` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/password" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"currentPassword":"currentPassword","newPassword":"newPassword"}'
```

```ts
await hidoki.call('changePassword', { body: {"currentPassword":"currentPassword","newPassword":"newPassword"} });
```

## listSessions

List your signed-in sessions

`GET /api/v1/me/sessions`

```sh
curl -X GET "$HIDOKI_URL/api/v1/me/sessions" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listSessions');
```

## revokeSession

Sign out one session

`DELETE /api/v1/me/sessions/{id}` · session only

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | string | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/me/sessions/id" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('revokeSession', { params: { id: "id" } });
```

## signOutOtherSessions

Sign out every other session

`POST /api/v1/me/sessions/sign-out-others` · session only

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/sessions/sign-out-others" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('signOutOtherSessions');
```

## clearSnooze

Turn snooze off

`DELETE /api/v1/me/snooze` · scopes: `inbox:write`

MCP tool: `clear_snooze`

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/me/snooze" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('clearSnooze');
```

## snooze

Snooze notifications until a time

`PUT /api/v1/me/snooze` · scopes: `inbox:write`

Body fields: `until` (required)

MCP tool: `snooze`

```sh
curl -X PUT "$HIDOKI_URL/api/v1/me/snooze" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"until":4102444800}'
```

```ts
await hidoki.call('snooze', { body: {"until":4102444800} });
```

## listLegacyTokens

List your legacy API tokens

`GET /api/v1/me/tokens` · session only

```sh
curl -X GET "$HIDOKI_URL/api/v1/me/tokens" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listLegacyTokens');
```

## createLegacyToken

Create a legacy full-access API token

`POST /api/v1/me/tokens` · session only

Body fields: `name` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/tokens" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"name":"Example"}'
```

```ts
await hidoki.call('createLegacyToken', { body: {"name":"Example"} });
```

## revokeLegacyToken

Revoke a legacy API token

`DELETE /api/v1/me/tokens/{id}`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/me/tokens/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('revokeLegacyToken', { params: { id: 1 } });
```

## exchangeLegacyToken

Trade the legacy token making this call, once, for a personal access token with every scope that lasts 14 days past the cut-off; the token is returned once

`POST /api/v1/me/tokens/exchange` · beta

```sh
curl -X POST "$HIDOKI_URL/api/v1/me/tokens/exchange" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('exchangeLegacyToken');
```

## getNotificationSettings

Read your notification levels and mobile delay in a workspace

`GET /api/v1/workspaces/{ws}/notification-settings` · scopes: `inbox:read` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/notification-settings" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('getNotificationSettings', { params: { ws: 1 } });
```

## updateNotificationSettings

Choose what reaches you on desktop, mobile and email, and how long mobile waits (0, 1, 5, 10, 15, 30, 60 minutes)

`PATCH /api/v1/workspaces/{ws}/notification-settings` · scopes: `inbox:write` · beta

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `desktop`, `mobile`, `email`, `mobileDelay`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/workspaces/1/notification-settings" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateNotificationSettings', { params: { ws: 1 }, body: {} });
```
