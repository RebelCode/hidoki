# WordPress.org support topics and reviews

Hidoki can follow a plugin on WordPress.org and post each new support topic and review to a channel, as a thread of its own. Your team can then discuss it, assign it or close it like any other thread.

## Following a plugin

Under Settings > Integrations, in WordPress.org plugins:

1. Enter the plugin's slug, or paste its address, such as `https://wordpress.org/plugins/example-form/`.
2. Pick the channel.
3. Pick support topics, reviews or both.

Hidoki looks the plugin up on WordPress.org before it saves. From then on it posts what's new. A plugin can go to several channels, and a workspace can follow up to 20.

Admins see every plugin in the workspace. Members can add and manage their own through the [API](api/reference/integrations.md) when an admin turns off Prevent members from installing integrations.

## What a thread holds

- The topic's or review's title
- For a review, its stars, as symbols and in words
- The text as a quote, up to 2,000 characters
- The author's name and a link to the page on WordPress.org

The text is written by people outside your team, so it's posted as plain formatting: paragraphs, lists, quotes and code. Links show the address they go to. A name or a link in it notifies nobody and starts no agent.

Threads are posted by an integration named WordPress.org, in English. Topics are posted once, as they were when Hidoki first saw them. Replies are read on WordPress.org, through the link.

## Checks

Hidoki reads each plugin's public feeds about every 15 minutes, once for the whole server however many workspaces follow it. Requests go to `wordpress.org` one at a time and carry the product's name, `Hidoki`, and nothing about your server or team.

When more than 10 topics and reviews arrive between two checks, the newest 10 become threads. The first of them says how many came before it, with a link to the forum.

The list in the settings shows, for each plugin, the channel it goes to and how the last check went:

| It says | Meaning |
| --- | --- |
| Checked | The last check worked, and when it ran |
| Last check failed | WordPress.org didn't answer properly. Hidoki tries again by itself, waiting longer each time, up to a day |
| Checks have failed since | A week or more without a check that worked |
| This plugin isn't on WordPress.org any more | WordPress.org closed or removed the plugin. Posting starts again if it returns |
| Stopped | The reason: the person who set it up left, can't open the channel or may not install integrations any more, the channel is archived, or the workspace is read-only |
| Paused | Someone paused it |

A plugin posts on behalf of the person who last changed it. When that person can't post there any more, an admin starts it again with Resume. After a pause or a stop, posting starts from that moment.

Removing a plugin keeps the threads it posted.

## API

```sh
curl -X POST "$HIDOKI_URL/api/v1/workspaces/1/integrations/wordpress-org/plugins" \
  -H "Authorization: Bearer $HIDOKI_TOKEN" \
  -H "Hidoki-Version: 2026-11-24" \
  -H "Content-Type: application/json" \
  -d '{"plugin":"example-form","channelId":1,"topics":true,"reviews":false}'
```

`GET` on the same path lists them, and `PATCH` and `DELETE` on `/plugins/:id` change and remove one. A token needs `apps:admin`. The [reference](api/reference/integrations.md) has every field.
