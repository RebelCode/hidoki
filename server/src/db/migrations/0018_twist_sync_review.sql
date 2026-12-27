ALTER TABLE twist_oauth_states ADD COLUMN generation INTEGER;
ALTER TABLE twist_oauth_states ADD COLUMN client_id TEXT;
ALTER TABLE twist_sends ADD COLUMN remote TEXT;
ALTER TABLE twist_sends ADD COLUMN candidate_info TEXT NOT NULL DEFAULT '{}';
ALTER TABLE twist_sync ADD COLUMN reconcile_cursor TEXT NOT NULL DEFAULT '{}';
ALTER TABLE twist_sync ADD COLUMN hooks_cleanup TEXT;
