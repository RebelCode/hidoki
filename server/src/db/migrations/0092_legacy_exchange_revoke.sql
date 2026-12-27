-- A token traded for a legacy one (routes/legacy-exchange.ts) carries the legacy id as its family_id,
-- as do its rotations. revokeCredentialIds ends them with the legacy token (push devices, webhook
-- endpoints and sockets included); this trigger is the fallback for a write that bypasses it.
CREATE TRIGGER IF NOT EXISTS credentials_legacy_revoke_exchanged AFTER UPDATE OF revoked_at ON credentials
WHEN NEW.legacy = 1 AND NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL
BEGIN
  UPDATE credentials SET revoked_at = NEW.revoked_at WHERE family_id = NEW.id AND revoked_at IS NULL;
END;
