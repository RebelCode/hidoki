import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainText, snippet, withoutLinkLines } from './content.ts';
import { postSnippet } from './parts.ts';
import { ftsQuery } from './search-index.ts';

test('plainText and snippet strip Markdown', () => {
  const md = '## Plan\n- **Bold** and _soft_ `code` [link](https://example.com) ![img](https://example.com/a.png) [Ada](mention://user/1)\n> quoted <b>tag</b>';
  assert.equal(plainText(md), 'Plan Bold and soft code link img @Ada quoted tag');
  assert.equal(snippet('word '.repeat(50), 30).endsWith('…'), true);
  assert.ok(snippet('word '.repeat(50), 30).length <= 30);
  assert.equal(snippet('short'), 'short');
});

test('a preview leaves out the links that repeat the post\'s buttons, and nothing else', () => {
  const order = { label: 'View order', url: 'https://shop.example/orders/7' };
  const refund = { label: 'Refund_all', url: 'https://shop.example/refund' };
  const parts = (...elements: object[]) => JSON.stringify([{ type: 'text', markdown: 'x' }, { type: 'actions', elements: elements.map((e) => ({ type: 'link_button', ...e })) }]);
  const line = '[View order](https://shop.example/orders/7) · [Refund\\_all](https://shop.example/refund)';
  assert.equal(postSnippet({ content: `Status: Completed\n\n[View order](${order.url})`, parts: parts(order) }), 'Status: Completed');
  assert.equal(postSnippet({ content: `Status: Completed\n\n[View order](${order.url})` }), 'Status: Completed View order', 'a link that is no button stays');
  assert.equal(postSnippet({ content: `See [View order](${order.url}) first`, parts: parts(order) }), 'See View order first', 'a sentence stays whole');
  assert.equal(postSnippet({ content: `Paid\n[Invoice](${order.url})`, parts: parts(order) }), 'Paid Invoice', 'the same address under another name stays');
  assert.equal(postSnippet({ content: `[View order](${order.url})`, parts: parts(order) }), 'View order', 'a post with nothing else keeps it');
  assert.equal(postSnippet({ content: 'Paid', parts: '{broken' }), 'Paid');
  assert.equal(postSnippet({ content: `Paid\n${line}`, parts: parts(order, refund) }), 'Paid', 'several on a line, one escaped');
  assert.equal(withoutLinkLines(`Paid\n${line}`, [order]), `Paid\n${line}`, 'a line with an unknown link stays');
});

test('ftsQuery quotes terms and prefixes the last one', () => {
  assert.equal(ftsQuery('hello world'), '"hello" "world"*');
  assert.equal(ftsQuery('" OR * NEAR('), '"OR" "NEAR"*');
  assert.equal(ftsQuery('  '), null);
});
