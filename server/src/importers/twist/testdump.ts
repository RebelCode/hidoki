import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

type Row = Record<string, any>;

// A real 2x3 image: an avatar upload is decoded.
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWM4Y2z8H4QZMBgAr9ENJ2aYQqMAAAAASUVORK5CYII=', 'base64');

export type Dump = {
  workspace: Row;
  users: Row[];
  groups: Row[];
  channels: Row[];
  threads: Record<number, Row[]>;
  comments: Record<number, Row[]>;
  conversations: Row[];
  messages: Record<number, Row[]>;
  inbox: Row;
  files: Record<string, Row>;
  manifest: Row;
};

const thread = (t: Row): Row => ({
  title: 'Untitled', content: '', creator: 501, posted_ts: 1_700_000_000, last_updated_ts: 1_700_000_000, last_edited_ts: null,
  pinned: false, pinned_ts: null, closed: false, comment_count: 0, last_obj_index: -1, attachments: [], actions: [], recipients: [],
  groups: [], reactions: {}, direct_mentions: [], system_message: null, in_inbox: false, is_archived: false, starred: false,
  is_saved: false, muted_until_ts: null, workspace_id: 900, ...t,
});

const comment = (c: Row): Row => ({
  content: '', creator: 502, posted_ts: 1_700_000_100, last_edited_ts: null, deleted: false, deleted_by: null, attachments: [],
  recipients: [], groups: [], reactions: {}, direct_mentions: [], system_message: null, workspace_id: 900, ...c,
});

