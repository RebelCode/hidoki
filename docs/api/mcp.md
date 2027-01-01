# Connect an MCP client

Hidoki's MCP server is at `https://<your host>/mcp` (Streamable HTTP). It signs clients in over OAuth, so a client that supports remote MCP needs only the URL. If you're in more than one workspace, the sign-in screen asks which one to connect: pick "All your workspaces" to reach them all through one connection, including any you join later. To change it, sign in again from the client, then revoke the earlier connection under Settings, Connected apps.

Claude Code:

```sh
claude mcp add --transport http hidoki https://chat.example.com/mcp
```

Clients that read a JSON config:

```json
{ "mcpServers": { "hidoki": { "url": "https://chat.example.com/mcp" } } }
```

For an agent or a script, send a personal access token or agent key created with the `mcp` resource instead: `Authorization: Bearer <key>`. `/api/v1` tokens don't work on `/mcp`, and the other way round.

Each tool is a REST route with a task-shaped name, so scopes, channel limits, approvals and the audit log apply as they do over REST. The tool list, scopes and failure behaviour are in [api.md](../api.md#mcp). The SDK reaches the same routes by tool name: `hidoki.tool('post_thread', { channelId, title, content })`. Each operation page in the [reference](reference/README.md) names the tool behind it.

`summarize_thread`, and `close_thread` with `summarize`, use the server's model when the workspace has AI on. With it off, `summarize_thread` answers `ai_off` and `close_thread` closes the thread with `reason: "ai-off"`.

Closing a thread: `summarize_thread` drafts a summary, and `close_thread` takes `summarize` to post a model-written summary as the closing comment and `saveToNotion` to also write the thread's notes to the Notion page set for its channel. The result carries `summary` and `notion` (`{ saved: true, url, title }`, or `{ saved: false, reason }`) for the options you asked for, and a save that can't happen never stops the thread closing. Beyond that, the tools cover filing GitHub issues (`list_github_repos`, `draft_github_issue`, `create_github_issue`), listing the issues filed from a thread with their state (`list_thread_github_issues`) and saving a thread to Notion (`save_thread_to_notion`). `list_inbox` takes `mentionsOnly`, `quiet`, `priority` and `groupBy` as well as `unreadOnly`.
