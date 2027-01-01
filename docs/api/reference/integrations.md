# Integrations

Examples assume `HIDOKI_URL` and `HIDOKI_TOKEN` in the environment and a `hidoki` client from [@hidoki/sdk](../sdk.md). Every operation is in [openapi.json](../openapi.json).

## clearChannelNotionDestination

Stop saving this channel's threads to Notion (admins)

`DELETE /api/v1/channels/{id}/notion-destination` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/channels/1/notion-destination" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('clearChannelNotionDestination', { params: { id: 1 } });
```

## setChannelNotionDestination

Choose the Notion page or database that "Save to Notion" writes to for this channel (admins)

`PUT /api/v1/channels/{id}/notion-destination` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `kind` (required), `id` (required)

```sh
curl -X PUT "$HIDOKI_URL/api/v1/channels/1/notion-destination" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"kind":"page","id":"1429989fe8ac4effbc8f57f56486db54"}'
```

```ts
await hidoki.call('setChannelNotionDestination', { params: { id: 1 }, body: {"kind":"page","id":"1429989fe8ac4effbc8f57f56486db54"} });
```

## listThreadGithubIssues

Issues filed from a thread, with their state as GitHub last reported it (checked again when it's over a minute old)

`GET /api/v1/threads/{id}/github-issues` · scopes: `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `list_thread_github_issues`

```sh
curl -X GET "$HIDOKI_URL/api/v1/threads/1/github-issues" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listThreadGithubIssues', { params: { id: 1 } });
```

## createThreadGithubIssue

File a GitHub issue from a thread or one of its comments, and add a reference to it in the thread

`POST /api/v1/threads/{id}/github-issues` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `repo` (required), `title` (required), `body`, `commentId`

MCP tool: `create_github_issue`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/github-issues" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"repo":"acme/web","title":"Release plan"}'
```

```ts
await hidoki.call('createThreadGithubIssue', { params: { id: 1 }, body: {"repo":"acme/web","title":"Release plan"} });
```

## draftGithubIssue

Draft an issue's title and body from a comment, or from the thread's opening post, with the butler's model when the server has one

`POST /api/v1/threads/{id}/github-issues/draft` · scopes: `threads:read`, `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

Body fields: `commentId`

MCP tool: `draft_github_issue`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/github-issues/draft" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('draftGithubIssue', { params: { id: 1 }, body: {} });
```

## saveThreadToNotion

Save notes for a thread (summary, decisions, follow-ups and owners, a link back) to its channel's Notion destination

`POST /api/v1/threads/{id}/notion` · scopes: `threads:write`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

MCP tool: `save_thread_to_notion`

```sh
curl -X POST "$HIDOKI_URL/api/v1/threads/1/notion" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('saveThreadToNotion', { params: { id: 1 } });
```

## listThreadNotionPages

Notion pages saved from a thread, newest first

`GET /api/v1/threads/{id}/notion-pages` · scopes: `threads:read`

| Parameter | In | Type | |
|---|---|---|---|
| `id` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/threads/1/notion-pages" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listThreadNotionPages', { params: { id: 1 } });
```

## listIntegrations

The workspace's GitHub and Notion connections; tokens are never returned

`GET /api/v1/workspaces/{ws}/integrations` · scopes: `workspace:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/integrations" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listIntegrations', { params: { ws: 1 } });
```

## disconnectIntegration

Disconnect GitHub or Notion (admins) and delete the stored token. Issue links and Notion destinations stay

`DELETE /api/v1/workspaces/{ws}/integrations/{provider}` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `provider` | path | string | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/workspaces/1/integrations/github" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('disconnectIntegration', { params: { ws: 1, provider: "github" } });
```

## connectIntegration

Connect GitHub or Notion with a token (admins). The token is checked with the provider, stored encrypted and never shown again

`PUT /api/v1/workspaces/{ws}/integrations/{provider}` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `provider` | path | string | required |

Body fields: `token` (required)

```sh
curl -X PUT "$HIDOKI_URL/api/v1/workspaces/1/integrations/github" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"token":"tokenxxxxxxxxxxxxxxx"}'
```

```ts
await hidoki.call('connectIntegration', { params: { ws: 1, provider: "github" }, body: {"token":"tokenxxxxxxxxxxxxxxx"} });
```

## listGithubEventRepos

The GitHub repositories whose activity goes to a channel, and when each was last heard from. Admins see all of them, a member their own

`GET /api/v1/workspaces/{ws}/integrations/github-events/repos` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/integrations/github-events/repos" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listGithubEventRepos', { params: { ws: 1 } });
```

## addGithubEventRepo

Post a GitHub repository's activity to a channel. The answer has the payload URL and the secret for the repository's webhook, both shown once

`POST /api/v1/workspaces/{ws}/integrations/github-events/repos` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `repo` (required), `channelId` (required), `events`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/integrations/github-events/repos" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"repo":"repo","channelId":1}'
```

```ts
await hidoki.call('addGithubEventRepo', { params: { ws: 1 }, body: {"repo":"repo","channelId":1} });
```

## removeGithubEventRepo

Stop posting a GitHub repository's activity to its channel. Threads it already posted stay

`DELETE /api/v1/workspaces/{ws}/integrations/github-events/repos/{id}` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/workspaces/1/integrations/github-events/repos/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('removeGithubEventRepo', { params: { ws: 1, id: 1 } });
```

