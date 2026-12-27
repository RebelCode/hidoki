import type { Part } from '../api/types.ts';

// A post's content for a preview, as the server's snippets read it: without the lines that only repeat
// the post's link buttons as links, which it sends for places that don't draw buttons.
export function previewContent(post: { content: string; parts?: Part[] }): string {
  const buttons = (post.parts ?? []).flatMap((p) => (p.type === 'actions' ? p.elements.flatMap((e) => (e.type === 'link_button' ? [e] : [])) : []));
  if (!buttons.length) return post.content;
  const kept = post.content.split('\n').filter((line) => {
    let rest = line;
    for (const b of buttons) {
      const end = rest.indexOf(`](${b.url})`);
      const start = end === -1 ? -1 : rest.lastIndexOf('[', end);
      if (start !== -1 && rest.slice(start + 1, end).replaceAll('\\', '') === b.label.replaceAll('\\', '')) rest = rest.slice(0, start) + rest.slice(end + b.url.length + 3);
    }
    return rest === line || /[^\s·|,-]/.test(rest);
  }).join('\n');
  return kept.trim() ? kept : post.content;
}
