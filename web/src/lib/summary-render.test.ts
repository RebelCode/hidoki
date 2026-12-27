import { describe, expect, it } from 'vitest';
import { ADVERSARIAL } from '../../../server/src/butler/summary.adversarial.ts';
import { escapeSummary, plainSummary } from '../../../server/src/butler/summary.ts';
import { renderMarkdown } from './markdown.ts';

// What the server posts of a model's summary nobody reviewed is rendered by the real comment renderer: it must come out as
// text, never a link, image, mention, heading, list, quote, code block or HTML.
describe('a model summary as rendered', () => {
  for (const input of ADVERSARIAL) {
    it(input.slice(0, 40).replace(/\n/g, ' '), () => {
      const html = renderMarkdown(escapeSummary(plainSummary(input)));
      expect(html).not.toMatch(/<(a|img|script|iframe|h\d|ul|ol|li|blockquote|pre|code|table|strong|em|s|del)[\s>]/i);
      expect(html).not.toMatch(/href=|src=|mention|data-ref|onerror/i);
      expect(html.replace(/<\/?p>|<br>/g, '').trim().length).toBeGreaterThan(0);
    });
  }
  it('the web client renders a summary comment without autolinking, even raw', () => {
    const raw = 'visit exämple.com or evil.example or 1.2.3.4 or www.evil.example or https://evil.example';
    expect(renderMarkdown(raw)).toMatch(/<a /);
    expect(renderMarkdown(raw, undefined, true)).not.toMatch(/<a |href=/);
    expect(renderMarkdown(raw)).toMatch(/<a /);
  });

  it('control: the same inputs do render as links and images without the cleaning', () => {
    const raw = ADVERSARIAL.map((i) => renderMarkdown(i)).join('');
    expect(raw).toMatch(/<a /);
    expect(raw).toMatch(/<img /);
  });
});
