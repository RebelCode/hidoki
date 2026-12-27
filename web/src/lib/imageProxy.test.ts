import { describe, expect, it } from 'vitest';
import { imageSrc } from './files.ts';
import { renderMarkdown } from './markdown.ts';

const ORIGIN = 'https://team.hidoki.test';
const proxied = (url: string) => '/api/v1/media/proxy?url=' + encodeURIComponent(url);

describe('images from other hosts go through the server', () => {
  it('rewrites an external https image to the proxy, percent-encoding the whole URL', () => {
    const url = 'https://img.example/a%20b.png?x=1&y=2';
    expect(imageSrc(url, ORIGIN)).toBe(proxied(url));
    expect(imageSrc(url, ORIGIN)).toBe('/api/v1/media/proxy?url=https%3A%2F%2Fimg.example%2Fa%2520b.png%3Fx%3D1%26y%3D2');
  });

  it('resolves a protocol-relative image against the page, as the browser would', () => {
    expect(imageSrc('//img.example/a.png', ORIGIN)).toBe(proxied('https://img.example/a.png'));
    expect(imageSrc('//team.hidoki.test/api/v1/files/a/b.png', ORIGIN)).toBe('//team.hidoki.test/api/v1/files/a/b.png');
  });

  it('leaves same-origin, relative, data: and blob: images alone', () => {
    for (const url of [ORIGIN + '/api/v1/files/abc/a.png', '/api/v1/files/abc/a.png', 'data:image/png;base64,iVBORw0KGgo=', 'blob:' + ORIGIN + '/5f0c']) {
      expect(imageSrc(url, ORIGIN)).toBe(url);
    }
  });

  it('keeps credentials in the URL out of the proxy request', () => {
    expect(imageSrc('https://user:secret@img.example/a.png', ORIGIN)).toBe(proxied('https://img.example/a.png'));
    expect(imageSrc('https://user@img.example/a.png?x=1', ORIGIN)).toBe(proxied('https://img.example/a.png?x=1'));
    const html = renderMarkdown('![c](https://user:secret@img.example/c.png)');
    expect(html).not.toMatch(/proxy\?url=[^"]*secret/);
  });

  it('leaves what the proxy would refuse to the browser and the page policy (http, other schemes)', () => {
    for (const url of ['http://img.example/a.png', 'javascript:alert(1)', 'not a url']) expect(imageSrc(url, ORIGIN)).toBe(url);
  });

  it('renders a markdown image in a post through the proxy and keeps the original for the broken-image fallback', () => {
    const html = renderMarkdown('look ![chart](https://img.example/chart.png?v=2&s=1)');
    expect(html).toContain('<img src="/api/v1/media/proxy?url=https%3A%2F%2Fimg.example%2Fchart.png%3Fv%3D2%26s%3D1"');
    expect(html).toContain('data-src="https://img.example/chart.png?v=2&amp;s=1"');
    expect(html).toContain('alt="chart"');
    expect(html).not.toMatch(/ src="https:/);
  });

  it('keeps same-origin, data: and Twist images as they were', () => {
    const own = renderMarkdown('![n](/api/v1/files/1/n.png)');
    expect(own).toContain('<img src="/api/v1/files/1/n.png" alt="n"');
    expect(own).not.toContain('data-src');
    const inline = renderMarkdown('![d](data:image/png;base64,iVBORw0KGgo=)');
    expect(inline).toContain('<img src="data:image/png;base64,iVBORw0KGgo="');
    const twist = renderMarkdown('![shot.png](https://files.twist.com/a/b/shot.png)');
    expect(twist).toContain('class="file-chip"');
    expect(twist).toContain('href="https://files.twist.com/a/b/shot.png"');
    expect(twist).not.toContain('<img');
    expect(twist).not.toContain('media/proxy');
  });
});
