CREATE TABLE login_backoff (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  failed_count INTEGER NOT NULL,
  not_before INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE known_devices (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_token_hash TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX known_devices_user ON known_devices(user_id);
CREATE INDEX known_devices_session ON known_devices(session_token_hash);
DELETE FROM settings WHERE key = 'device_cookie_key';
