# Webhooks

A webhook endpoint receives a signed, thin JSON event for each type it subscribes to. Create one with `createWebhookEndpoint` (`url`, `types` such as `["run.created", "thread.*"]`). The response carries a `secret` (`whsec_...`) once.

Deliveries carry the [Standard Webhooks](https://www.standardwebhooks.com) headers:

- `webhook-id`: the event id; the same on every retry, so use it to dedupe.
- `webhook-timestamp`: unix seconds.
- `webhook-signature`: `v1,<base64>`, the HMAC-SHA256 of `<id>.<timestamp>.<raw body>` keyed with the decoded secret. While a rotated secret overlaps, the header holds both signatures separated by a space.

The body is `{ id, type, createdAt, workspaceId, data }`. It's thin: fetch the object with the credential that owns the endpoint when you need more. A non-2xx answer, a timeout or a network error is retried with growing delays; `listWebhookDeliveries` shows each attempt and `testWebhookEndpoint` sends a `webhook.test` event.

## Verify in Node

```ts
import { verifyWebhook } from '@hidoki/sdk';

app.post('/hidoki', async (req, res) => {
  const raw = await readRawBody(req);
  if (!(await verifyWebhook(req.headers, raw, process.env.HIDOKI_WEBHOOK_SECRET!))) return res.status(401).end();
  const event = JSON.parse(raw);
  res.status(204).end();
});
```

`verifyWebhook` rejects a timestamp more than five minutes off and compares in constant time.

## Verify in Python

```python
import base64, hashlib, hmac, time

def verify(headers, raw: bytes, secret: str, tolerance=300) -> bool:
    ts = int(headers["webhook-timestamp"])
    if abs(time.time() - ts) > tolerance:
        return False
    key = base64.b64decode(secret.removeprefix("whsec_"))
    signed = f"{headers['webhook-id']}.{ts}.".encode() + raw
    expected = "v1," + base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode()
    return any(hmac.compare_digest(expected, s) for s in headers["webhook-signature"].split(" "))
```

Rotate with `rotateWebhookSecret`; both secrets sign until the old one expires. The older outgoing webhooks (`/workspaces/:ws/webhooks/outgoing`, see [api.md](../api.md)) sign with `X-Hidoki-Signature`, an HMAC of the body alone with no timestamp. A captured delivery can be replayed under it, so `verifyWebhook` checks it only when you pass `{ legacy: true }`.

## Post from tools made for Slack

An incoming webhook also reads Slack's message format. Paste its URL where a tool asks for a Slack webhook URL, and the tool's alerts arrive as threads in the channel, or as messages in the conversation.

```sh
curl https://chat.example.com/api/v1/hooks/<token> -H "Content-Type: application/json" -d '{
  "text": "New order",
  "blocks": [
    { "type": "header", "text": { "type": "plain_text", "text": "New order #1042" } },
    { "type": "section", "text": { "type": "mrkdwn", "text": "*Blue mug* x2 for <https://shop.example.com/orders/1042|Ann>" } },
    { "type": "actions", "elements": [
      { "type": "button", "text": { "type": "plain_text", "text": "View order" }, "url": "https://shop.example.com/orders/1042" }
    ] }
  ]
}'
```

That starts a thread called "New order #1042". The answer is 200 with `ok` as plain text.

Send the message as JSON, or as a form with the JSON in a `payload` field. A JSON body with a `content` field is always read as Hidoki's own format ([api.md](../api.md#incoming-webhooks)), even when it has `text` too. A body without `content` that has `text`, `attachments` or `blocks` is read as Slack's, and so is a form's `payload`.

What it reads:

- `text`, shown above the attachments. When there are blocks, the blocks are shown and `text` stands in if none of them can be.
- `blocks`: `header`, `section` (text, fields, and an image or link button beside it), `context` (its text), `divider`, `image`, `actions` (buttons with a `url`) and `rich_text`. Other blocks are skipped.
- `attachments`: `pretext`, `author_name`, `author_link`, `title`, `title_link`, `text`, `fields`, `image_url`, `footer`, buttons with a `url`, and `blocks`. `fallback` is shown when there's nothing else.
- Slack's markup: bold, italic, strikethrough, code, quotes, lists and `<url|label>` links to web and email addresses. Everything else is shown as it was typed, Markdown included.

The thread's title is the header, or else the first attachment title, or else the first line, up to 100 characters and without emoji codes such as `:tada:`. The post carries the webhook's own name and picture and goes to the webhook's own channel, whatever `username`, `icon_url`, `icon_emoji` and `channel` say. Each message starts a thread; `thread_ts` is ignored.

These tools often pass on what visitors typed, so a post in this format notifies people the way any new thread in the channel does and mentions nobody: `<!channel>`, `<@U123>` and a pasted Hidoki mention show as text.

Errors are plain text too: `no_text`, `invalid_payload` and `msg_too_long` (400), `action_prohibited` (403) when the webhook is off, and `channel_is_archived` (410). An unknown URL, a body over 256 KB and more than 60 posts a minute get the same answers as in Hidoki's own format.

WordPress plugins whose messages it's tested with: [Stream](https://wordpress.org/plugins/stream/), [Slack Notifications by dorzki](https://wordpress.org/plugins/dorzki-notifications-to-slack/), [Slack](https://wordpress.org/plugins/slack/), and [Fluent Forms](https://wordpress.org/plugins/fluentform/) on a site that adds your server's host with its `fluentform/slack_allowed_webhook_hosts` filter.
