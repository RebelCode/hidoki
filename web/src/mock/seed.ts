import type { Attachment, Channel, Comment, Conversation, Group, Message, Reactions, Thread, WorkspaceUser } from '../api/types.ts';

export interface MockDb {
  meId: number;
  workspace: { id: number; name: string; defaultChannelId: number; linkPreviews?: boolean; aiEnabled?: boolean };
  users: WorkspaceUser[];
  groups: Group[];
  channels: Channel[];
  threads: Thread[];
  comments: Comment[];
  conversations: Conversation[];
  messages: Message[];
  files: Map<string, string>;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const svgImage = (w: number, h: number, hue: number, label: string): string => {
  const bars = Array.from({ length: 8 }, (_, i) => {
    const bh = 30 + ((i * 37 + hue) % 120);
    return `<rect x="${40 + i * ((w - 80) / 8)}" y="${h - 40 - bh}" width="${(w - 80) / 8 - 12}" height="${bh}" rx="4" fill="hsl(${hue} 60% ${45 + i * 3}%)"/>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="hsl(${hue} 30% 96%)"/><text x="40" y="48" font-family="system-ui,sans-serif" font-size="22" fill="hsl(${hue} 40% 25%)">${label}</text>${bars}</svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
};

export function imageAttachment(name: string, hue: number, w = 960, h = 540): Attachment {
  return { url: svgImage(w, h, hue, name.replace(/\.\w+$/, '')), fileName: name, mime: 'image/svg+xml', size: 48_000 + hue * 97, width: w, height: h };
}

const mention = (u: WorkspaceUser) => `[${u.name}](mention://user/${u.id})`;

export function createSeed(opts: { empty?: boolean; now?: number } = {}): MockDb {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const rand = rng(7);
  const pick = <T,>(a: T[]): T => a[Math.floor(rand() * a.length)];
  const H = 3600;
  const D = 86400;

  const users: WorkspaceUser[] = [
    { id: 1, email: 'alex@example.com', name: 'Alex Morgan', shortName: 'Alex', role: 'ADMIN', profession: 'Founder', timezone: 'Europe/Lisbon' },
    { id: 2, email: 'priya@example.com', name: 'Priya Shah', shortName: 'Priya', role: 'USER', profession: 'Product', about: 'Owns the roadmap. Ask me about launch dates and priorities.', contact: 'Phone +91 98765 43210\nMastodon @priya@example.social', displayEmail: true, timezone: 'Asia/Kolkata', away: { type: 'vacation', from: now - 2 * D, to: now + 5 * D } },
    { id: 3, email: 'sam@example.com', name: 'Sam Okafor', shortName: 'Sam', role: 'USER', profession: 'Engineering', timezone: 'America/New_York' },
    { id: 4, email: 'lena@example.com', name: 'Lena Fischer', shortName: 'Lena', role: 'USER', profession: 'Support', timezone: 'Europe/Berlin' },
    { id: 5, email: 'mateo@example.com', name: 'Mateo Ruiz', shortName: 'Mateo', role: 'USER', profession: 'Design' },
    { id: 6, email: 'hana@example.com', name: 'Hana Sato', shortName: 'Hana', role: 'GUEST', profession: 'Contractor' },
    { id: 7, email: 'deploys@example.com', name: 'Deploy Bot', shortName: 'Deploy Bot', role: 'USER', bot: true },
  ];
  const [me, priya, sam, lena, mateo, hana] = users;
  const ws = { id: 1, name: 'Acme', defaultChannelId: 1 };
  const groups: Group[] = [
    { id: 1, workspaceId: 1, name: 'Engineering', description: 'Everyone who ships code', userIds: [1, 3, 6] },
    { id: 2, workspaceId: 1, name: 'Support', userIds: [2, 4] },
  ];
  const ch = (id: number, name: string, description: string, extra: Partial<Channel> = {}): Channel => ({
    id, workspaceId: 1, name, description, public: true, archived: false, isMember: true, favorited: false, createdAt: now - 400 * D, creator: 1, memberIds: [1, 2, 3, 4, 5], ...extra,
  });
  const channels: Channel[] = [
    ch(1, 'General', 'Company-wide announcements', { color: 0, memberIds: [1, 2, 3, 4, 5, 6, 7, ...Array.from({ length: 20 }, (_, i) => 100 + i)] }),
    ch(2, 'Engineering', 'Architecture, reviews and incidents', { favorited: true, color: 1, symbol: { kind: 'icon', name: 'bug' }, memberIds: [1, 3, 6] }),
    ch(3, 'Product', 'Roadmap and specs', { favorited: true, color: 2, symbol: { kind: 'icon', name: 'sparkle' }, memberIds: [1, 2, 3, 5], useDefaultRecipients: true, defaultRecipients: [1, 2, 3], defaultGroups: [2] }),
    ch(4, 'Support', 'Customer escalations and docs', { color: 11 }),
    ch(5, 'Marketing', 'Campaigns, launches and the blog'),
    ch(6, 'Releases', 'Release notes and deploy log', { color: 5, alerts: true }),
    ch(7, 'Design', 'Design reviews and assets', { public: false, color: 7, symbol: { kind: 'icon', name: 'pencil' }, memberIds: [1, 5] }),
    ch(8, 'Watercooler', 'Off-topic and weekend plans', { symbol: { kind: 'emoji', emoji: '☕' } }),
    ch(9, 'Partnerships', 'Agencies, resellers and integrations', { isMember: false, memberIds: [2, 3] }),
    ch(10, 'Hiring', 'Open roles and interview loops', { isMember: false, memberIds: [2] }),
    ch(11, 'Events 2025', 'Conference planning', { isMember: false, archived: true, memberIds: [2, 4] }),
  ];

  const db: MockDb = { meId: 1, workspace: ws, users, groups, channels, threads: [], comments: [], conversations: [], messages: [], files: new Map() };
  if (opts.empty) return db;

  let threadId = 100;
  let commentId = 5000;
  const addThread = (p: {
    channelId: number; creator: WorkspaceUser; title: string; content: string; ago: number; comments?: [WorkspaceUser, string, number, Attachment[]?][];
    inbox?: boolean; done?: boolean; readUpTo?: number | 'all'; pinned?: boolean; closed?: boolean; starred?: boolean; reactions?: Reactions; attachments?: Attachment[];
  }) => {
    const id = ++threadId;
    const postedAt = now - p.ago;
    const cs = (p.comments ?? []).map(([u, content, ago, attachments], i): Comment => ({
      id: ++commentId, threadId: id, channelId: p.channelId, workspaceId: 1, creator: u.id, content, postedAt: now - ago, objIndex: i + 1,
      attachments: attachments ?? [], reactions: i % 4 === 1 ? { '👍': [p.creator.id] } : {},
    }));
    db.comments.push(...cs);
    const last = cs.at(-1);
    const lastObjIndex = cs.length;
    db.threads.push({
      id, workspaceId: 1, channelId: p.channelId, creator: p.creator.id, title: p.title, content: p.content, postedAt,
      lastUpdatedAt: last ? last.postedAt : postedAt, pinned: !!p.pinned, closed: !!p.closed, commentCount: cs.length, lastObjIndex,
      attachments: p.attachments ?? [], reactions: p.reactions ?? {}, participants: [...new Set([p.creator.id, ...cs.flatMap((c) => (c.creator === null ? [] : [c.creator]))])],
      lastReadObjIndex: p.readUpTo === 'all' || p.readUpTo === undefined ? lastObjIndex : p.readUpTo,
      inInbox: !!p.inbox || !!p.done, done: !!p.done, starred: !!p.starred,
      snippet: last ? last.content : p.content, snippetCreator: last ? last.creator ?? undefined : p.creator.id,
    });
  };

  const longParas = [
    'The short version: the import worker is CPU-bound on JSON parsing, not on the database. Batching writes moved us from 40 to 55 rows per second, which is nowhere near the 600 we need for a large workspace to finish inside a lunch break.',
    'I profiled a 2 GB export locally. About 70% of wall time is in the parse-and-normalise step, 20% in attachment hashing and the rest in SQLite. Streaming the parse and hashing in a worker pool should get us most of the way.',
    'One thing to keep in mind is that customers will run this on small VPS boxes with one or two cores. Whatever we do has to degrade gracefully there and keep the app responsive while it runs.',
    'I would rather ship a slower importer that never blocks the UI than a fast one that freezes everyone out for twenty minutes. We can tune throughput afterwards with real numbers from early adopters.',
  ];
  const codeSnippet = '```ts\nexport async function importBatch(rows: Row[], db: Database) {\n  const insert = db.prepare(\'INSERT INTO comments (id, thread_id, content) VALUES (?, ?, ?)\');\n  db.exec(\'BEGIN\');\n  for (const row of rows) insert.run(row.id, row.threadId, row.content);\n  db.exec(\'COMMIT\');\n}\n```';

  const longComments: [WorkspaceUser, string, number, Attachment[]?][] = [];
  const people = [priya, sam, lena, mateo, me, hana];
  for (let i = 0; i < 36; i++) {
    const u = people[i % people.length];
    const ago = 6 * D - i * 3.6 * H;
    let content = longParas[i % longParas.length];
    if (i === 3) content = 'Here is the batching change I tried:\n\n' + codeSnippet + '\n\nIt helps, but the parse step still dominates.';
    if (i === 7) content = `${mention(sam)} can you share the flame graph? I'd like to see where the hashing time goes.`;
    if (i === 8) content = 'Attached. The wide plateau on the right is `sha256` over attachment buffers.';
    if (i === 12) content = '- [x] Stream the parser\n- [x] Hash in a worker pool\n- [ ] Resume from the last committed batch\n- [ ] Progress events over the socket';
    if (i === 15) content = `Quick summary for ${mention(me)}:\n\n1. Throughput is now ~480 rows/s on a 2-core box.\n2. UI stays responsive, p95 API latency +12 ms during import.\n3. Resume works after a kill -9 mid-batch.\n\n> We still need to decide whether attachments import in the same pass or a second one.`;
    if (i === 20) content = 'Second pass, I think. People want to start using the threads as soon as possible, and attachments can trickle in.';
    if (i === 28) content = 'Sounds good. I will write it up in the docs so the import page explains why images appear a bit later than text.';
    longComments.push([u, content, ago, i === 8 ? [imageAttachment('flame-graph.png', 18, 1200, 560)] : undefined]);
  }

  addThread({ channelId: 2, creator: sam, title: 'Import performance: getting large workspaces in under an hour', ago: 7 * D,
    content: `We tested the importer against a workspace with ~20k comments and 60k messages. It took a little over six hours. That's too long for a migration window.\n\nThis thread collects what we've learned and the plan. ${mention(priya)} ${mention(me)} please weigh in on the trade-offs below.\n\n## What we measured\n\n| Step | Share of time |\n| --- | --- |\n| Parse + normalise | 70% |\n| Attachment hashing | 20% |\n| SQLite writes | 10% |\n\nFull profile is attached.`,
    comments: longComments, inbox: true, readUpTo: 30, starred: true, reactions: { '👀': [2, 4], '🚀': [5] }, attachments: [imageAttachment('profile-summary.png', 210)] });

  addThread({ channelId: 2, creator: sam, title: 'Retire the legacy importer', ago: 12 * D, content: 'The new importer covers every case the old one did. Closing this once the last customer migrates.',
    comments: [[priya, 'Last customer moved over on Monday.', 11 * D]], closed: true, readUpTo: 'all' });

  addThread({ channelId: 3, creator: priya, title: 'Q3 roadmap draft: notifications, search and the mobile app', ago: 2 * D,
    content: `Draft roadmap is below. The big bets are better notification control and a faster search.\n\n**Notifications**: per-channel defaults, snooze, and a weekly digest for guests.\n\n**Search**: filters by person, channel and date; results open at the exact comment.\n\nComments by Friday please. ${'[Engineering](mention://group/1)'}`,
    comments: [[sam, 'Search filters are mostly server work. I can scope them this week.', 2 * D - 3 * H], [mateo, 'I can mock the notification settings page tomorrow.', 2 * D - 2 * H], [mateo, 'First pass is up: https://docs.acme.com/design/notification-settings', 30 * H], [lena, 'Support would love the digest. Guests keep asking how to catch up after a week off.', 20 * H], [priya, `Thanks all. ${mention(me)} can you confirm the mobile app slot?`, 2 * H]],
    inbox: true, readUpTo: 2, pinned: true });

  addThread({ channelId: 4, creator: lena, title: 'Customer cannot upload files larger than 20 MB', ago: 5 * H,
    content: `Acme Corp reports uploads failing at around 20 MB with a generic error. Their admin says the limit is set to 50 MB.\n\nSteps: open any thread, attach a 25 MB PDF, watch it fail at ~80%.`,
    comments: [[sam, 'That smells like the reverse proxy body limit, not ours. Which proxy are they on?', 4 * H], [lena, 'nginx, default config as far as they know.', 3 * H], [sam, 'Then it is `client_max_body_size`. I will add it to the self-hosting docs.', 25 * 60]],
    inbox: true, readUpTo: 1 });

  addThread({ channelId: 6, creator: users[6], title: 'Deployed v1.4.2 to production', ago: 3 * H,
    content: 'Release **v1.4.2** is live.\n\n- Fix: mention autocomplete skipped removed users\n- Fix: day separators used the server time zone\n- Perf: inbox query 3x faster on large workspaces',
    readUpTo: -1, reactions: { '🎉': [2, 3, 5] } });

  // Releases is an alerts channel: the bot's posts stay out of the Inbox and show on the Alerts page.
  addThread({ channelId: 6, creator: users[6], title: 'Uptime check: api.acme.dev is back up', ago: 9 * H,
    content: 'api.acme.dev answered again after 4 minutes down. No action needed.', readUpTo: -1 });

  addThread({ channelId: 7, creator: mateo, title: 'New sidebar and thread list mockups', ago: 26 * H,
    content: 'First pass at the new sidebar. Denser rows, the unread dot moves left, and favourites get their own section.',
    attachments: [imageAttachment('sidebar-v3.png', 265), imageAttachment('thread-list-v3.png', 300, 800, 600)],
    comments: [[priya, 'Love the density. Can the comment count sit next to the time instead of under it?', 24 * H], [mateo, 'Yes, updated below.', 22 * H, [imageAttachment('thread-list-v3b.png', 320, 800, 600)]]],
    inbox: true, readUpTo: 'all' });

  addThread({ channelId: 1, creator: me, title: 'Office closed on Friday', ago: 3 * D,
    content: 'Friday is a company holiday. Enjoy the long weekend.', inbox: true, done: true,
    comments: [[priya, '🎉', 3 * D - H], [hana, 'Does this apply to contractors too?', 3 * D - 50 * 60], [me, 'It does, take the day.', 3 * D - 40 * 60]] });

  addThread({ channelId: 5, creator: priya, title: 'Launch post: final review', ago: 4 * D,
    content: 'The launch post is ready for a last read. Focus on the opening and the screenshots.', inbox: true, done: true,
    comments: [[mateo, 'Screenshots updated with the new dark theme.', 4 * D - 2 * H]] });

  addThread({ channelId: 2, creator: hana, title: 'Proposal: move background jobs to a single queue table', ago: 9 * D,
    content: 'We have three job tables today. A single `jobs` table with a `kind` column would simplify retries and the admin view.',
    comments: [[sam, 'Agree. Retries are duplicated three times right now.', 9 * D - 5 * H], [me, 'Fine by me if migrations stay reversible.', 8 * D]], inbox: true, done: true });

  addThread({ channelId: 8, creator: mateo, title: 'Weekend photos', ago: 30 * H, content: 'Hiked up the ridge on Saturday. Clear skies all the way.',
    attachments: [imageAttachment('ridge.jpg', 140, 1024, 768)], reactions: { '😍': [2, 4], '🔥': [3] }, comments: [[lena, 'Gorgeous!', 28 * H]] });

  const standup: [WorkspaceUser, string, number][] = Array.from({ length: 260 }, (_, i) => [people[i % people.length], `Day ${i + 1}: ${pick(['shipped the fix', 'reviewed two PRs', 'paired on the importer', 'triaged support', 'wrote docs'])}.`, 30 * D - i * 2.5 * H]);
  addThread({ channelId: 2, creator: sam, title: 'Daily standup log', ago: 31 * D, content: 'One line a day: what you shipped and what is blocking you.', comments: standup, inbox: true, readUpTo: 120 });

  const titles = [
    'Weekly support summary', 'Docs: self-hosting with Docker Compose', 'Retro notes from the last sprint', 'Pricing page experiment results',
    'Flaky test in the realtime suite', 'Accessibility audit findings', 'Newsletter schedule for next month', 'Onboarding checklist for new hires',
    'Database backup restore drill', 'Partner agency intro call notes', 'Feedback from beta testers', 'Rate limits for the public API',
    'Dark mode contrast issues', 'Holiday coverage rota', 'Release checklist v1.5', 'Error budget for Q3',
  ];
  titles.forEach((title, i) => {
    const channelId = [4, 2, 3, 5, 2, 7, 5, 1, 2, 3, 3, 2, 7, 4, 6, 2][i];
    const creator = pick(people.filter((p) => p.id !== 1));
    const n = Math.floor(rand() * 6);
    const ago = (i + 2) * 11 * H;
    const comments: [WorkspaceUser, string, number][] = Array.from({ length: n }, (_, j) => [pick(people), pick([
      'Makes sense to me.', 'I can take this one.', 'Added notes to the doc.', 'Can we revisit this next week?',
      'Here is the link to the dashboard: https://example.com/dashboard', 'Done, see the updated checklist.',
    ]), ago - (j + 1) * 40 * 60]);
    addThread({ channelId, creator, title, content: `Notes and next steps for **${title.toLowerCase()}**. Reply here with anything I missed.`, ago, comments,
      inbox: i < 6, done: i >= 6 && i < 9, readUpTo: i % 3 === 0 ? 0 : 'all', pinned: i === 1 });
  });


  const sysComment = (threadId: number, channelId: number, objIndex: number, ago: number, type: string, extra: Record<string, unknown> = {}, by: WorkspaceUser = me): Comment => ({
    id: ++commentId, threadId, channelId, workspaceId: 1, creator: by.id, content: '', postedAt: now - ago, objIndex, attachments: [], reactions: {},
    systemMessage: { type, initiatorId: by.id, initiatorName: by.name, ...extra },
  });
  const pdf = { url: 'data:application/pdf;base64,JVBERi0xLjQKMSAwIG9iajw8L1R5cGUvQ2F0YWxvZy9QYWdlcyAyIDAgUj4+ZW5kb2JqCjIgMCBvYmo8PC9UeXBlL1BhZ2VzL0tpZHNbMyAwIFJdL0NvdW50IDE+PmVuZG9iagozIDAgb2JqPDwvVHlwZS9QYWdlL1BhcmVudCAyIDAgUi9NZWRpYUJveFswIDAgMzAwIDE0MF0+PmVuZG9iagp0cmFpbGVyPDwvUm9vdCAxIDAgUj4+CiUlRU9G', fileName: 'pricing-proposal.pdf', mime: 'application/pdf', size: 1_480_000 };
  const zip: Attachment = { url: 'https://example.com/files/export.zip', fileName: 'workspace-export.zip', mime: 'application/zip', size: 4_240_000 };

  addThread({ channelId: 3, creator: me, title: 'Plans page review', ago: 3 * H,
    content: `${mention(priya)} here's what I'm thinking for the plans page, basically reworking the hero a bit to add more trust signals before the plans.\n\nThis is not on the site yet while we look it over. ${mention(me)} is the owner, so ping ${mention(sam)} for anything technical.`,
    attachments: [imageAttachment('plans-hero.png', 345, 1100, 560), pdf, zip, imageAttachment('plans-compare.png', 200, 900, 600)],
    reactions: { '👍': [2, 3], '🎉': [4] },
    comments: [
      [priya, `Looks good. ${mention(me)} can we show the yearly price first?`, 170 * 60],
      [sam, 'Yearly first works, I will update the toggle default.', 150 * 60, [imageAttachment('toggle-default.png', 120, 700, 400)]],
      [lena, 'Support would like a link to the refund policy under the plans.', 120 * 60],
      [mateo, 'Mocking that now.', 100 * 60],
      [priya, 'Great, thanks all.', 90 * 60],
    ], inbox: true, readUpTo: 2, starred: false });
  const showcase = db.threads[db.threads.length - 1];
  const sc = db.comments.filter((c) => c.threadId === showcase.id);
  sc[0].recipients = [1, 3];
  sc[1].reactions = { '🚀': [1, 2, 4], '👍': [2] };
  sc[2].mask = { name: 'Zendesk' };
  const upload = db.threads.find((t) => t.title.startsWith('Customer cannot upload'));
  if (upload) sc[4].content += `\n\n[#Product](/w/1/ch/3)\n\n[${upload.title}](/w/1/ch/4/t/${upload.id})`;
  const tomb: Comment = { id: ++commentId, threadId: showcase.id, channelId: 3, workspaceId: 1, creator: lena.id, content: 'Oops wrong thread', postedAt: now - 110 * 60, objIndex: 6, attachments: [], reactions: {}, deleted: true };
  const sysRows = [
    sysComment(showcase.id, 3, 7, 80 * 60, 'THREAD_TITLE_UPDATED', { oldTitle: 'Plans page', newTitle: 'Plans page review' }),
    sysComment(showcase.id, 3, 8, 70 * 60, 'THREAD_PINNED', { channelId: 3, channelName: 'Product' }, priya),
    sysComment(showcase.id, 3, 9, 60 * 60, 'THREAD_MOVED', { channelId: 3, channelName: 'Product' }, sam),
  ];
  db.comments.push(tomb, ...sysRows);
  Object.assign(showcase, { lastObjIndex: 9, commentCount: 8, pinned: false });

  addThread({ channelId: 6, creator: priya, title: 'Black Friday offer: wording and dates', ago: 6 * D,
    content: 'Proposal: 30% off for 48 hours starting Friday 00:00 CET, annual plans only. Copy and dates below.',
    comments: [[sam, 'Dates are fine for engineering.', 6 * D - 3 * H], [me, 'Approved. Closing this one.', 5 * D]], inbox: true, done: true });
  const closed = db.threads[db.threads.length - 1];
  const concl: Comment = { id: ++commentId, threadId: closed.id, channelId: 6, workspaceId: 1, creator: me.id, content: 'Decision: 30% off, annual plans only, Friday 00:00 to Sunday 00:00 CET.', postedAt: now - 5 * D + 60, objIndex: 3, attachments: [], reactions: {}, conclusion: true };
  db.comments.push(concl, sysComment(closed.id, 6, 4, 5 * D - 120, 'THREAD_CLOSED'));
  Object.assign(closed, { closed: true, lastObjIndex: 4, commentCount: 4 });

  addThread({ channelId: 9, creator: sam, title: 'Reseller programme: first draft', ago: 2 * D, content: 'Rough terms for agencies that resell Hidoki seats. Margin, support split and branding.',
    comments: [[priya, 'Margin looks right to me.', 2 * D - H]], inbox: false });
  addThread({ channelId: 11, creator: priya, title: 'Booth layout for the conference', ago: 40 * D, content: 'Floor plan attached. Two demo stations and a meeting corner.',
    attachments: [imageAttachment('booth-layout.png', 30, 1000, 600)], comments: [[mateo, 'Banner sizes are in the brief.', 40 * D - 3 * H], [sam, 'Shipping the swag boxes next week.', 39 * D]], inbox: false });
  for (const id of [9, 11]) {
    for (const t of db.threads.filter((x) => x.channelId === id)) t.lastReadObjIndex = t.lastObjIndex;
  }

  let convId = 300;
  let messageId = 90000;
  const addConversation = (userIds: number[], title: string | null, msgs: [number, string, number][], readUpTo?: number) => {
    const id = ++convId;
    const items = msgs.map(([creator, content, ago], i): Message => ({
      id: ++messageId, conversationId: id, workspaceId: 1, creator, content, postedAt: now - ago, objIndex: i + 1, attachments: [], reactions: {},
    }));
    db.messages.push(...items);
    const last = items.at(-1)!;
    db.conversations.push({ id, workspaceId: 1, title, userIds, lastActiveAt: last.postedAt, lastObjIndex: items.length, lastReadObjIndex: readUpTo ?? items.length, snippet: last.content, snippetCreator: last.creator });
  };
  const dm: [number, string, number][] = [];
  const lines = ['Morning! Got a minute later today?', 'Sure, after 2pm works.', 'Great. It is about the roadmap slot for mobile.', 'I saw. I think we can fit it if search slips a week.', 'That works for me.', 'Can you send me the latest numbers?', 'Here you go: https://example.com/report', 'Thanks!'];
  for (let i = 0; i < 26; i++) dm.push([i % 2 ? 1 : 2, lines[i % lines.length], 3 * D - i * 2.8 * H]);
  addConversation([1, 2], null, dm, 23);
  addConversation([1, 3], null, [[3, 'Pushed the importer branch, would love a review.', 5 * H], [1, 'On it after lunch.', 4 * H], [3, `${mention(me)} the flame graph is in the Engineering thread.`, 50 * 60]], 2);
  addConversation([1, 2, 4, 5], 'Launch crew', [[5, 'Banner is ready for review.', 2 * D], [2, 'Looks great.', 2 * D - H], [4, 'Support macros are updated for the launch.', 26 * H], [1, 'Thanks everyone 🙌', 25 * H]]);
  addConversation([1, 6], null, [[6, 'Invoice for October is in your email.', 6 * D], [1, 'Got it, thanks Hana.', 6 * D - H]]);
  const launch = db.conversations.find((c) => c.title === 'Launch crew')!;
  const extra = (creator: number, content: string, ago: number, more: Partial<Message> = {}): void => {
    const objIndex = launch.lastObjIndex + 1;
    db.messages.push({ id: ++messageId, conversationId: launch.id, workspaceId: 1, creator, content, postedAt: now - ago, objIndex, attachments: [], reactions: {}, ...more });
    launch.lastObjIndex = objIndex;
    launch.lastActiveAt = now - ago;
  };
  launch.userIds = [...launch.userIds, 3];
  extra(1, '', 20 * H, { systemMessage: { type: 'USER_ADDED', initiatorId: 1, initiatorName: 'Alex Morgan', userId: 3, userName: 'Sam Okafor' } });
  extra(5, 'This one will be deleted.', 19 * H, { deleted: true });
  extra(2, 'Draft of the announcement is in the doc.', 2 * H);
  launch.lastReadObjIndex = 4;
  launch.snippet = 'Draft of the announcement is in the doc.';
  launch.snippetCreator = 2;
  addConversation([1], null, [[1, 'Renew the domain before Friday.', 2 * D], [1, 'Ask Priya about the pricing page copy.', 2 * D - H]]);
  addConversation([1, 2, 3, 4, 5, 6], null, [[2, 'Quarterly planning is on Thursday.', 4 * D], [3, 'I will bring the roadmap draft.', 4 * D - H], [6, 'Agenda attached to the invite.', 3 * D]]);
  addConversation([1, 3, 5], 'Old offsite', [[3, 'Photos are up in the shared drive.', 30 * D], [5, 'Great trip.', 30 * D - H]]);
  db.conversations.at(-1)!.archived = true;
  return db;
}
