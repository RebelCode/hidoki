# Workspace export format

There are two ways to export a workspace.

A workspace admin can download what they can read in the app:

```
GET /api/v1/workspaces/:workspaceId/export
```

That covers public channels, private channels they belong to, and their own conversations. Files appear only when a thread, comment or message in the export uses them. For other people's channel and conversation memberships, the export lists user ids only; read positions and settings appear for the exporting admin alone. Deleted content is left out. `manifest.json` has `"scope": "member"` and `exportedBy`.

The server operator can write a full export, including private channels and every conversation, from the command line:

```
node server/src/cli.ts export-workspace <workspaceId> --full --out workspace.zip
```

A full export includes deleted content (`deleted: true`) (an empty row once the server has [erased it](self-hosting.md#deleted-content)), and `manifest.json` has `"scope": "full"`. There's no HTTP route for it.

Both produce a zip file (`application/zip`). Entries are stored uncompressed. Everything in it comes from one consistent snapshot taken when the request starts.

## Contents

| Entry | What it holds |
|---|---|
| `manifest.json` | Format name, `version` (currently `1`), `scope`, `exportedAt` (unix seconds), the workspace, row counts per table and the list of table files |
| `users.jsonl` | Workspace members (with `role`, `joinedAt`, `removed`) and any other user who authored content in the workspace (`role` is `null`) |
| `groups.jsonl` | Groups with `userIds` |
| `channels.jsonl` | Channels, with their `symbol`, `logoFileId` and `alerts` flag, and `members` (`userId`, `favorited`, `mutedUntil`, `notify`, `joinedAt`) |
| `threads.jsonl` | Threads with `participantIds`. Threads, comments and messages carry their `linkPreview`, or `null` |
| `thread_states.jsonl` | Per-user thread state: read position, inbox, done, starred, muted |
| `comments.jsonl` | Comments, ordered by thread and `objIndex` |
| `conversations.jsonl` | Direct and group conversations with `users` (read position, archived, muted) |
| `messages.jsonl` | Conversation messages, ordered by conversation and `objIndex` |
| `reactions.jsonl` | Reactions on threads, comments and messages in the workspace |
| `saved_items.jsonl` | Saved threads, comments and messages with their state, due date and reminder; the exporting admin's own, everyone's in a full export |
| `follow_ups.jsonl` | Follow-ups on posts in the export; the ones the exporting admin created or was given, everyone's in a full export |
| `polls.jsonl` | Polls on posts in the export, with `options` (`label`, `count` and `voterIds`). Options of an anonymous poll have no `voterIds` |
| `scheduled_posts.jsonl` | Posts waiting to be sent; the exporting admin's own, everyone's in a full export |
| `thread_templates.jsonl` | Thread templates of the channels in the export |
| `recurring_threads.jsonl` | Recurring threads of the channels in the export, with their `rule` |
| `files.jsonl` | File metadata, `refs` (`targetType`, `targetId`) and `zipPath` |
| `files/<fileId>/<fileName>` | The uploaded file itself |

Each `.jsonl` file has one JSON object per line. Field names are camelCase and match the REST API. Timestamps are unix seconds. Flags are booleans. Attachment, recipient and group lists are JSON arrays. Content is Markdown, with mentions written as `[Name](mention://user/<id>)`.

`zipPath` is `null` when a file's bytes are missing from storage.

## Not included

Password hashes, sessions, API tokens, push subscriptions and webhook settings (they hold secrets) are left out. So are user avatars, which aren't tied to one workspace.

## Limits

Version 1 writes plain zip without zip64, so an export has to stay under 4 GB and 65,535 entries. A larger workspace fails with an error rather than producing a broken archive.
