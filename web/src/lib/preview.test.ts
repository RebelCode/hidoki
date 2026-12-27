import { describe, expect, it } from 'vitest';
import type { Part } from '../api/types.ts';
import { previewContent } from './preview.ts';

const buttons = (...pairs: [string, string][]): Part[] => [
  { type: 'text', markdown: 'Status: Completed' },
  { type: 'actions', elements: pairs.map(([label, url]) => ({ type: 'link_button', label, url })) },
];
const view: [string, string] = ['View order', 'https://shop.example/orders/7'];

describe('previewContent', () => {
  it("leaves out the line that repeats the post's buttons", () => {
    expect(previewContent({ content: 'Status: Completed\n\n[View order](https://shop.example/orders/7)', parts: buttons(view) }).trim()).toBe('Status: Completed');
    expect(previewContent({ content: 'Paid\n[View order](https://shop.example/orders/7) · [Refund\\_all](https://shop.example/r)', parts: buttons(view, ['Refund_all', 'https://shop.example/r']) })).toBe('Paid');
  });
  it('keeps everything that says something else', () => {
    const link = '[View order](https://shop.example/orders/7)';
    for (const content of [`See ${link} first`, link, '[Invoice](https://shop.example/orders/7)\nPaid', 'Paid']) expect(previewContent({ content, parts: buttons(view) })).toBe(content);
    expect(previewContent({ content: `Paid\n${link}` })).toBe(`Paid\n${link}`);
  });
});
