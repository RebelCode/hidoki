CREATE TABLE file_refs (
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  target_type TEXT NOT NULL CHECK (target_type IN ('thread', 'comment', 'message', 'workspace')),
  target_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (file_id, target_type, target_id)
);
CREATE INDEX file_refs_target ON file_refs(target_type, target_id);
