# Events

The event log is the workspace's ordered record of what happened. Each credential sees only the events it could read through the API.

`GET /workspaces/:ws/events?after=<cursor>` returns a page of events and a `nextCursor`. Without `after` it starts at the head, so a new consumer sees only what happens next. `types` (comma-separated, `thread.created` or `thread.*`) and `channelIds` narrow the feed. The scope is `events:read`.

`GET /workspaces/:ws/events/stream` is the same feed over server-sent events. Every frame has an `id`, which is the cursor. After a dropped connection, reconnect with `Last-Event-ID: <last id>` (or `?after=`): while that id is inside the retention window, nothing is skipped or repeated. The server sends `retry: 3000` and keep-alive comments.

Add `wait=<seconds>` (up to 30) to long-poll: the request stays open until an event you can see arrives, then answers at once. If nothing arrives it answers with an empty page when the wait runs out. Events you can't see move `nextCursor` forward without ending the wait, so always carry on from `nextCursor`.

```sh
curl -H "Authorization: Bearer $HIDOKI_TOKEN" "$HIDOKI_URL/api/v1/workspaces/1/events?after=$CURSOR&wait=30"
```

When the cursor is older than the retention window the feed answers `{ "type": "resync", "cursor": "..." }`. The events in between are gone, so reload what you show from the API before carrying on from that cursor.

You get the same answer when a conversation or thread you can see was renumbered after your cursor: older posts were copied into it from Twist, so the posts after them have a new `objIndex` (their ids stay the same). A live stream or socket is closed then, and the reconnect gets the `resync`. A list cursor for that conversation or thread from before the change is refused with `invalid_cursor`; start the list again. An `objIndex` you saved yourself from before it is refused as `afterObjIndex` or `sinceObjIndex` with 409 `positions_changed`: read the newest posts again and carry on from the last one. An `objIndex` in a webhook delivery is the one from when the event happened, so the same goes for it.

```ts
const ctl = new AbortController();
for await (const event of hidoki.events.stream(workspaceId, { types: ['thread.created'], signal: ctl.signal })) {
  if (event.type === 'resync') { await reload(); continue; }
  console.log(event.type, event.data);
}
```

## WebSocket

`/api/v1/ws` carries the same log, for clients that also want typing and presence. A socket starts in the older mode, where each change arrives as `{ type, workspaceId, data }` with the full object and no cursor. Subscribing moves it onto the log.

Authenticate with `{ "type": "auth", "token": "..." }` (a browser on the web app is signed in by its cookie and skips this). The server answers `{ "type": "ready", "data": { "userId", "cursor", "online" } }`. Then subscribe, either inside the auth message or as a message of its own:

```json
{ "type": "auth", "token": "hdk_pat_...", "resume": "c_AAAAAAAAAB4", "subscribe": { "workspaceId": 1, "types": ["thread.*", "comment.created"], "channelIds": [3] } }
{ "type": "subscribe", "workspaceId": 1, "resume": "c_AAAAAAAAAB4" }
```

Every field is optional. Leave out `workspaceId` to follow every workspace you're in; `types` and `channelIds` narrow it the way they do on the HTTP feed. `resume` is a cursor from an earlier event, `ready` or `cursor` frame. A connection subscribes once.

What comes back:

- `{ "type": "subscribed", "workspaceId": 1, "data": { "cursor": "...", "resumed": true } }` first. Without `resume`, `cursor` is where the feed starts: keep it, so a socket that drops before its first event resumes without a gap.
- Events, as the same envelope the HTTP feed returns: `{ "id": "evt_...", "type": "comment.created", "cursor": "...", "workspaceId": 1, "actor": {...}, "data": { "object": { "object": "comment", "id": 9 }, "threadId": 4, "channelId": 3 } }`. With `resume`, everything after that cursor is replayed in order first, then live events follow with no gap and no repeats. Delivery is at least once, so dedupe by `id`.
- `{ "type": "cursor", "data": { "cursor": "..." } }` when the feed has moved past events you can't see. Store it like an event's cursor.
- `{ "type": "resync", "data": { "cursor": "..." } }` when `resume` is older than the retention window, or when the socket fell too far behind (then it closes with 4008). Reload what you show and carry on from that cursor.
- `{ "type": "error", "data": { "code", "message" } }` for a subscribe the server refused: `invalid_subscribe`, `invalid_cursor`, `not_found` (a workspace you're not in, or one your token isn't bound to) or `already_subscribed`.

Once subscribed, logged events no longer arrive in the older shape on that socket; `typing` and `presence` still do. For threads, comments and messages (and the reactions and inbox changes on them), `data.object` is the object as `GET` returns it to you at the moment it's delivered. If it was deleted, or moved somewhere you or your token can't follow, `data.object` holds only `object` and `id`. Other events carry ids; fetch what you need.

Each event is checked when it's delivered, replay included: the token still has to be valid and hold `events:read` and the read scope for the object, the object has to be inside the token's channel list, and you have to be able to see it now. If you lost access to a channel while you were away, its events are skipped on resume. A revoked or expired token closes the socket with 4001.

To reconnect, open a new socket and send `resume` with the last cursor you stored. A simple loop:

```ts
let cursor: string | undefined;
let stopped = false;
const seen = new Set<string>(); // bound this in a long-running client
function connect() {
  const ws = new WebSocket(url);
  ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token, resume: cursor, subscribe: { workspaceId } }));
  ws.onmessage = (m) => {
    const f = JSON.parse(m.data);
    // ready only names a start when there's nothing to resume; subscribed, cursor and resync always move it.
    if (f.type === 'ready') cursor ??= f.data.cursor;
    else if (f.type === 'subscribed' || f.type === 'cursor' || f.type === 'resync') cursor = f.data.cursor;
    else if (f.type === 'error') { stopped = true; ws.close(); report(f.data); }
    else if (f.cursor) {
      if (!seen.has(f.id)) { seen.add(f.id); handle(f); }
      cursor = f.cursor;
    }
    if (f.type === 'resync') reload();
  };
  // 4001: the token is revoked or expired, so get a new one rather than retrying.
  ws.onclose = (e) => { if (!stopped && e.code !== 4001) setTimeout(connect, 1000); };
}
```

## Jobs

Work slower than a request runs as a job: exports (`POST /workspaces/:ws/exports`) and Twist imports answer `202` with `Location: /api/v1/jobs/:id`. Read progress from `GET /api/v1/jobs/:id`, or follow `job.updated` events, which go only to the person who started the job. `POST /api/v1/jobs/:id/cancel` asks it to stop; it ends `cancelled`. A finished export has `result.url`, `/api/v1/jobs/:id/result`, which only its creator can download, with `export:admin`, for seven days. A token limited to some channels can't start, read or cancel jobs, and imports need a signed-in session or a legacy token.

The SDK's `events.stream` reconnects from the last cursor on its own. Event types and payloads are in the `webhooks` section of [openapi.json](openapi.json).
