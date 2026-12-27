import { describe, expect, it } from 'vitest';
import type { ImportJob } from '../../api/types.ts';
import { notListedTexts } from './Import.tsx';

const job = (progress: ImportJob['progress']): ImportJob => ({ id: 1, workspaceId: 1, status: 'done', progress, error: null, createdAt: 0, finishedAt: null });

describe('notListedTexts', () => {
  it('says how many threads and conversations Twist no longer lists', () => {
    expect(notListedTexts(job({ notListed: { threads: 1200, conversations: 1 } }))).toEqual([
      "1,200 threads imported earlier aren't in the list Twist gives this account now. They're still here.",
      "1 conversation imported earlier isn't in the list Twist gives this account now. It's still here.",
    ]);
  });

  it('says nothing when everything is listed, or for a job from before it was counted', () => {
    expect(notListedTexts(job({ notListed: { threads: 0, conversations: 0 } }))).toEqual([]);
    expect(notListedTexts(job({}))).toEqual([]);
  });
});