export function sampleDump(): Dump {
  return {
    workspace: { id: 900, name: 'Acme', creator: 501, created_ts: 1_600_000_000, default_channel: 700, avatar_urls: { s640: 'https://cdn.example.com/ws.png' } },
    users: [
      { id: 501, email: 'admin@example.com', name: 'Ada Admin', short_name: 'Ada', user_type: 'ADMIN', removed: false, bot: false, timezone: 'Europe/Paris', avatar_urls: { s640: 'https://cdn.example.com/ada.png' } },
      { id: 502, email: 'bob@example.com', name: 'Bob Builder', short_name: 'Bob', user_type: 'USER', removed: false, bot: false, timezone: 'UTC', profession: 'Builder' },
      { id: 503, email: 'gina@example.com', name: 'Gina Guest', short_name: 'Gina', user_type: 'GUEST', removed: true, bot: false, timezone: 'UTC' },
      { id: 504, email: 'bot@example.com', name: 'Deploy Bot', short_name: 'Deploy', user_type: 'USER', removed: false, bot: true, timezone: 'UTC' },
    ],
    groups: [{ id: 800, workspace_id: 900, name: 'Team', description: null, user_ids: [501, 502] }],
    channels: [
      { id: 700, workspace_id: 900, name: 'General', description: 'All hands', creator: 501, public: true, archived: false, color: 1, icon: 2, created_ts: 1_600_000_100, user_ids: [501, 502, 504], default_recipients: [502], default_groups: [], use_default_recipients: true, is_favorited: true },
      { id: 701, workspace_id: 900, name: 'Old', description: '', creator: 501, public: false, archived: true, color: 0, icon: 0, created_ts: 1_600_000_200, user_ids: [501, 503], default_recipients: [], default_groups: [], use_default_recipients: false, is_favorited: false },
    ],
    threads: {
      700: [
        thread({
          id: 1000, channel_id: 700, title: 'Launch plan', comment_count: 3, last_obj_index: 2, last_updated_ts: 1_700_000_300, in_inbox: true,
          content: 'Hi [Bob Builder](twist-mention://502), see https://twist.com/a/900/ch/700/t/1000/c/2000/ and [Team](twist-mention://800)',
          reactions: { '👍': [502, 503] }, direct_mentions: [502], recipients: [502],
          attachments: [
            { attachment_id: 'a1', url: 'https://files.example.com/a.png', url_type: 'image', upload_state: 'uploaded', underlying_type: 'image/png', file_name: 'a.png', title: 'a.png', image_width: 2, image_height: 3 },
            { attachment_id: 'a2', url: 'https://files.example.com/spec.pdf', url_type: 'file', upload_state: 'uploaded', underlying_type: 'application/pdf', file_name: 'spec.pdf', file_size: 1234, title: 'spec.pdf' },
            { attachment_id: 'a3', url: 'https://example.com/post', url_type: 'article', title: 'A post', description: 'About things', image: 'https://example.com/og.png' },
          ],
        }),
        thread({
          id: 1001, channel_id: 700, title: 'Build passed', creator: 504, content: 'Build #12 passed', posted_ts: 1_700_000_050, last_updated_ts: 1_700_000_050,
          system_message: { type: 'USER_MASK', mask_type: 'integration', poster: 'CI', avatar_url: 'https://example.com/ci.png', integration_id: 1, initiator: 504 },
        }),
      ],
      701: [thread({ id: 1002, channel_id: 701, title: 'Archived topic', content: 'Ping [Gina Guest](twist-mention://503) in twist-channel://700 about twist-thread://1000' })],
    },
    comments: {
      1000: [
        comment({ id: 2000, thread_id: 1000, channel_id: 700, obj_index: 0, content: 'First reply with banana', reactions: { '🎉': [501] } }),
        comment({ id: 2001, thread_id: 1000, channel_id: 700, obj_index: 1, content: '', deleted: true, deleted_by: 502 }),
        comment({ id: 2002, thread_id: 1000, channel_id: 700, obj_index: 2, creator: 501, posted_ts: 1_700_000_300, content: '', system_message: { type: 'THREAD_CLOSED', initiator: 501, initiator_id: 501, initiator_name: 'Ada Admin' } }),
      ],
      1001: [],
      1002: [],
    },
    conversations: [
      { id: 3000, workspace_id: 900, title: '', private: true, creator: 501, created_ts: 1_650_000_000, last_active_ts: 1_700_000_500, last_obj_index: 1, user_ids: [501, 502], archived: false, muted_until_ts: null },
    ],
    messages: {
      3000: [
        { id: 4000, conversation_id: 3000, workspace_id: 900, creator: 502, content: 'Hey [Ada Admin](twist-mention://501) mango', posted_ts: 1_700_000_400, obj_index: 0, deleted: false, attachments: [], reactions: { '😆': [501] }, direct_mentions: [501], system_message: null },
        { id: 4001, conversation_id: 3000, workspace_id: 900, creator: 501, content: 'See https://twist.com/a/900/msg/3000/m/4000/', posted_ts: 1_700_000_500, obj_index: 1, deleted: false, attachments: [], reactions: {}, direct_mentions: [], system_message: null },
      ],
    },
    inbox: {
      active: [{ id: 1000 }],
      archived: [],
      unreadThreads: [{ thread_id: 1000, channel_id: 700, obj_index: 2, direct_mention: false }],
      unreadConversations: [{ conversation_id: 3000, obj_index: 1, direct_mention: false }],
      userId: 501,
    },
    manifest: {
      version: 1, status: 'complete', sourceWorkspaceId: 900, exportedByUserId: 501, startedAt: new Date().toISOString(), since: null, incomplete: {},
      steps: Object.fromEntries(['workspace', 'users', 'groups', 'channels', 'inbox', 'threads', 'comments', 'conversations', 'messages', 'files'].map((s) => [s, { status: 'done' }])),
      files: { failures: {} },
    },
    files: {
      'https://files.example.com/a.png': { path: 'files/a.png', size: PNG.length, mime: 'image/png', fileName: 'a.png' },
      'https://cdn.example.com/ada.png': { path: 'files/ada.png', size: PNG.length, mime: 'image/png', fileName: null },
    },
  };
}

export function writeDump(dir: string, d: Dump): void {
  const w = (rel: string, data: unknown) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), JSON.stringify(data));
  };
  w('workspace.json', d.workspace);
  w('users.json', d.users);
  w('groups.json', d.groups);
  w('channels.json', d.channels);
  for (const [id, list] of Object.entries(d.threads)) w('threads/' + id + '.json', list);
  for (const [id, list] of Object.entries(d.comments)) w('comments/' + id + '.json', list);
  w('conversations.json', d.conversations);
  for (const [id, list] of Object.entries(d.messages)) w('messages/' + id + '.json', list);
  w('inbox.json', d.inbox);
  w('files/index.json', d.files);
  w('manifest.json', d.manifest);
  for (const entry of Object.values(d.files)) writeFileSync(path.join(dir, entry.path), PNG);
}
