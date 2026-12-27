// What erasing a deleted post leaves in each column that held its words, or the name and picture an
// integration posted it under (mask). The row itself stays, with
// its number, author and dates, so read positions, sync and import matching keep working. A system
// message keeps what kind of line it is and whether it was written here (native), which the clients
// draw it by and Twist sync skips it by. Everything else in it (titles, links, names) goes, so a field
// added to one later goes too.
const SYSTEM = `CASE WHEN json_valid(system_message) THEN json_patch('{}', json_object(
  'type', json_extract(system_message, '$.type'),
  'native', CASE WHEN json_extract(system_message, '$.native') = 1 THEN json('true') END)) END`;
const POST = { content: "''", attachments: "'[]'", parts: 'NULL', link_preview: 'NULL', system_message: SYSTEM, mask: 'NULL' };

export const ERASED_COLUMNS = {
  threads: { title: "''", ...POST, actions: "'[]'" },
  comments: POST,
  conversation_messages: POST,
} satisfies Record<string, Record<string, string>>;
