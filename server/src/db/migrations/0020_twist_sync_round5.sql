ALTER TABLE twist_sync ADD COLUMN hooks_url TEXT;

UPDATE import_id_map SET remote_index = (SELECT x.obj_index - 1 FROM comments x WHERE x.id = import_id_map.local_id)
WHERE source = 'twist' AND kind = 'comment' AND remote_index IS NULL AND origin IS NULL;

UPDATE import_id_map SET remote_index = (SELECT x.obj_index FROM conversation_messages x WHERE x.id = import_id_map.local_id)
WHERE source = 'twist' AND kind = 'message' AND remote_index IS NULL AND origin IS NULL;