## updateGithubEventRepo

Pause or resume a GitHub repository's posts, move them to another channel, or choose what is posted. It posts for whoever changed it last

`PATCH /api/v1/workspaces/{ws}/integrations/github-events/repos/{id}` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `id` | path | integer | required |

Body fields: `channelId`, `events`, `paused`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/workspaces/1/integrations/github-events/repos/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateGithubEventRepo', { params: { ws: 1, id: 1 }, body: {} });
```

## replaceGithubEventSecret

Make a new secret for a GitHub repository's webhook, shown once. The old one stops working at once, and the payload URL stays the same. From then on it posts for whoever made it

`POST /api/v1/workspaces/{ws}/integrations/github-events/repos/{id}/secret` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `id` | path | integer | required |

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/integrations/github-events/repos/1/secret" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('replaceGithubEventSecret', { params: { ws: 1, id: 1 } });
```

## listGithubRepos

Repositories the connected GitHub token can file issues in

`GET /api/v1/workspaces/{ws}/integrations/github/repos` · scopes: `workspace:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

MCP tool: `list_github_repos`

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/integrations/github/repos" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listGithubRepos', { params: { ws: 1 } });
```

## listChannelNotionDestinations

Where "Save to Notion" writes for each channel that has a destination

`GET /api/v1/workspaces/{ws}/integrations/notion/channels` · scopes: `workspace:read`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/integrations/notion/channels" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listChannelNotionDestinations', { params: { ws: 1 } });
```

## listNotionDestinations

Notion pages and databases shared with the connected integration, to pick a destination from (admins)

`GET /api/v1/workspaces/{ws}/integrations/notion/destinations` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `query` | query | string |  |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/integrations/notion/destinations" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listNotionDestinations', { params: { ws: 1 } });
```

## listPrivateSites

The private sites whose links get a preview in this workspace (admins); tokens are never returned

`GET /api/v1/workspaces/{ws}/integrations/private-sites` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/integrations/private-sites" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listPrivateSites', { params: { ws: 1 } });
```

## addPrivateSite

Connect a site that needs a sign-in, so links to it get a preview (admins). The token goes to that exact origin only, is stored encrypted and never shown again

`POST /api/v1/workspaces/{ws}/integrations/private-sites` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `name` (required), `origin` (required), `token` (required)

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/integrations/private-sites" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"name":"Help desk","origin":"https://desk.example.com","token":"tokenxxxxxxxxxxxxxxx"}'
```

```ts
await hidoki.call('addPrivateSite', { params: { ws: 1 }, body: {"name":"Help desk","origin":"https://desk.example.com","token":"tokenxxxxxxxxxxxxxxx"} });
```

## removePrivateSite

Disconnect a private site (admins) and delete its token. Previews already on posts stay

`DELETE /api/v1/workspaces/{ws}/integrations/private-sites/{id}` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/workspaces/1/integrations/private-sites/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('removePrivateSite', { params: { ws: 1, id: 1 } });
```

## listWordpressOrgPlugins

The WordPress.org plugins whose support topics and reviews go to a channel, and how their last check went. Admins see all of them, a member their own

`GET /api/v1/workspaces/{ws}/integrations/wordpress-org/plugins` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

```sh
curl -X GET "$HIDOKI_URL/api/v1/workspaces/1/integrations/wordpress-org/plugins" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('listWordpressOrgPlugins', { params: { ws: 1 } });
```

## addWordpressOrgPlugin

Post a WordPress.org plugin's new support topics, reviews or both to a channel. The plugin is looked up on WordPress.org first, and only what comes after that is posted

`POST /api/v1/workspaces/{ws}/integrations/wordpress-org/plugins` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |

Body fields: `plugin` (required), `channelId` (required), `topics`, `reviews`

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/integrations/wordpress-org/plugins" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"plugin":"plugin","channelId":1}'
```

```ts
await hidoki.call('addWordpressOrgPlugin', { params: { ws: 1 }, body: {"plugin":"plugin","channelId":1} });
```

## removeWordpressOrgPlugin

Stop posting a WordPress.org plugin to its channel. Threads it already posted stay

`DELETE /api/v1/workspaces/{ws}/integrations/wordpress-org/plugins/{id}` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `id` | path | integer | required |

```sh
curl -X DELETE "$HIDOKI_URL/api/v1/workspaces/1/integrations/wordpress-org/plugins/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24"
```

```ts
await hidoki.call('removeWordpressOrgPlugin', { params: { ws: 1, id: 1 } });
```

## updateWordpressOrgPlugin

Pause or resume a WordPress.org plugin, move it to another channel, or choose what it posts. It posts for whoever changed it last

`PATCH /api/v1/workspaces/{ws}/integrations/wordpress-org/plugins/{id}` · scopes: `apps:admin`

| Parameter | In | Type | |
|---|---|---|---|
| `ws` | path | integer | required |
| `id` | path | integer | required |

Body fields: `channelId`, `topics`, `reviews`, `paused`

```sh
curl -X PATCH "$HIDOKI_URL/api/v1/workspaces/1/integrations/wordpress-org/plugins/1" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{}'
```

```ts
await hidoki.call('updateWordpressOrgPlugin', { params: { ws: 1, id: 1 }, body: {} });
```
