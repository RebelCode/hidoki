-- Pictures an integration's posts from Twist show for their poster, still on files.twist.com. The file
-- copier (sync/twist/files.ts) stores each one once and points every post from Twist that shows it at the
-- copy; the row goes when that's done. One it gave up on stays, with gave_up_at, so that the next posts
-- with the same picture don't ask Twist for it again and again.
CREATE TABLE IF NOT EXISTS twist_mask_pictures (
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER,
  last_error TEXT,
  gave_up_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, url)
) WITHOUT ROWID;

-- The posts already here.
INSERT OR IGNORE INTO twist_mask_pictures (workspace_id, url, next_at, created_at)
SELECT DISTINCT workspace_id, url, unixepoch(), unixepoch() FROM (
  SELECT 'thread' AS kind, id, workspace_id, CASE WHEN json_valid(mask) THEN json_extract(mask, '$.avatarUrl') END AS url FROM threads WHERE mask IS NOT NULL AND deleted = 0
  UNION ALL
  SELECT 'comment', id, workspace_id, CASE WHEN json_valid(mask) THEN json_extract(mask, '$.avatarUrl') END FROM comments WHERE mask IS NOT NULL AND deleted = 0
  UNION ALL
  SELECT 'message', id, workspace_id, CASE WHEN json_valid(mask) THEN json_extract(mask, '$.avatarUrl') END FROM conversation_messages WHERE mask IS NOT NULL AND deleted = 0
) p
WHERE substr(url, 1, 24) = 'https://files.twist.com/'
  AND EXISTS (SELECT 1 FROM import_id_map m WHERE m.source = 'twist' AND m.kind = p.kind AND m.local_id = p.id
    AND m.workspace_id = p.workspace_id AND coalesce(m.origin, 'twist') = 'twist');
