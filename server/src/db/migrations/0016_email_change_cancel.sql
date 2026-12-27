ALTER TABLE email_changes ADD COLUMN cancel_token_hash TEXT;
CREATE UNIQUE INDEX email_changes_cancel ON email_changes(cancel_token_hash);
