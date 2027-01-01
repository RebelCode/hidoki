# Self-hosting

Hidoki runs as one Node process with a SQLite database and a directory of uploaded files. Docker is the supported way to run it.

## Quick start

You need a Linux server, x86-64 or ARM64, with Docker and its Compose plugin. Download the install bundle into a new folder:

```sh
curl -fsSL https://github.com/RebelCode/hidoki/releases/latest/download/hidoki-docker.tar.gz | tar -xz
cd hidoki
cp -n .env.example .env
```

The bundle unpacks into a `hidoki` folder holding `docker-compose.yml`, `.env.example` and the backup and restore scripts. Set `HIDOKI_PUBLIC_URL` and `HIDOKI_SECRET_KEY` in `.env` (see [Configuration](#configuration)), then start it:

```sh
docker compose up -d
```

Compose pulls the image from `ghcr.io/rebelcode/hidoki`. To build it from the source instead, see [Building from source](#building-from-source).

The container publishes port 8080 on the host's loopback interface only, so nothing is exposed until you choose to. Change the host port with `HIDOKI_HOST_PORT`; `HIDOKI_HOST_BIND=0.0.0.0` publishes it on all interfaces, which you should do only behind a firewall or after setup is complete.

On first start with no accounts, Hidoki prints a one-time setup code to its log:

```sh
docker compose logs hidoki
```

Open `/setup` in a browser and enter the code to create the first admin and the first workspace. Anyone holding the code can take over an unconfigured instance, so keep it private. The code stops working once setup completes, and restarting before then prints a new one. To choose your own code (at least 12 characters), set `HIDOKI_SETUP_CODE`.

To script setup, `POST /api/v1/setup` takes `setupCode` alongside `name`, `email`, `password` and `workspaceName` (spaces, hyphens and case in the code are ignored; attempts are rate-limited per IP). With `HIDOKI_SETUP_CODE` set, the log says so and doesn't print the code. To create the admin from the command line instead, which needs no code and is the recovery route if the code is lost:

```sh
docker compose exec hidoki node server/src/cli.ts create-admin --email admin@example.com --name "Ada" --workspace-name "Acme"
```

The password comes from `HIDOKI_ADMIN_PASSWORD`, or it's generated and printed once.

To mint a personal access token for a user without a browser session, run `docker compose exec -T hidoki node server/src/cli.ts create-token --email <email> --name <name> --scopes <scope,scope> [--days <n>]`. Only the token goes to stdout, so it can be piped straight into a secret store; the token is listed and revocable under Settings, Credentials like any other.

Data lives in the `hidoki-data` volume, mounted at `/data`: `hidoki.db` (plus its WAL files) and `files/` for uploads. The container runs as a non-root user with a read-only root filesystem, no Linux capabilities and memory and process limits, and exposes `GET /api/v1/health` for health checks.

## Configuration

Put settings in a `.env` file next to `docker-compose.yml`. Compose reads it for both the compose file and the container.

| Variable | Default | Purpose |
|---|---|---|
| `HIDOKI_PUBLIC_URL` | `http://localhost:8080` | The address users reach the app at. Used in emailed links, push and webhooks. Set it to your HTTPS URL; Twist sign-in requires https (localhost is fine for testing). |
| `HIDOKI_HOST_PORT`, `HIDOKI_HOST_BIND` | `8080`, `127.0.0.1` | Host port and interface published by compose. |
| `HIDOKI_IMAGE` | `ghcr.io/rebelcode/hidoki:latest` | The image compose runs. Pin a release with its version tag, for example `ghcr.io/rebelcode/hidoki:1.2.0`. |
| `HIDOKI_SECRET_KEY` | unset | At least 32 random bytes, for example from `openssl rand -base64 32`, kept outside the database and outside your backups; a new key that's shorter or low-entropy is refused, on a fresh install and when rotating, and so is a key that can't decrypt the secrets already stored. A weaker key that already encrypts every stored secret keeps working, with a warning at startup to rotate it. When set, saved Twist tokens, [private site](private-sites.md) tokens, outgoing webhook secrets, the secrets of [GitHub webhooks](github-events.md), the Twist webhook address and the generated web push private key are stored encrypted, and existing ones are encrypted on the next start. Twist sync refuses to store tokens or turn on without it. |
| `HIDOKI_SECRET_KEY_PREVIOUS` | unset | Set to the old key while rotating `HIDOKI_SECRET_KEY`. The next start re-encrypts every stored secret with the new key, including Twist tokens kept for unsubscribing old webhooks, after which this can be removed. |
| `HIDOKI_SETUP_CODE` | generated | One-time code required by `/setup` on a fresh instance. |
| `HIDOKI_ALLOW_SIGNUP` | off | `1` lets anyone sign up with just an email, then set a password and workspace name from the emailed link, once setup is done. Needs `HIDOKI_SMTP_URL`. |
| `HIDOKI_GOOGLE_CLIENT_ID`, `HIDOKI_GOOGLE_CLIENT_SECRET` | unset | Turns on Continue with Google. See [Sign in with Google and Apple](#sign-in-with-google-and-apple). |
| `HIDOKI_APPLE_CLIENT_ID`, `HIDOKI_APPLE_TEAM_ID`, `HIDOKI_APPLE_KEY_ID`, `HIDOKI_APPLE_PRIVATE_KEY` | unset | Turns on Continue with Apple. See [Sign in with Google and Apple](#sign-in-with-google-and-apple). |
| `HIDOKI_SMTP_URL` | unset | SMTP connection URL, for example `smtps://user:password@smtp.example.com:465` or `smtp://user:password@smtp.example.com:587`. |
| `HIDOKI_REPORTS_EMAIL` | unset | An address that gets a short notice of each content report (id, workspace, reason, target type and a link to the Reports page), never the reported text or note. Needs `HIDOKI_SMTP_URL`. Workspace admins are notified in the app either way. |
| `HIDOKI_SUPPORT_EMAIL` | unset | An address for the Contact support link in Settings. Without it, the link isn't shown. |
| `HIDOKI_MAIL_FROM` | `no-reply@<host of HIDOKI_PUBLIC_URL>` | From address for outgoing mail. |
| `HIDOKI_VAPID_PUBLIC_KEY`, `HIDOKI_VAPID_PRIVATE_KEY` | generated | Web push keys. Generated on first start and stored in the database when unset. |
| `HIDOKI_PUSH_RELAY_URL`, `HIDOKI_PUSH_RELAY_KEY` | unset | Push relay for native apps. |
| `HIDOKI_MAX_UPLOAD_MB` | `50` | Upload size limit. |
| `HIDOKI_WORKSPACE_QUOTA_MB` | unlimited | File storage limit per workspace. |
| `HIDOKI_DEFAULT_ACCENT` | `blue` | The accent colour new workspaces start with: `blue`, `green`, `teal`, `rust`, `crimson` or `graphite`. Existing workspaces keep theirs, and admins can change it under Workspace settings. |
| `HIDOKI_TWIST_FILE_COPY_DAILY_MB` | `1024` | How much the server may download from Twist per workspace per day (UTC) when it copies Twist uploads (with Twist sync on) and the pictures on integrations' posts into its own storage. Past it, copying waits for the next day. |
| `HIDOKI_SESSION_LIFETIME_DAYS` | `30` | How long a sign-in lasts since it was last used. Each use extends it again (at most once a day), so someone who keeps using the app stays signed in. Lowering it also shortens sessions that already exist, from the next start. |
| `HIDOKI_SESSION_MAX_LIFETIME_DAYS` | `180` | How long a sign-in lasts since signing in, however active it is; after that, sign in again. Never shorter than `HIDOKI_SESSION_LIFETIME_DAYS`. Lowering it also shortens sessions that already exist, from the next start. |
| `HIDOKI_ERASE_DELETED_AFTER_DAYS` | `30` | Days after deletion that a post's text and files are erased for good, a whole number from 1. See [Deleted content](#deleted-content). |
| `HIDOKI_TRUST_PROXY` | off | How to find the client IP behind a proxy: a hop count (`1`) or `cloudflare`. See below. |
| `HIDOKI_TRUSTED_PROXIES` | unset | Comma-separated addresses or CIDR ranges of the proxies allowed to set forwarding headers, for example `172.30.0.0/24`. Required with a hop count. |
| `HIDOKI_ANTHROPIC_API_KEY` | unset | Makes the butler available. AI is off in every workspace until one of its admins turns it on under Workspace settings, Security; until then the server sends nothing for that workspace. The butler changes a person's own read state, mutes, memberships, saved threads, snooze and away status when they ask in plain language, drafts close summaries, GitHub issues and Notion notes, polishes drafts, suggests follow-ups and sorts the priority inbox. Requests go to the Anthropic API. A plain-language ask carries the person's message and the names, titles and ids it looks up; summaries, issue drafts, Notion notes, suggested follow-ups and priority sorting also carry the posts of the threads and conversations involved, private channels included. |
| `HIDOKI_BUTLER_BASE_URL`, `HIDOKI_BUTLER_API_KEY` | unset | Runs the butler on a local model instead: the URL up to `/v1` of any OpenAI-compatible chat-completions server with tool calling, such as Ollama, llama.cpp server or vLLM, and its API key if it needs one. When set, it's used even if `HIDOKI_ANTHROPIC_API_KEY` is set too. The model needs tool calling and at least 16k of context: the butler's prompt and tools take about 2k tokens and a long lookup a few thousand more, and a smaller window can cut its instructions. Ollama picks 4k, 32k or 256k by memory unless `OLLAMA_CONTEXT_LENGTH` is set, so set it to 16384 or more. Use a model of the qwen3:30b class or larger: in testing, 8B and 14B models often acted on the wrong item or gave up where qwen3:30b got every request right. |
| `HIDOKI_BUTLER_DAILY_ASKS` | `500` | Butler requests per workspace per day (UTC), across everyone in it. A request that never reached the model (connection refused, unknown host, failed TLS) doesn't count; any other failure does. |
| `HIDOKI_BUTLER_DAILY_ASKS_PER_PERSON` | `100` | Butler requests per person per workspace per day, so one member can't use up the workspace's. Each person also gets 20 per 10 minutes and one at a time. |
| `HIDOKI_BUTLER_DAILY_ASKS_PER_ACCOUNT` | `200` | Butler requests per person per day across all their workspaces, so making more workspaces doesn't buy more. |
| `HIDOKI_BUTLER_DAILY_ASKS_SERVER` | `5000` | Butler requests per day on the whole server, across everyone. |
| `HIDOKI_BUTLER_ALLOW_HTTP` | off | `1` allows `HIDOKI_BUTLER_BASE_URL` over plain http to another machine, for example a model server on a private network or another container. Without it, plain http works only to this machine (localhost, 127.0.0.1, ::1). |
| `HIDOKI_BUTLER_MODEL` | `claude-sonnet-5-5` with Anthropic; none with a local model | The model the butler uses. With `HIDOKI_BUTLER_BASE_URL` it has no default and the server won't start without it: give the name that server serves, for example `qwen3:30b`. |
| `HIDOKI_INBOUND_EMAIL_DOMAIN`, `HIDOKI_INBOUND_EMAIL_SECRET` | unset | Turns on email-in, which lets people post by email: the menu of a thread, channel or conversation shows a private address, and mail sent to it posts as the sender. Set both, or neither. See Email-in below. |
| `HIDOKI_INBOUND_EMAIL_MAX_MB` | `25` | Largest inbound message, attachments included. |
| `HIDOKI_TWIST_COMPAT` | off | `1` enables the `/api/v3` adapter for existing Twist API clients. |
| `HIDOKI_ALLOW_HTTP_WEBHOOKS` | off | `1` allows outgoing webhooks to plain `http://` targets. Outgoing webhooks to private network addresses are always refused. |
| `HIDOKI_LINK_PREVIEWS` | on | `0` stops the server fetching link previews for every workspace. When on, each workspace admin can still turn them off in workspace settings. Links to private network addresses never get a preview. Previews of `http://` links need `HIDOKI_ALLOW_HTTP_WEBHOOKS=1`. |
| `HIDOKI_DATA_DIR`, `HIDOKI_PORT` | `/data`, `8080` | Fixed inside the container. Only change them when running without Docker. |

A local model for the butler is usually on the Docker host, not in the Hidoki container. Inside the container `localhost` is the container itself, so `http://localhost:11434/v1` reaches nothing. Point `HIDOKI_BUTLER_BASE_URL` at the host instead, for example `http://host.docker.internal:11434/v1` for Ollama. On Linux, add `extra_hosts: ["host.docker.internal:host-gateway"]` to the service for that name to resolve, and make the model server listen on more than loopback (Ollama: `OLLAMA_HOST=0.0.0.0`). Because that's plain http to another machine as far as the container can tell, also set `HIDOKI_BUTLER_ALLOW_HTTP=1`. Running Hidoki without Docker, `http://localhost:11434/v1` works as it is.

## Hosted billing (optional)

Self-hosters leave this off; nothing changes unless `HIDOKI_BILLING=stripe` is set. When on, each workspace gets a free trial, then a Stripe subscription billed per seat. Seats are the active members of the workspace who have claimed their account, excluding bots and guests. Workspaces whose trial or subscription has lapsed become read-only: reading, search and export keep working and writes return HTTP 402.

| Variable | Default | Purpose |
|---|---|---|
| `HIDOKI_BILLING` | off | `stripe` turns billing on. |
| `STRIPE_SECRET_KEY` | required | Stripe API key. |
| `STRIPE_WEBHOOK_SECRET` | required | Signing secret of the webhook endpoint. |
| `STRIPE_PRICE_ID` | required | The recurring per-seat price. |
| `HIDOKI_TRIAL_DAYS` | `14` | Length of a new workspace's trial. |
| `HIDOKI_BILLING_GRACE_DAYS` | `7` | Days a workspace stays writable after a payment fails. |

Point a Stripe webhook endpoint at `<HIDOKI_PUBLIC_URL>/api/v1/billing/stripe-webhook` with the events `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid` and `invoice.payment_failed`. Seat counts sync to Stripe as members join or leave, and every six hours the server also reconciles subscription state and seat counts from Stripe. Run it on demand with `node server/src/cli.ts billing-reconcile`.

A workspace that should never be billed, such as your own team's, can be made complimentary with `node server/src/cli.ts billing-comp <workspaceId>`: it's never read-only and checkout is refused for it. `billing-comp --list` shows every workspace with its billing status, and `--off` undoes it, after which the workspace starts a fresh trial. The command works with billing off too, so run it before setting `HIDOKI_BILLING=stripe`.

## Reverse proxy

Put a TLS-terminating proxy in front and set `HIDOKI_PUBLIC_URL` to the public HTTPS address. The proxy must pass WebSocket upgrades on `/api/v1/ws`.

Set `HIDOKI_TRUST_PROXY=1` when exactly one proxy sits between users and Hidoki, and set `HIDOKI_TRUSTED_PROXIES` to the address or range that proxy connects from. Rate limiting and login throttling use the client IP, and without these settings every request appears to come from the proxy. Forwarding headers are read only from a listed proxy (or, with `cloudflare`, also from Cloudflare's published ranges); any other request, including one from elsewhere on your LAN or Docker network, is counted by its own address. A listed proxy must set the headers itself: it appends the address it saw to `X-Forwarded-For` (Caddy does, and so does nginx with `$proxy_add_x_forwarded_for`), and with `cloudflare` it must not pass on a `CF-Connecting-IP` it didn't get from Cloudflare.

Inside Docker, the proxy's address is on the compose network, so pin that network's range in `docker-compose.override.yml` and list it:

```yaml
networks:
  default:
    ipam:
      config:
        - subnet: 172.30.0.0/24
```

With that, `HIDOKI_TRUSTED_PROXIES=172.30.0.0/24` covers Caddy on the host (it reaches Hidoki through the network's gateway) and a proxy or tunnel container on the same network.

### Caddy

```
chat.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

Caddy handles WebSockets and certificates without extra configuration. With Caddy on the same host, the default loopback mapping is what you want. To be explicit about it, or to move the port, replace the base mapping in a `docker-compose.override.yml` (the `!override` tag needs Docker Compose 2.24 or later; without it Compose adds the mapping instead of replacing it, and the base one stays published):

```yaml
services:
  hidoki:
    ports: !override
      - "127.0.0.1:8080:8080"
```

### Cloudflare Tunnel

Add a `cloudflared` service to a compose override (Compose 2.24 or later, for `!reset`) and point the tunnel's public hostname at `http://hidoki:8080`:

```yaml
services:
  hidoki:
    ports: !reset []
  cloudflared:
    image: cloudflare/cloudflared:latest
    restart: unless-stopped
    command: tunnel --no-autoupdate run
    environment:
      TUNNEL_TOKEN: ${CLOUDFLARE_TUNNEL_TOKEN}
```

With a tunnel, set `HIDOKI_TRUST_PROXY=cloudflare` and list the tunnel container's range in `HIDOKI_TRUSTED_PROXIES` (the pinned subnet above). Hidoki then reads the client IP from the `CF-Connecting-IP` header.

That header is only trustworthy when the origin accepts traffic from Cloudflare alone. If anyone can reach the Hidoki port directly, they can send their own `CF-Connecting-IP` and pick the IP that rate limits see. Don't publish the port to the host or the internet (the override above removes it), keep the origin on the private compose network, and if you run Hidoki behind Cloudflare without a tunnel, firewall the origin to Cloudflare's published IP ranges.

## Email

Set `HIDOKI_SMTP_URL` and `HIDOKI_MAIL_FROM` to email invites, password resets, sign-up verification and email-change confirmations. Sign-up and email changes need SMTP, since the new address has to confirm. Mentions and replies are delivered as web or native push, not email. Without SMTP, nothing is emailed: the invite endpoint returns the link so an admin can share it, and `cli.ts reset-password <email>` prints a reset link.

## Sign in with Google and Apple

The sign-in, sign-up and invite pages show Continue with Google and Continue with Apple once a provider's variables are all set; each is off until then, and the server won't start with only some of a provider's variables. People can also connect or disconnect a login under Settings, Password and sessions.

A Google or Apple login reaches an existing account only through an email the provider has verified, and only when that email is the account's primary email or an extra one it has confirmed. Signing in links that login by itself only when the account has no password, or for Google when the address is a Gmail one or belongs to the Google Workspace domain it's on. Anyone else logs in with their password and connects the login under Settings > Password, and an Apple private relay address never links by email. A new account is made only from a verified email, and only when `HIDOKI_ALLOW_SIGNUP` is on or the person opened an invite sent to that email. An account made this way has no password; its owner can set one with Forgot password.

Google: in the Google Cloud console, create an OAuth client ID of type Web application, add `<HIDOKI_PUBLIC_URL>/api/v1/auth/oauth/google/callback` as an authorized redirect URI, and set `HIDOKI_GOOGLE_CLIENT_ID` and `HIDOKI_GOOGLE_CLIENT_SECRET`.

Apple: in your Apple Developer account, create a Services ID with Sign in with Apple turned on, add your domain and `<HIDOKI_PUBLIC_URL>/api/v1/auth/oauth/apple/callback` as its return URL, and create a Sign in with Apple key. Set `HIDOKI_APPLE_CLIENT_ID` to the Services ID, `HIDOKI_APPLE_TEAM_ID` to your team ID, `HIDOKI_APPLE_KEY_ID` to the key's ID and `HIDOKI_APPLE_PRIVATE_KEY` to the contents of the downloaded `.p8` file; in a `.env` file, write its line breaks as `\n`. Apple only returns to https addresses.

## Email-in

Email-in lets people post by email, as Twist does. A thread, channel or conversation menu shows "Email to thread…", "Email to channel…" or "Get email to message…" with a private address: mail to a thread's address becomes a comment, to a channel's a new thread (the subject is the title), to a conversation's a message. Attachments are stored as files on the post.

It stays off until you set `HIDOKI_INBOUND_EMAIL_DOMAIN` (the domain the addresses live on, for example `in.example.com`) and `HIDOKI_INBOUND_EMAIL_SECRET` (at least 24 characters, for example from `openssl rand -base64 32`). Hidoki doesn't receive mail itself. Point the domain's MX records at an inbound-mail provider (Postmark, Mailgun, SendGrid, Amazon SES or your own MTA) and have it POST each message to `/api/v1/inbound/email` as raw MIME (`message/rfc822`) with the secret in an `Authorization: Bearer` header, an `X-Inbound-Secret` header, or as the password of Basic auth. When your provider sends the envelope recipient, as an `X-Envelope-To` header or a `?to=` parameter, that alone decides which address the mail is for; otherwise Hidoki reads the To, Cc, Delivered-To and X-Original-To headers. Mail for no address here gets a 404 before its body is read.

A message posts when its From address is the primary or an added email of a member who can post in that place. Each address is a random token; "Disable current email" in the dialog replaces it and the old one stops working at once. Messages from anyone else, or whose `Authentication-Results` header says `dmarc=fail`, are dropped. The sender's own text goes in and the quoted reply and signature come off, as in Twist. Mail over `HIDOKI_INBOUND_EMAIL_MAX_MB` is refused with 413, and a message that can't be read in 10 seconds gets a 422. Each address takes 30 posts a minute and each sender 20; past that Hidoki answers 429 so the provider tries again later, and a provider retry of the same Message-ID posts once.

Anyone holding an address and knowing a member's email can post as that member, since a From header can be forged. Treat addresses like invite links, and have your provider reject mail that fails SPF or DKIM before it reaches Hidoki.

## Push notifications

Browser push needs HTTPS and works out of the box: VAPID keys are generated the first time they're needed (when a browser asks for the public key or a push is sent) and kept in the database. To pin your own keys, generate a pair with `npx web-push generate-vapid-keys` and set both variables. Changing the keys later invalidates existing browser subscriptions, so users re-enable push in their settings.

Native apps receive push through a relay: set `HIDOKI_PUSH_RELAY_URL` and `HIDOKI_PUSH_RELAY_KEY` to the values the relay gives you.

## Deleted content

Deleting a thread, comment or message hides it at once. After `HIDOKI_ERASE_DELETED_AFTER_DAYS` (30 by default) a background job erases it: the text and title, search entries, polls, link previews, reactions, the quotes agents cited from it, and its files on disk. A deleted thread takes all of its comments along. An issue made from a comment stays linked in the thread without its title. A file that another post, a scheduled post, a template, an avatar or a logo still uses stays until nothing uses it, and one taken out of a post, a template or a recurring thread waits the full period from then. What remains is an empty row with its number, author and dates, so read positions and Twist sync keep working, and a later Twist sync or import leaves it empty.

The period starts when the job first sees the deletion, within a minute of it on a running server, and counts time that is sure to have passed. While the machine stays up, its uptime tells, also for time the server itself was stopped. After the machine restarts, or on another host the database was moved to, counting goes on from the job's first run there, so time it was off makes the wait longer. When the clock is more than a day from the last run, because it was changed or the machine was off, the job also logs `Erasing deleted content paused`.

The job works in small batches while the server runs, carries on after a restart, and logs counts only. It also clears cached link previews after 30 days.

When you upgrade to the first version with this job, everything already deleted starts its 30 days that day. To see what's waiting and when it's due, run:

```sh
docker compose exec hidoki node server/src/cli.ts deleted-content
```

It prints counts and dates and changes nothing. To keep deleted content longer, raise `HIDOKI_ERASE_DELETED_AFTER_DAYS` before the first date it shows.

### Text deleted before the upgrade

From this version on, deleted text is overwritten in the database file as it's erased. Text that an older version cleared can stay in unused parts of the file until the file is rewritten. Do that once after upgrading, with the server stopped:

```sh
docker compose stop hidoki
docker compose run --rm hidoki node server/src/cli.ts compact-database
docker compose start hidoki
```

It takes a few seconds for a database of a few hundred MB (about 3 seconds for 360 MB on a laptop), and nobody can use the server meanwhile. It needs free space of a little over twice the size of `hidoki.db` and its log `hidoki.db-wal` together on the data volume, checks for it first, and refuses to run while the server has the database open. If it's interrupted, the database stays as it was.

### Other copies

Text that another person quoted in their own post belongs to that post. A content report keeps its copy of the reported text as evidence. Backups hold what existed when they were made, so delete old ones on a schedule that matches. A Twist export made by `import-twist` stays in `imports/` in the data directory, or in the folder you named with `--out`: delete it once the import is done.

## Backups and restore

`scripts/backup.sh <dest-dir>` writes a private (mode 0700) directory `<dest-dir>/hidoki-<timestamp>-<id>/` with `hidoki.db` and `files/`, and prints its path.

```sh
scripts/backup.sh /srv/backups/hidoki
```

The database is copied with SQLite's online backup, so the server keeps running. Only attachments referenced by that snapshot are copied, each checked against its recorded size and SHA-256, and the backup is published under its final name only after the whole thing validates; a failed run leaves nothing behind. The script runs its checks inside the Hidoki container, so a host with only Docker is enough. Run it from cron and copy the result off the machine. Besides the backup, keep your `.env`. Store `HIDOKI_SECRET_KEY` separately from the backups: backups hold the encrypted Twist tokens, and without the key they can't be decrypted after a restore. Attachments are found through the database, so the on-disk layout under `files/` can change between versions; a migration may rename files inside the data directory on the first start of a new version, which is one more reason to back up before upgrading.

A portable copy of a workspace is available as an export: admins can download what they can read over HTTP, and the full workspace comes from the CLI:

```sh
docker compose exec hidoki node server/src/cli.ts export-workspace <workspaceId> --full --out /data/workspace.zip
docker compose cp hidoki:/data/workspace.zip .
```

`--full` is required and the command won't overwrite an existing file. See [export-format.md](export-format.md). It's for moving data elsewhere, not a replacement for backups.

`scripts/restore.sh <backup-dir>` validates the backup, stages it inside the data volume, validates the staged copy, stops the service, swaps it in and starts the service. It then waits for the health check. The data it replaced is kept in `/data/.previous-<timestamp>` inside the volume, not deleted; if the restored instance doesn't come up healthy, the previous data is put back and the script exits non-zero. Delete the `.previous-*` directory once you're satisfied. The one-shot containers both scripts start keep the server's hardening: they read a backup as the user that owns its directory and write the volume as the image's `node` user, with no root and no added capabilities.

```sh
scripts/restore.sh /srv/backups/hidoki/hidoki-20260101-030000-a1B2c3
```

To restore onto a new machine, download the bundle as in [Quick start](#quick-start), copy your `.env` into the folder, run `docker compose up --no-start`, then `scripts/restore.sh`.

Both scripts also work against a data directory on the host, without Docker, when `HIDOKI_DATA_DIR` is set. That mode needs Node 24 or later on the host, and the server must be stopped for a restore.

## Upgrading

```sh
scripts/backup.sh /srv/backups/hidoki
docker compose pull
docker compose up -d
```

With `HIDOKI_IMAGE` pinned, change its tag in `.env` before pulling. Each release's notes are on the [releases page](https://github.com/RebelCode/hidoki/releases). A release can also update the compose file or the scripts: to take those, run the download from Quick start again in the folder above `hidoki`. `.env` isn't in the bundle, so yours stays as it is.

Database migrations run automatically on start. `docker compose logs hidoki` shows the startup line, and `docker compose ps` reports the container as healthy once `/api/v1/health` answers. The endpoint returns 503 until the database schema is at the version this build expects.

### Imported accounts nobody has claimed yet

Imported accounts now go only to people Twist lists as current members, and earlier imports didn't record that. After the upgrade, everyone who was imported and hasn't joined yet waits until Twist confirms them:

1. Run `docker compose exec hidoki node server/src/cli.ts pending-accounts`. The `unknown` line counts the people waiting.
2. Run the Twist import again. With Twist sync on, it checks by itself within its next few cycles.
3. Run the count again: confirmed people are now under `current`, and invites hand them their account with its history.

Hold back invites until then, because someone who accepts first gets a separate account. People who already joined keep their accounts as they are. People removed before the upgrade stay removed, whatever Twist says; an admin can invite them back. See [Who can claim an imported account](importing-from-twist.md#who-can-claim-an-imported-account).

### Invites open at the upgrade

The upgrade cancels open invites to people who were already removed. Invites people asked for through the team link stop working, because the server didn't record which link they came from. Those people can ask again with the current link, or an admin can resend the invite from the list.

### From an install made before the rename

The compose service, image and volume are now named `hidoki`. Before the first upgrade after the rename:

1. Find the old data volume with `docker volume ls` and add `HIDOKI_DATA_VOLUME=<that name>` to `.env`, so the new service mounts the existing data.
2. Rename the variables in `.env` to their `HIDOKI_*` names. The server still reads the old names, but compose reads `HIDOKI_HOST_BIND` and `HIDOKI_HOST_PORT` itself.
3. Stop the old container (`docker ps` shows its name) with `docker stop`, then upgrade as above, adding `--remove-orphans` to `docker compose up`.

Everything else carries over. A server started with the old variable names still runs, and its startup log names each one to rename. The existing database file is opened where it is, and older backups restore as `hidoki.db`. People stay signed in, and installed apps keep working. Webhook receivers get `X-Hidoki-Event` and `X-Hidoki-Signature`, with copies under the old header names sent alongside for one release.

## Building from source

```sh
git clone https://github.com/RebelCode/hidoki.git && cd hidoki
cp .env.example .env
echo HIDOKI_IMAGE=hidoki:local >> .env
docker compose up -d --build
```

The local image name keeps `docker compose pull` from replacing your build. To upgrade, back up, `git pull`, then `docker compose up -d --build`.

## Running without Docker

Hidoki needs Node 24 or later.

```sh
npm ci
npm run build
HIDOKI_DATA_DIR=./data HIDOKI_PUBLIC_URL=https://chat.example.com npm start
```

## Troubleshooting

No setup code in the log: setup has already been completed, or `HIDOKI_SETUP_CODE` is set, in which case the log says so. Create an admin with `create-admin` from [Quick start](#quick-start).

The app can't be reached from another machine: compose publishes the port on the host's loopback interface. Put a [reverse proxy](#reverse-proxy) in front, or set `HIDOKI_HOST_BIND`.

New posts only show up after a reload: the proxy isn't passing WebSocket upgrades on `/api/v1/ws`.

Links in emails point at localhost: set `HIDOKI_PUBLIC_URL` to the address people use.

Browser push doesn't turn on: it needs `HIDOKI_PUBLIC_URL` on https.

The container stays unhealthy after an upgrade: `GET /api/v1/health` answers 503 until the database is at the version the image expects. `docker compose logs hidoki` shows the migration that's running or the error that stopped it.

## Getting help

Questions about running your own server go to [GitHub Discussions](https://github.com/RebelCode/hidoki/discussions), where other self-hosters can see the answers too. For a bug, [open an issue](https://github.com/RebelCode/hidoki/issues/new/choose) with the image version (`docker compose images hidoki`) and the end of the log (`docker compose logs --tail 200 hidoki`), with addresses and tokens removed. Report security problems privately, as [SECURITY.md](../SECURITY.md) describes. To have us run Hidoki for your team, see [Hosted Hidoki](https://hidoki.app/pricing/).
