<h1 align="center">Hidoki</h1>

<p align="center">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/LICENSE-AGPL--3.0-5C9E31?style=for-the-badge"></a>
  <a href="https://rebelcode.com"><img alt="Built by" src="https://img.shields.io/badge/BUILT%20BY-REBELCODE-8A2BE2?style=for-the-badge"></a>
</p>

<p align="center"><b>Self-hosted team communication built around threads.</b></p>

## Features

- Channels with threads, comments, reactions, pinning and per-person inbox state (done, unread, saved)
- Direct and group conversations
- @mentions of people and groups, with web push notifications
- Best-match search across threads, comments and messages, with a newest-first option
- Inbox grouping by date, channel, reason or priority, unread and mention filters, quiet threads and a priority view
- AI summaries when you close a thread, when a butler model is set and a workspace admin has turned AI on
- GitHub issues and Notion pages from a thread, connected by an admin under Integrations
- Pull requests, reviews, issues, releases and failed builds of a GitHub repository, each item as a thread in the channel you pick ([docs/github-events.md](docs/github-events.md))
- New WordPress.org support topics and reviews of a plugin, each as a thread in the channel you pick ([docs/wordpress-org.md](docs/wordpress-org.md))
- Link previews, also for sites that need a sign-in, such as a help desk ([docs/private-sites.md](docs/private-sites.md))
- File uploads, visible only to people who can see the post they're attached to
- Realtime updates over WebSocket
- Incoming and outgoing webhooks, API tokens and a REST API
- Workspace roles (admin, member, guest), groups, private channels, invites
- A Twist importer that keeps IDs and links, plus an API adapter for existing Twist scripts
- One Node process and one SQLite database; light and dark themes; installable as a PWA

## Quick start

```sh
curl -fsSL https://github.com/RebelCode/hidoki/releases/latest/download/hidoki-docker.tar.gz | tar -xz
cd hidoki
cp -n .env.example .env    # set HIDOKI_PUBLIC_URL and HIDOKI_SECRET_KEY
docker compose up -d
```

Find the one-time setup code in `docker compose logs hidoki`, then open http://localhost:8080/setup and enter it to create the first admin and workspace (the port is published on localhost only until you expose it). Data lives in the `hidoki-data` Docker volume.

[docs/self-hosting.md](docs/self-hosting.md) covers configuration, HTTPS with Caddy or Cloudflare Tunnel, SMTP, push notifications, backups and upgrades.

## Importing from Twist

Admins can import a Twist workspace, attachments included, from the web app or the command line, then run a final delta sync at cutover. See [docs/importing-from-twist.md](docs/importing-from-twist.md).

## API

Everything the web app does goes through the REST API under `/api/v1`, with a WebSocket for realtime events and signed outgoing webhooks. See [docs/api.md](docs/api.md), the [guides and reference](docs/api/quickstart.md) and the [OpenAPI document](docs/api/openapi.json).

## Development

Hidoki needs Node 24 or later.

```sh
npm ci
npm run dev        # server on :8080, web client on :5173
npm run typecheck
npm test
```

The server is TypeScript run directly by Node. The web client is React with Vite and builds to `web/dist`, which the server serves in production.

## Help

Ask about running your own server in [Discussions](https://github.com/RebelCode/hidoki/discussions), and report bugs as [issues](https://github.com/RebelCode/hidoki/issues/new/choose). Security problems go through [SECURITY.md](SECURITY.md).

## License

AGPL-3.0. See [LICENSE](LICENSE).
