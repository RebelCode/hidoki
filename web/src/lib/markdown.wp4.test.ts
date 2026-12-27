import { describe, expect, it } from 'vitest';
import { quoteBlock, renderMarkdown } from './markdown.ts';

describe('self mention chip', () => {
  const body = '[Alex](mention://user/1) and [Sam](mention://user/3) and [Eng](mention://group/1)';
  it('marks only a mention of the viewer', () => {
    const html = renderMarkdown(body, 1);
    expect(html).toContain('<span class="mention is-self" data-kind="user" data-id="1">@Alex</span>');
    expect(html).toContain('<span class="mention" data-kind="user" data-id="3">@Sam</span>');
    expect(html).toContain('<span class="mention" data-kind="group" data-id="1">@Eng</span>');
  });

  it('marks nothing without a viewer', () => {
    expect(renderMarkdown(body)).not.toContain('is-self');
  });
});

describe('quote block', () => {
  it('prefixes every line and ends with a blank line for the reply', () => {
    expect(quoteBlock('one\ntwo')).toBe('> one\n> two\n\n');
  });
  it('returns nothing for empty text and normalises line endings', () => {
    expect(quoteBlock('  \n ')).toBe('');
    expect(quoteBlock('a\r\nb')).toBe('> a\n> b\n\n');
  });
});
