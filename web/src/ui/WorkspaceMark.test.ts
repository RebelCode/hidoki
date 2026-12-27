import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WorkspaceMark } from './WorkspaceMark.tsx';

const html = (props: Parameters<typeof WorkspaceMark>[0]) => renderToStaticMarkup(createElement(WorkspaceMark, props));

describe('WorkspaceMark', () => {
  it('shows the first letter until the team has a logo', () => {
    expect(html({ workspace: { name: 'Acme' } })).toContain('>A<');
    expect(html({ workspace: { name: 'Acme', avatarUrl: null } })).not.toContain('<img');
  });

  it('shows the logo once there is one', () => {
    const out = html({ workspace: { name: 'Acme', avatarUrl: '/api/v1/files/abc/avatar' }, small: true });
    expect(out).toContain('<img src="/api/v1/files/abc/avatar"');
    expect(out).toContain('ws-mark-s');
    expect(out).not.toContain('>A<');
  });
});
