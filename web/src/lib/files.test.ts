import { describe, expect, it } from 'vitest';
import { fileNameFromUrl, isTwistFile, sharedLabel } from './files.ts';

describe('files', () => {
  it('spots files hosted by Twist', () => {
    expect(isTwistFile('https://files.twist.com/a/b/7f2e.png')).toBe(true);
    expect(isTwistFile('https://example.com/files.twist.com/x.png')).toBe(false);
    expect(isTwistFile('/api/v1/files/abc/x.png')).toBe(false);
  });

  it('takes a readable name from a URL', () => {
    expect(fileNameFromUrl('https://files.twist.com/a/b/My%20plan.pdf?x=1')).toBe('My plan.pdf');
    expect(fileNameFromUrl('https://example.com/')).toBe('file');
  });

  it('describes attachment-only posts', () => {
    expect(sharedLabel([{ fileName: 'a.png', mime: 'image/png' }])).toBe('Shared an image');
    expect(sharedLabel([{ fileName: 'report.pdf', mime: 'application/pdf' }])).toBe('Shared report.pdf');
    expect(sharedLabel([{ fileName: 'a', mime: 'x' }, { fileName: 'b', mime: 'y' }])).toBe('Shared 3 files'.replace('3', '2'));
    expect(sharedLabel(undefined, '![shot.png](https://files.twist.com/x.png)')).toBe('Shared an image');
    expect(sharedLabel(undefined, '')).toBe('Shared a file');
  });
});
