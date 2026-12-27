-- Conversations brought over from Twist by sync or the DM import took the time of the import as
-- their last activity, so old DMs sorted above live ones. Settle each from its newest message;
-- messages posted here carry their real time, so newer local activity stays.
UPDATE conversations
SET last_active_at = max(created_at, (SELECT max(m.posted_at) FROM conversation_messages m WHERE m.conversation_id = conversations.id))
WHERE id IN (SELECT local_id FROM import_id_map WHERE source = 'twist' AND kind = 'conversation')
  AND EXISTS (SELECT 1 FROM conversation_messages m WHERE m.conversation_id = conversations.id);
