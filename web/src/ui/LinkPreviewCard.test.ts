import { describe, expect, it } from 'vitest';
import { linkLabel, linkMeta, linkSite, linkThumb } from './LinkPreviewCard.tsx';

const preview = { url: 'https://docs.acme.com/plan', title: 'Q1 plan', description: 'What ships when', siteName: 'Acme Docs', imageUrl: 'https://cdn.acme.com/plan.png' };
const ORIGIN = 'https://hidoki.example';

describe('link preview card text', () => {
  it('joins the site and description with a middle dot', () => {
    expect(linkMeta(preview)).toBe('Acme Docs · What ships when');
  });
  it('shows only the site when there is no description', () => {
    expect(linkMeta({ ...preview, description: null })).toBe('Acme Docs');
    expect(linkMeta({ ...preview, description: '  ' })).toBe('Acme Docs');
  });
  it('falls back to the host without www when the page names no site', () => {
    expect(linkSite({ url: 'https://www.acme.com/x', siteName: '' })).toBe('acme.com');
    expect(linkMeta({ url: 'https://docs.acme.com/x', siteName: '', description: null })).toBe('docs.acme.com');
  });
  it('names the card for screen readers as title, site, link preview', () => {
    expect(linkLabel(preview)).toBe('Q1 plan, Acme Docs, link preview');
  });
});

describe('link preview thumbnail', () => {
  it('loads a remote image through the image proxy', () => {
    expect(linkThumb(preview, ORIGIN)).toBe('/api/v1/media/proxy?url=' + encodeURIComponent('https://cdn.acme.com/plan.png'));
  });
  it('shows no thumbnail when the page has none, or only a plain http one the proxy refuses', () => {
    expect(linkThumb({ imageUrl: null }, ORIGIN)).toBeNull();
    expect(linkThumb({ imageUrl: 'http://cdn.acme.com/plan.png' }, ORIGIN)).toBeNull();
    expect(linkThumb({ imageUrl: 'javascript:alert(1)' }, ORIGIN)).toBeNull();
  });
  it('keeps a same-origin image as it is', () => {
    expect(linkThumb({ imageUrl: '/icon-192.png' }, ORIGIN)).toBe('/icon-192.png');
  });
});
