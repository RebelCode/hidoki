import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Approval } from '../api/types.ts';
import { approvalPreview } from '../views/approvals.ts';
import { PublishedText } from './ApprovalCard.tsx';

const approval = (operationId: string, body: Record<string, unknown> | null): Pick<Approval, 'kind' | 'command'> => ({
  kind: 'gated',
  command: { operationId, method: 'POST', params: { id: 3 }, query: null, body, target: { type: 'thread', id: 3, channelId: 2 } },
});
const names = { channel: (id: number | null) => '#dev-' + id, user: (id: number) => 'user ' + id };

describe('approval cards for GitHub and Notion', () => {
  it('shows the repository, title, source comment and the whole issue body an approver is publishing', () => {
    const body = 'Steps:\n1. Open /login\n<script>alert(1)</script>';
    const p = approvalPreview(approval('createThreadGithubIssue', { repo: 'acme/web', title: 'Sign in broken', body, commentId: 41 }), names);
    expect(p).toEqual({
      kind: 'action', text: 'Create a GitHub issue in acme/web from this thread',
      details: ['Title: Sign in broken', 'From comment 41 in this thread'], body,
    });
    const html = renderToStaticMarkup(createElement(PublishedText, { text: body }));
    expect(html).toContain('Steps:\n1. Open /login');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('starts a long body with an excerpt and keeps the full text behind the toggle', () => {
    const long = 'a'.repeat(700) + 'THE END';
    const html = renderToStaticMarkup(createElement(PublishedText, { text: long }));
    expect(html).toContain('<details');
    expect(html).toContain('Show the whole description');
    expect(html).toContain('THE END');
    expect(renderToStaticMarkup(createElement(PublishedText, { text: '' }))).toContain('No description');
  });

  it('says where a Notion save goes and what it writes', () => {
    const p = approvalPreview(approval('saveThreadToNotion', null), names);
    expect(p).toMatchObject({ kind: 'action', text: 'Save notes on this thread to Notion' });
    expect(p.kind === 'action' && p.details[0]).toBe('Goes to the Notion page or database set for #dev-2');
  });
});

describe('approval cards for posts stored elsewhere', () => {
  it('shows the title and text a template, recurring thread or scheduled post would post', () => {
    for (const operationId of ['postThreadFromTemplate', 'postRecurringThreadNow', 'sendScheduledPostNow']) {
      const a = approval(operationId, null);
      Object.assign(a.command as object, { post: { title: 'Status {date}', content: 'All **good**', attachments: [{}], hash: 'sha256:x' } });
      expect(approvalPreview(a, names)).toEqual({ kind: 'post', action: 'thread', title: 'Status {date}', content: 'All **good**', attachments: 1 });
    }
  });
});
