import { describe, expect, it } from 'vitest';
import { parseRef, renderMarkdown } from './markdown.ts';

describe('reference cards', () => {
  it('parses channel and thread paths and nothing else', () => {
    expect(parseRef('/w/1/ch/3')).toEqual({ kind: 'channel', ws: 1, channelId: 3 });
    expect(parseRef('/w/1/ch/3/t/9')).toEqual({ kind: 'thread', ws: 1, channelId: 3, threadId: 9 });
    expect(parseRef('/w/1/ch/3/t/9#c4')).toBeNull();
    expect(parseRef('/w/1/inbox')).toBeNull();
    expect(parseRef('https://example.com/w/1/ch/3')).toBeNull();
  });

  it('renders a link that stands alone as a card the viewer can fill in', () => {
    const html = renderMarkdown('[#Product](/w/1/ch/3)');
    expect(html).toContain('class="ref-card"');
    expect(html).toContain('data-ref="channel"');
    expect(html).toContain('data-ch="3"');
    expect(html).toContain('<span class="ref-card-title">#Product</span>');
    expect(html).toContain('class="ref-card-meta"');
    expect(html.match(/<\/a>/g)).toHaveLength(1);
  });

  it('renders a thread card with its ids', () => {
    const html = renderMarkdown('[Launch plan](/w/1/ch/3/t/77)');
    expect(html).toContain('data-ref="thread"');
    expect(html).toContain('data-t="77"');
  });

  it('leaves a link inside a sentence as an ordinary link', () => {
    const html = renderMarkdown('see [#Product](/w/1/ch/3) for context');
    expect(html).not.toContain('ref-card');
    expect(html).toContain('<a href="/w/1/ch/3">#Product</a>');
  });

  it('does not turn other internal or external links into cards', () => {
    expect(renderMarkdown('[Inbox](/w/1/inbox)')).not.toContain('ref-card');
    expect(renderMarkdown('[x](https://example.com/w/1/ch/3)')).not.toContain('ref-card');
  });

  it('still renders a mention as a mention', () => {
    expect(renderMarkdown('[Priya](mention://user/2)', 9)).toContain('class="mention"');
  });
});
