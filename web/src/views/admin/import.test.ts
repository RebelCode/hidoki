import { describe, expect, it } from 'vitest';
import type { ImportJob } from '../../api/types.ts';
import { dmSummary, importCounts, importStations, importStatusText } from './Import.tsx';

const job = (p: Partial<ImportJob>): ImportJob => ({ id: 1, workspaceId: 1, status: 'running', progress: {}, error: null, createdAt: 0, finishedAt: null, ...p });

describe('importStatusText', () => {
  it('describes each phase with counts', () => {
    expect(importStatusText(job({ progress: { phase: 'export', step: 'comments', done: 1200, total: 4521 } }))).toBe('Step 1 of 2: reading comments from Twist (1,200 of 4,521)');
    expect(importStatusText(job({ progress: { phase: 'load', step: 'threads', done: 10, total: 20 } }))).toBe('Step 2 of 2: adding threads to this workspace (10 of 20)');
    expect(importStatusText(job({ progress: { phase: 'export' } }))).toBe('Step 1 of 2: reading your workspace from Twist');
  });

  it('covers queued, done and failed jobs', () => {
    expect(importStatusText(job({ status: 'queued' }))).toBe('Waiting to start…');
    expect(importStatusText(job({ status: 'done' }))).toBe('Import finished.');
    expect(importStatusText(job({ status: 'failed', error: 'x' }))).toBe('The import stopped.');
  });

  it('passes unknown steps through', () => {
    expect(importStatusText(job({ progress: { phase: 'load', step: 'tombstones' } }))).toBe('Step 2 of 2: adding tombstones to this workspace');
  });
});

describe('importCounts', () => {
  it('reads applied counts from the loader and attachment totals', () => {
    const rows = importCounts(job({
      status: 'done',
      progress: {
        phase: 'done',
        counts: { threads: { source: 10, applied: 9, deleted: 0, skipped: 1 }, messages: { source: 5, applied: 5, deleted: 0, skipped: 0 } },
        attachments: { local: 3, remote: 2 },
      },
    }));
    expect(rows).toEqual([
      { label: 'Threads', value: 9 },
      { label: 'Messages', value: 5 },
      { label: 'Attachments copied', value: 3 },
      { label: 'Attachments left as links', value: 2 },
    ]);
  });

  it('accepts plain numbers and hides a zero remote count', () => {
    const rows = importCounts(job({ status: 'done', progress: { counts: { users: 4, attachmentsLocal: 0, attachmentsRemote: 0 } } }));
    expect(rows).toEqual([{ label: 'People', value: 4 }, { label: 'Attachments copied', value: 0 }]);
  });

  it('labels an incomplete import', () => {
    expect(importStatusText(job({ status: 'incomplete' }))).toBe('Import finished, but some of it is missing.');
  });
});

describe('member DM imports', () => {
  it('summarises applied conversations and messages', () => {
    const j = job({ status: 'done', progress: { scope: 'conversations', counts: { conversations: { source: 3, applied: 3, deleted: 0, skipped: 0 }, messages: { source: 1200, applied: 1180, deleted: 0, skipped: 20 } } } });
    expect(dmSummary(j)).toBe('3 conversations, 1,180 messages imported.');
  });

  it('reports export progress in conversations', () => {
    expect(importStatusText(job({ progress: { scope: 'conversations', phase: 'export', step: 'messages', done: 2, total: 9 } }))).toBe('Step 1 of 2: reading your direct messages from Twist (2 of 9 conversations)');
  });

  it('names the threads and comments of private channels while reading them', () => {
    expect(importStatusText(job({ progress: { scope: 'conversations', phase: 'export', step: 'comments', done: 3, total: 8 } }))).toBe('Step 1 of 2: reading comments from Twist (3 of 8)');
  });
});

describe('importStations', () => {
  it('follows the order each pass runs its steps', () => {
    expect(importStations(job({ progress: { phase: 'export', step: 'groups' } }))).toEqual({ stations: ['People', 'Channels', 'Messages', 'Files'], current: 0 });
    expect(importStations(job({ progress: { phase: 'export', step: 'comments' } }))?.current).toBe(1);
    expect(importStations(job({ progress: { phase: 'load', step: 'files' } }))).toEqual({ stations: ['Files', 'People', 'Channels', 'Messages', 'Finishing'], current: 0 });
    expect(importStations(job({ progress: { phase: 'load', step: 'conversations' } }))?.current).toBe(3);
    expect(importStations(job({ progress: { phase: 'load', step: 'search' } }))?.current).toBe(4);
  });

  it('shows no line before the first step, for unknown steps, for a messages-only import or once finished', () => {
    expect(importStations(job({ progress: { phase: 'export' } }))).toBeNull();
    expect(importStations(job({ progress: { phase: 'export', step: 'mystery' } }))).toBeNull();
    expect(importStations(job({ progress: { scope: 'conversations', phase: 'export', step: 'messages' } }))).toBeNull();
    expect(importStations(job({ status: 'done', progress: { phase: 'done', step: 'search' } }))).toBeNull();
  });
});
