# GitHub events in a channel

Hidoki can post what happens in a GitHub repository to a channel. Each pull request, issue and release is a thread, and what happens to it later is a comment in that thread. Your team discusses it there like any other thread.

It works with a webhook in the repository's settings on github.com, so you need admin access to the repository. GitHub has to be able to reach your server over HTTPS.

## Setting it up

First, add the repository in Hidoki, with the request under [API](#api):

1. Enter the repository as `owner/name`, or paste its address, such as `https://github.com/acme/web`.
2. Pick the channel. An alerts channel is a good choice: these posts stay out of the Inbox there.
3. Pick what to post. Everything but comments is on to begin with.

Hidoki answers with a payload URL and a secret. Both are shown once, so keep them until the next step is done.

Then, in the repository on GitHub, open Settings > Webhooks > Add webhook:

1. Payload URL: paste the payload URL.
2. Content type: `application/json`.
3. Secret: paste the secret.
4. Choose "Let me select individual events" and tick the ones for what you picked:

| In Hidoki | Tick on GitHub | What is posted |
| --- | --- | --- |
| Pull requests (`pull_requests`) | Pull requests | Opened, ready for review, back to draft, closed, merged and by whom, reopened |
| Reviews (`reviews`) | Pull request reviews | Approvals, requests for changes, and reviews with a comment of their own |
| Issues (`issues`) | Issues | Opened, closed with the reason, reopened |
| Comments (`comments`) | Issue comments | New comments on issues and pull requests |
| Releases (`releases`) | Releases | Published releases and pre-releases |
| Failed builds (`builds`) | Workflow runs | GitHub Actions workflows that fail, time out or fail to start on the default branch, and when they pass again |

5. Leave Active ticked and add the webhook.

GitHub sends a ping straight away, and the repository's status in Hidoki goes from waiting to working. Events GitHub sends beyond the ones you picked are accepted and post nothing.

A repository can go to several channels, each with a webhook of its own, and a workspace can follow up to 50. Admins see every repository in the workspace. Members can add and manage their own when an admin turns off Prevent members from installing integrations.

## Which thread a post goes to

- An event about a pull request or issue that has no thread yet, such as one opened before you set this up, starts its thread.
- An issue your team filed from a Hidoki thread in the same channel keeps using that thread.
- A failing workflow has one thread until it passes. The next failure starts a new one.
- A closed thread stays closed and still gets the comments. When a thread was deleted or moved to another channel, the next event starts a new one.

Threads are posted by an integration named GitHub, in English. Text from GitHub is quoted, up to 2,000 characters, as plain formatting. Links show the address they go to, pictures and invisible characters are left out, and a name in it notifies nobody.

## Status

| Status | Meaning |
| --- | --- |
| `waiting` | GitHub hasn't sent anything yet |
| `ok` | Working. `lastDeliveryAt` is when GitHub last sent something |
| `on_hold` | Stopped. `onHold` has the reason: the person who set it up left (`author_removed`), may not install integrations any more (`not_allowed`) or can't open the channel (`not_member`), the channel is archived (`archived`), the workspace is read-only (`read_only`), or the person who was shown the secret can't post there any more (`secret_holder_left`) |
| `paused` | Someone paused it |

A repository posts on behalf of the person who last changed it. The person who was shown the secret has to be able to post there too, because anyone who has it can sign a delivery. That's whoever added the repository, or made its newest secret.

When either of them leaves, may not install integrations any more or loses the channel, posting stops. To start it again, someone who can see the channel makes a new secret and pastes it into the webhook's settings on GitHub. From then on it posts on their behalf. The same goes for moving a repository to a channel the person with the secret can't open.

## When something doesn't arrive

On GitHub, the webhook's Recent Deliveries tab lists what was sent and Hidoki's answer to each:

| Answer | Meaning |
| --- | --- |
| 200 `posted`, `connected` | It was posted, or the ping arrived |
| 200 `ignored` | It's something that isn't posted, or that's off for this repository |
| 200 `duplicate` | It was dealt with before, under this delivery ID or another. Each delivery is posted once |
| 200 `paused`, `on_hold` | Posting is stopped. Redeliver it once posting is on again and GitHub has the newest secret |
| 401 `bad_signature` | The secret on GitHub isn't the one Hidoki made last |
| 404 `not_found` | The payload URL is wrong, or the repository was removed in Hidoki |
| 413 `too_large` | The delivery is over 2 MB |
| 422 `wrong_repository` | The webhook is in another repository, or in an organization |
| 429 `rate_limited` | More than 300 signed deliveries came in a minute for the repository or 1,000 for the workspace, one address sent the payload URL more than about 600 requests in a minute, or too much was arriving at once and this one was slow to finish |

Redeliver sends a delivery again, up to three days later. When a repository is renamed, Hidoki follows it by itself, and an older delivery sent again keeps the new name.

## Security

Hidoki checks GitHub's signature on every delivery before it reads it, and takes deliveries about the one repository only. It remembers each delivery it dealt with for a year, by its ID and by a hash of what was signed, so a copy of one isn't posted again. Only signed deliveries count towards the repository's and the workspace's limits. It stores the payload URL's token as a hash, and the secret encrypted when `HIDOKI_SECRET_KEY` is set. A new secret replaces the old one at once, so paste it into the webhook's settings right after you make it. For a new payload URL, remove the repository and add it again.

## API

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/integrations/github-events/repos" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"repo":"acme/web","channelId":1,"events":["pull_requests","reviews","issues","releases","builds"]}'
```

The answer has `payloadUrl` and `secret`. `GET` on the same path lists the repositories, `PATCH` and `DELETE` on `/repos/:id` change and remove one, and `POST /repos/:id/secret` makes a new secret. Removing a repository keeps the threads it posted; delete the webhook on GitHub too. A token needs `apps:admin`. The [reference](api/reference/integrations.md) has every field.
