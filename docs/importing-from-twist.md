# Importing from Twist

The importer copies a Twist workspace into Hidoki: channels, threads, comments, conversations, reactions, and attachments. It's resumable, and running it again updates what's already imported instead of duplicating it, which is what makes a short cutover possible.

An admin imports the workspace, and members can then bring over their own direct messages and private channels. The importer reads from Twist with GET requests and never writes to your Twist workspace.

## Who needs to run what

A Twist token only sees what its owner sees, so an admin's import holds the public channels, plus the private channels and conversations that admin is in. To get everything:

1. An admin runs the workspace import, with the Twist account that's in the most private channels.
2. The admin lists the private channels and group conversations that account isn't in, and asks one person from each to run their own import. One member per private channel is enough: it brings the channel over for everyone Twist lists in it. Guests can't run one, so pick a member.
3. Everyone who wants their one-to-one messages runs their own import too. One side of each conversation is enough.
4. An admin turns on [two-way sync](#two-way-sync-during-a-transition), if you want it, only after everyone has run theirs. Both imports are refused while it's on, a member's own included.

If people joined Twist after the admin's import, run that again before members run theirs. A member's import matches people to accounts that are already here, and finishes as incomplete when a private channel has someone it can't match. Add that person to the channel here once they have an account.

### A member's own import

Under Settings > Import my Twist DMs, a member pastes their own Twist API token. The token has to belong to the Twist person their Hidoki account was imported as. It brings over:

- Their conversations and messages.
- The private channels Twist lists them in, archived ones too, with threads, comments and reactions. A new channel is private here and has the same members as in Twist. Guests stay guests.

For channels and conversations that are already here, it adds the threads, comments and messages that are missing and changes nothing else: names, members, edits and deletions made in Hidoki stay as they are. Someone removed from a conversation here isn't put back in it. Running it again adds nothing twice. The first time, it also brings over which of the member's own conversations are unread, done or muted in Twist, unless someone has already written in them here.

It adds nothing to a channel that's public here, or to a channel or conversation that someone Twist doesn't list can read here or that the person isn't in here, since that would show private posts to the wrong people. Nor does it add replies to a thread that was moved to another channel here. The import finishes as incomplete and says how many channels, conversations or threads that applies to. Match the members with Twist, then run it again.

Only people who are active in the workspace are added to a new private channel.

Attachments in these posts stay as links to Twist. Copy them with [backfill-twist-files](#copying-files-off-twist).

## What you need

- A Twist API token with access to the workspace you're moving.
- Your Hidoki instance running and set up (see [self-hosting](self-hosting.md)), with you as admin.
- A Twist session cookie, if you want attachments (see below).

## What's migrated

- The workspace, its members and groups. Members are matched to Hidoki users by email. People without a Hidoki account are created as pending users with no password. Those Twist lists as current members claim the account, with its history, through an invite. See [who can claim an imported account](#who-can-claim-an-imported-account).
- Guests, as guests, with their channel and conversation membership. A person who already has a Hidoki account keeps their Hidoki role.
- Channels, including archived ones, and all threads and comments in them.
- Conversations and their messages.
- Reactions.
- Mentions and links: Twist mentions become Hidoki mentions, and links to Twist threads, comments and conversations point at the imported content.
- The importing user's inbox: which threads are in the inbox, done, and unread.
- Attachments, downloaded into Hidoki's file storage.

IDs are preserved when they're free. A thread that was `123` in Twist is `123` in Hidoki, which keeps old links and scripts meaningful. If a Hidoki row already holds an ID, the imported object gets a new one and the importer records the mapping, so a script that hard-codes the old ID would find a different object. Import into a fresh instance, before anyone posts, and Twist's large IDs won't collide with anything.

Not migrated: Twist passwords (Twist doesn't expose them) and other people's inbox state. Each person starts with a clean inbox apart from what they're mentioned in.

### Who can claim an imported account

An old work address can pass to someone else when a person leaves, so an invite hands over an imported account only when Twist lists that person as a current member.

- Current members get their account with their full history, private channels and conversations included.
- People Twist lists as removed, and people an admin removed in Hidoki before they joined, stay as they are. When an admin invites their address, that creates a new, separate account that sees what any new member sees.
- People whose status Twist didn't give, or who are missing from the list when the import runs again, are treated the same way until an import or sync confirms they're in the team.

What they wrote stays where it is for everyone else in those channels and conversations. An invite is checked when it's opened, against the status from the latest import. While Twist sync is on, it reads Twist's member list once a day and updates everyone's status. Otherwise, if someone left Twist after the import, remove them in Hidoki or run the import again. If someone is back in the team, add them in Twist and run the import again before you invite them. A removal made in Hidoki stands whatever Twist says: importing or syncing again leaves that person removed, and an email invite from an admin brings them back. The invite counts only while whoever sent it is still an admin, and only if it was sent after the removal: removing someone, or changing their role, overrides every invite sent before, whichever of their addresses it went to. Sending an invite again counts as a new one from the admin who sends it. Removing someone also cancels the open invites they sent themselves. Agents run by someone an admin or an import removes are paused until an admin takes them over. When an admin or an import removes someone who had joined, or an admin makes a member a guest, the team's invite link changes, and the audit log says why. Coming back restores their own conversations, not the channels and groups they were in: they start with the default channel and any the invite names.

When the import still has to confirm someone, the invite page and the Not joined yet list in Settings say so. Run the import again before that person accepts, since accepting first creates a separate account. Every run reads the member list from Twist again, also when it reuses an `--out` directory. Only `--dump` loads the list as it was when that export was made.

The audit log records each claim, and each invite that met an unclaimed account, with the account's id. `node server/src/cli.ts pending-accounts` counts the accounts nobody has claimed, by state, and changes nothing.

## Checking that everything came over

Twist says how many comments each thread has and how far each conversation goes. The importer compares that with what it received, and finishes as incomplete when posts are missing, with how many. When what's missing is everything older than some date, it also says the Twist account only returned comments and messages posted since then. Check in Twist whether that account can open older posts, then run the import again: it adds what's missing.

Deleted posts don't count as missing, except those at the very start of a thread or conversation, which look the same as posts Twist held back.

Twist gives no count of the threads in a channel. The importer looks for threads that are in the inbox, in the unread list or linked from a post but aren't in their channel's list, and fetches each one. Those that still exist are imported, and the import finishes as incomplete, since the list may leave out others too. Compare the oldest threads in a few channels with Twist as well.

### Running it again later

A rerun removes a thread or conversation here only when Twist's list no longer has it and does list older ones. So the oldest thread in a channel, or all of them, deleted in Twist stays here, and the same goes for conversations. Anything someone has written in on Hidoki stays too, and so does everything posted after the export was made, so importing an older export doesn't delete newer posts. An export whose member list is older than the last import, or than Twist sync's last member check, takes nobody out of the workspace and brings nobody back, and the import says how many people it would have removed. When threads or conversations imported earlier aren't in Twist's lists any more and are still here, the import says how many.

An admin's rerun updates names, members and posts to match Twist. People who are already here keep the role they have in Hidoki, and the workspace's last admin stays in even if Twist lists them as removed. So does anyone an admin's invite brought back. Someone who had joined and was removed comes back through an admin's invite, not through a rerun. Posts written in Hidoki that [two-way sync](#two-way-sync-during-a-transition) sent to Twist keep the author, text and poll they have here. A member's own import never removes anything.

## Attachments and the session cookie

Twist serves attachment files only to a logged-in browser session, so an API token alone gets a login page instead of the file. To import attachments:

1. Log in to Twist in your browser.
2. Open the browser's developer tools, go to the Network tab, and load any attachment URL from `files.twist.com`.
3. Copy the value of the `Cookie` request header from that request.
4. Provide it to the importer (below).

Without the cookie, the import still completes. Attachments that couldn't be downloaded are kept as links to their Twist URL and flagged, and a later run with a cookie fetches them.

The cookie and token are used for the import only. They're not written to disk and are removed from any error text the job records.

## From the web app

1. Open the workspace settings and choose Import from Twist.
2. Paste the API token and, optionally, the session cookie.
3. Start the import. The page shows live progress: export first, then load. If the server restarts mid-import the job is marked failed; start it again, since re-running is safe.

One workspace import runs at a time. The same job is available over the API: `POST /api/v1/workspaces/:ws/import/twist` with `{ "token": "...", "cookie": "..." }`, then poll `GET /api/v1/import-jobs/:id`. A member's own import is `POST /api/v1/me/import/twist-conversations` with `{ "token": "..." }`.

## From the command line

For a large workspace the command line is the better choice: it can write the export to a directory you choose and resume it.

```sh
export TWIST_TOKEN=...
export TWIST_COOKIE=...
docker compose exec -e TWIST_TOKEN -e TWIST_COOKIE hidoki \
  node server/src/cli.ts import-twist --workspace new --token-env TWIST_TOKEN --cookie-env TWIST_COOKIE
```

`--workspace` is an existing Hidoki workspace ID, or `new` to create the workspace with its Twist ID. Other options:

- `--twist-workspace <id>` picks the Twist workspace when the token can see several.
- `--out <dir>` writes the export to a directory you choose and reuses it on the next run; the default is a new directory under `imports/` in the data directory each time.
- `--dump <dir>` skips the export and loads an existing dump.
- `--since <unix timestamp>` fetches only what changed since then (delta sync); combine it with the same `--out`.
- `--refresh` fetches everything again into the same `--out`. Without it or `--since`, a rerun reads the member list again and fetches only what's missing.

The command prints counts for what it loaded when it finishes.

## Copying files off Twist

Attachments imported without a cookie still load from `files.twist.com`, which stops serving them when the Twist account closes. `backfill-twist-files` is a one-off run that copies those uploads into Hidoki's storage and points the attachments, and links to them in the same thread or conversation, at the copies.

The run uses one person's Twist session cookie, read from stdin for that run only. It's never stored in the environment, a file or the log, so run the command from a shell where you paste it into a hidden prompt:

```sh
docker compose exec hidoki node server/src/cli.ts backfill-twist-files --workspace <id> --dry-run
read -rs C && printf '%s\n' "$C" | docker compose exec -T hidoki node server/src/cli.ts backfill-twist-files --workspace <id> --cookie-stdin; unset C
```

What it copies:

- Only posts whose text was last written in Twist before `--inline-before` (default 2026-11-27T00:00:00Z, and never later than now): posted then and not edited since, going by the post's edit time and the one Twist last reported. In a newer or later-edited post, an attachment or link could have been put there by anyone to get a file through the cookie, so it's left as it is and listed under `review` in the summary and the log, with the posts it's in, for an admin to check. After checking them, copy the lines for the posts to fetch anyway from `review.allow` (such as `thread:12@<baseline>`) into a file, `#` for comments, and pass it with `--allow-posts <file>`. Each line is tied to the post as it was reviewed: if the post changes afterwards, in Twist or here, the line no longer matches and the post is listed again with a new one.
- In those posts, attachments the importer recorded from Twist's upload fields, and inline `files.twist.com` links such as pasted images. Twist sent some older pasted images without those fields, so they were recorded as plain links: they're listed under `review`, and copied only for a post you allow with `--allow-posts`. The copy gets the file's real type and size, so an image shows as an image.
- Only posts as Twist sent them, allowed or not. A post written in Hidoki, or a part of a post edited here, keeps its links and is listed under `review` too.
- One copy per thread (with its comments) or conversation. A file in a private conversation and in a channel becomes two files sharing the same bytes on disk, so a file link in one never opens the other.

While Twist sync is on, new and edited posts it brings over don't need this command: the server copies their Twist uploads in the background, two files at a time, and points the post at the copies. It fetches with the twist.com referrer only, never a cookie, and only from posts still as Twist sent them: attachments Twist marked as uploads, pasted images (`![...](https://files.twist.com/...)`) and links to the post's own uploads. Other `files.twist.com` links stay as they are. An upload pasted into several posts is downloaded once: each thread or conversation still gets its own copy, a hard link to the same bytes. A download is refused before it starts when it would go past the workspace quota or the day's copy budget (`HIDOKI_TWIST_FILE_COPY_DAILY_MB`, 1 GB a day by default, see [self-hosting](self-hosting.md)); over the budget, copying picks up the next day. A file that fails is tried again later, from a minute up to once a day, at most 10 times, and the sync log notes the first failure and when it gives up. A file over the upload limit or the quota, or one Twist answers with 403, 404 or 410, isn't tried again unless the post changes in Twist. Those files, and posts Twist wrote more than 30 days before the sync read them, are left for `backfill-twist-files`.

Posts an integration made in Twist show the picture it posted with. The server copies that picture too, once per workspace however many posts show it, whether an import or the sync brought the posts over and however old they are. It needs no command: posts that were here before an upgrade are queued on the first start of the new version and get their picture within minutes. The rules for a member's photo apply: an image of at most 5 MB, stored without its metadata. Whoever can read one of the posts can load the picture. Downloads count towards the quota and the daily budget, and a picture that fails is tried again as above. After the server gives up on one, its posts show initials, and it's tried again when a new post uses it a week or more later.

The server remembers which Twist link each copy came from. When someone edits a synced post here, the edit goes to Twist with the original Twist links in place of the copies' links, so Twist readers keep working links. Only links to copies the post's own thread or conversation has are mapped back; a copy from elsewhere goes as it is.

`--dry-run` reports how many files are left and their size without fetching anything. A run checks each download against the size Twist reported and refuses a page where a file was expected (the login page); it stops at the first file if the cookie doesn't work. `--max-bytes` caps what one run downloads (default 7G), and `--limit <n>` caps how many copies it makes, for a trial. Re-running is safe: stored copies are skipped and failures are tried again. Progress and failures go to `imports/twist-file-backfill-<id>.json` in the data directory. Other options: `--concurrency <1-4>` (default 3) and `--log <file>`.

## Cutover

A migration that keeps both tools alive for weeks splits the conversation. A short, frozen switch avoids that.

1. Run a full import now, while everyone still uses Twist, with an explicit `--out <dir>` so the delta can reuse it. This takes the longest and can be checked at leisure.
2. Invite the team. Current members claim their accounts through the invite, then members run [their own imports](#who-needs-to-run-what).
3. Pick a cutover time and announce it in Twist.
4. At the cutover, ask everyone to stop posting in Twist. This is the freeze.
5. Run a delta sync. With the CLI, pass the same `--out` directory you used for the first export plus `--since <unix timestamp of the first export>`: the exporter reuses the files it already holds and fetches only the comments that changed, though it still lists every channel's threads to spot new and deleted ones. Without `--out`, the CLI exports into a fresh directory and fetches everything again. The web app always re-exports in full and discards its working files afterwards, so use the CLI for a short freeze window on a large workspace.
6. Spot-check a few busy channels and a conversation against Twist.
7. Switch: tell the team to use Hidoki, and archive or leave Twist read-only.

## Two-way sync during a transition

Members run [their own imports](#a-members-own-import) before an admin turns this on: they're refused while sync is on.

Instead of a single frozen cutover, an admin can keep Twist and Hidoki in sync both ways from Settings > Twist sync, for the channels they pick and, optionally, direct messages.

Before each write to Twist, sync reads where the Twist thread lives and who can see its channel, then reads the thread's location once more right before sending. History pulled from Twist is checked the same way after it's read. Twist accepts these writes without a condition on the thread's current channel, so a thread moved, or a channel's members changed, in Twist during the moment between that last read and the write can still receive it. While sync runs, keep thread moves and channel membership changes in Twist to a minimum, and make moves in Hidoki, where they go to Twist through the same checks. Don't move a synced thread out of a synced channel in Twist and back again while sync runs: replies posted while it sat in the other channel can come over to Hidoki.

When Twist doesn't confirm a post, sync holds it for review under Settings > Twist sync, along with every post the same Twist account made in that thread, channel or conversation around that time, shown with its author, time, current text and a link to it in Twist. Nothing is linked by matching text, since a post can be edited in Twist before anyone reviews it: an admin picks the post that is this one, or confirms none of them is and sends it again. About two minutes after the attempt, a fresh read of Twist checks the choice. A post with the same text as the one sent blocks sending again, and if the read fails, the post stays held.

File changes to an existing thread or comment stay in Hidoki and are listed in the sync log as not sent to Twist; the text edit still goes out. File changes to direct messages go to Twist with the edit.

Conversations that include someone without a Twist account, such as an agent, stay in Hidoki.

A long conversation or thread comes over newest posts first, and the older ones follow a few pages each minute. Sync looks for older posts that are missing once a week, and right after an upgrade that added this check, so history an earlier version brought over short is completed without anyone reconnecting. Nobody is notified about older posts, and what people did here with the posts already copied stays as it is. Settings > Twist sync, and each member's own Twist connection, say how many posts are still to come, or how many Twist doesn't return and since when it does. Those are asked for again after ten minutes, then less and less often, down to once a week. A post counts as deleted in Twist only when Twist returns it as deleted, or returns the posts on both sides of it without it.

After older posts are put in, apps reconnect and load their conversations again.
When replies are posted on both sides before a sync, Hidoki and Twist can list them in a different order. An "unread from here" marker then covers the same position on each side, which can be a different set of replies.

## Re-pointing Twist API scripts

If you have scripts, bots or tools that call the Twist API, the compatibility adapter lets them talk to Hidoki by changing the base URL.

1. Set `HIDOKI_TWIST_COMPAT=1` and restart.
2. Create a personal access token in your Hidoki settings, for the REST API, with the scopes the script needs.
3. Change the script's base URL from `https://api.twist.com/api/v3` to `https://chat.example.com/api/v3`, and its token to the Hidoki token.

A script that still uses a legacy API token stops working at the server's legacy cut-off. Swap it for a personal access token before then; [Authentication](api.md#authentication) explains how to exchange one.

The adapter accepts form-encoded or JSON bodies in the same snake_case shapes and covers the common endpoints for users, workspaces, channels, threads, comments, conversations, inbox, reactions, search and incoming integrations. Where IDs were preserved (the normal case for a fresh instance), existing channel and thread IDs in your scripts keep working.

### Subscribing to events

`hooks/subscribe` takes `target_url` and `event`, and Hidoki then posts the thread, comment or message to that address as JSON, in the shape Twist sends: the object itself, with nothing around it.

```sh
curl https://chat.example.com/api/v3/hooks/subscribe \
  -H "Authorization: Bearer <token>" \
  -d target_url=https://hooks.example.com/new-comment \
  -d event=comment_added
```

- The events are `thread_added`, `thread_updated`, `comment_added`, `comment_updated`, `message_added` and `message_updated`. Any other event gets a 400 that lists these. `thread_updated` also goes out when a thread gets a comment.
- `workspace_id`, `channel_id`, `thread_id` and `conversation_id` narrow a subscription. The message events take `conversation_id`, the others `channel_id` and `thread_id`. Without `workspace_id` it covers every workspace you're in when you subscribe, or the one your token is for.
- The token needs the `agents:admin` and `events:read` scopes, as for a [webhook endpoint](api/webhooks.md) of your own, plus `threads:read` for threads and comments or `messages:read` for messages. A token limited to channels gets those channels only.
- You get what you can see at the moment of sending. A subscription stops when its token expires or is revoked, or when you leave the workspace, so subscribe again after you replace a token.
- Subscribing again to the same address and event doesn't add a second subscription: it moves the first to the token you used and turns it back on. When two of your subscriptions to one address cover the same post, it's sent once. You can have 20 per workspace.
- `hooks/unsubscribe` takes the `target_url` and removes all your subscriptions to it, or only those matching `event` and the filters if you send them. It answers 404 when there were none.
- The address must be public and use HTTPS (see `HIDOKI_ALLOW_HTTP_WEBHOOKS` in [self-hosting](self-hosting.md)). Failed deliveries are retried for about three days, and an address that keeps failing that long, or answers 410, is turned off. System messages, such as "closed this thread", aren't sent.

Admins see every subscription under Settings > Integrations, with its deliveries, and can delete it there.