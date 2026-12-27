-- Thin signed webhooks for agents (API-SPEC 3.10, P10). An endpoint receives what its owner (in
-- Phase 1, an agent) can see. Deliveries are enqueued by a trigger on events, so an event and its
-- deliveries commit or vanish together. Idempotent, because the migration test replays it.
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  types TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  secret TEXT NOT NULL,
  previous_secret TEXT,
  previous_secret_expires_at INTEGER,
  api_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'enabled' CHECK (status IN ('enabled', 'disabled')),
  disabled_reason TEXT,
  failing_since INTEGER,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_endpoints_workspace ON webhook_endpoints(workspace_id) WHERE status = 'enabled';

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint_id INTEGER NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed', 'dropped')),
  attempt INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  lease_owner TEXT,
  last_status INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (endpoint_id, event_id)
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_endpoint ON webhook_deliveries(endpoint_id, id);
CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries(next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS webhook_deliveries_finished ON webhook_deliveries(updated_at) WHERE status != 'pending';

-- A first cut of the owner's view: enabled endpoints in the event's workspace whose types match and
-- whose owner can see the event's channel or conversation, or is named in its audience. Every
-- attempt reauthorizes in code against the full rules, so this only keeps invisible events out.
CREATE TRIGGER IF NOT EXISTS webhook_deliveries_enqueue AFTER INSERT ON events WHEN NEW.workspace_id IS NOT NULL BEGIN
  INSERT INTO webhook_deliveries (endpoint_id, event_id, event_type, next_attempt_at, created_at, updated_at)
  SELECT e.id, NEW.id, NEW.type, NEW.created_at, NEW.created_at, NEW.created_at
  FROM webhook_endpoints e
  JOIN workspace_users wu ON wu.workspace_id = e.workspace_id AND wu.user_id = e.owner_user_id AND wu.removed = 0
  JOIN users u ON u.id = e.owner_user_id AND u.removed = 0
  WHERE e.workspace_id = NEW.workspace_id AND e.status = 'enabled'
    AND EXISTS (SELECT 1 FROM json_each(e.types) t WHERE t.value = NEW.type
      OR (substr(t.value, -2) = '.*' AND substr(NEW.type, 1, length(t.value) - 1) = substr(t.value, 1, length(t.value) - 1)))
    AND (
      EXISTS (SELECT 1 FROM json_each(NEW.audience, '$.users') x WHERE x.value = e.owner_user_id)
      OR EXISTS (SELECT 1 FROM channels c WHERE c.id = json_extract(NEW.audience, '$.channel')
        AND ((c.public = 1 AND wu.role != 'GUEST')
          OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = e.owner_user_id)))
      OR EXISTS (SELECT 1 FROM conversation_users cu WHERE cu.conversation_id = json_extract(NEW.audience, '$.conversation')
        AND cu.user_id = e.owner_user_id)
      OR json_extract(NEW.audience, '$.workspace') = NEW.workspace_id
    )
  ON CONFLICT (endpoint_id, event_id) DO NOTHING;
END;
