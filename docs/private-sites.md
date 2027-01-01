# Previews for private sites

The first link in a post gets a preview card. Hidoki reads the page without signing in, so a link to a tool that needs a sign-in, such as a help desk, only ever shows the tool's sign-in page. An admin can connect such a site, and links to it then get a card with the page's own title and description.

## Connecting a site

Under Settings > Integrations, in Private sites:

1. Give the site a name.
2. Enter its address: scheme, host and port, such as `https://desk.example.com`.
3. Paste the token the site gave you. It has 20 to 4,000 characters and no spaces.

A workspace can have several sites, one per address. The token is stored encrypted when the server has `HIDOKI_SECRET_KEY` set, and is never shown again. To change it, remove the site and add it again.

Everyone who can read the post sees the card, guests included, whether or not they have an account on the other site. The card also goes wherever the post goes, such as webhooks and exports.

Hidoki reads a private site only for links that members and admins post themselves. The same link in a post by a guest, an agent, an integration or an incoming webhook, or in one sent by email, is read without the token, like any other link. So is the same link in another workspace.

Removing the site deletes the token and stops new cards. Cards already on posts stay, and anyone who may remove a preview can still remove them.

## Building the other side

Hidoki sends one request for the link, from the server:

```http
GET /tickets/7 HTTP/1.1
Host: desk.example.com
Authorization: Bearer <token>
Accept: text/html
Accept-Encoding: identity
User-Agent: Mozilla/5.0 (compatible; Hidoki-link-preview)
```

Check the token, then answer with status 200, `Content-Type: text/html` and these tags in the head:

```html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta property="og:title" content="Checkout fails on Safari">
    <meta property="og:description" content="Open, assigned to Ada">
    <meta property="og:site_name" content="Help desk">
  </head>
</html>
```

The title is needed, and the other two are optional. Escape the text as in any HTML. Titles are cut at 200 characters and descriptions at 300. An `og:image` is loaded later without the token, so it has to be public.

- Put in the tags only what everyone who can read the post may see. The request doesn't say who posted the link or who will read it.
- Give Hidoki a token of its own that can only read these pages.
- Answer at the link's own address. Hidoki doesn't follow redirects here, so a redirect to a sign-in page means no card.
- Answer within 5 seconds, with the tags in the first 512 KB.
- The address has to be reachable from the Hidoki server over https and resolve to a public IP address. Private and loopback addresses are refused.

Anything else, such as a 401, a 404 or a page that isn't HTML, means the post has no card.

A page that was read is used again for 10 minutes in the same workspace, then read again for the next post that links to it. A failed read isn't kept, so the next post tries again. A card shows the page as it was when the link was posted, and isn't updated later.

To try it from a terminal, with the token in `DESK_TOKEN`:

```sh
curl -i -H "Authorization: Bearer $DESK_TOKEN" -H "Accept: text/html" https://desk.example.com/tickets/7
```

## API

`GET` and `POST /workspaces/:ws/integrations/private-sites` list and add sites, and `DELETE /workspaces/:ws/integrations/private-sites/:id` removes one. They're for admins, and an access token needs `apps:admin`. The [reference](api/reference/integrations.md) has every field.
