-- Email-in (Twist's "Email to thread / channel / message"): each thread, channel and conversation can
-- have a private address, and mail sent to it posts as the sender. The token is the address's local
-- part; resetting it ("Disable current email") swaps in a new one.
CREATE TABLE IF NOT EXISTS email_in_addresses (
  id INTEGER PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  kind TEXT NOT NULL CHECK (kind IN ('thread', 'channel', 'conversation')),
  target_id INTEGER NOT NULL,
  token TEXT NOT NULL UNIQUE,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (kind, target_id)
);

-- An address goes with the thread, channel or conversation it posts into, so a later one that is
-- handed the same id doesn't receive its mail.
CREATE TRIGGER IF NOT EXISTS email_in_thread_gone AFTER DELETE ON threads BEGIN
  DELETE FROM email_in_addresses WHERE kind = 'thread' AND target_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS email_in_channel_gone AFTER DELETE ON channels BEGIN
  DELETE FROM email_in_addresses WHERE kind = 'channel' AND target_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS email_in_conversation_gone AFTER DELETE ON conversations BEGIN
  DELETE FROM email_in_addresses WHERE kind = 'conversation' AND target_id = OLD.id;
END;

-- Message-IDs already posted to each address, so a provider that retries a delivery doesn't post
-- twice, and the same message sent to two addresses posts at both.
CREATE TABLE IF NOT EXISTS email_in_seen (
  address_id INTEGER NOT NULL REFERENCES email_in_addresses(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  message_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (address_id, message_hash)
);
CREATE INDEX IF NOT EXISTS email_in_seen_age ON email_in_seen(created_at);
