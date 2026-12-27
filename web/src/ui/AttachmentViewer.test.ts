import { describe, expect, it } from 'vitest';
import { attachmentKindLabel, previewKind, stepIndex } from './AttachmentViewer.tsx';

describe('attachment viewer helpers', () => {
  it('picks a preview kind from the mime type', () => {
    expect(previewKind({ mime: 'image/png', url: 'https://example.com/a.png' })).toBe('image');
    expect(previewKind({ mime: 'video/mp4', url: 'https://example.com/a.mp4' })).toBe('video');
    expect(previewKind({ mime: 'audio/mpeg', url: 'https://example.com/a.mp3' })).toBe('audio');
    expect(previewKind({ mime: 'application/pdf', url: 'https://example.com/a.pdf' })).toBe('pdf');
    expect(previewKind({ mime: 'application/zip', url: 'https://example.com/a.zip' })).toBe('none');
  });

  it('never previews files hosted on Twist, which are not reachable', () => {
    expect(previewKind({ mime: 'image/png', url: 'https://files.twist.com/x.png' })).toBe('none');
  });

  it('steps through attachments and wraps at both ends', () => {
    expect(stepIndex(0, 3, 1)).toBe(1);
    expect(stepIndex(2, 3, 1)).toBe(0);
    expect(stepIndex(0, 3, -1)).toBe(2);
    expect(stepIndex(0, 0, 1)).toBe(0);
  });

  it('labels files by extension', () => {
    expect(attachmentKindLabel({ fileName: 'plan.pdf', mime: 'application/pdf' })).toBe('PDF');
    expect(attachmentKindLabel({ fileName: 'README', mime: 'text/plain' })).toBe('PLAIN');
  });
});
