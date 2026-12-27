import { describe, expect, it } from 'vitest';
import { urlBase64ToUint8Array } from './push.ts';

describe('urlBase64ToUint8Array', () => {
  it('decodes unpadded base64url', () => {
    expect([...urlBase64ToUint8Array('AQID_-8')]).toEqual([1, 2, 3, 255, 239]);
  });

  it('decodes a 65-byte VAPID public key', () => {
    const key = 'B' + 'A'.repeat(86);
    const bytes = urlBase64ToUint8Array(key);
    expect(bytes.length).toBe(65);
    expect(bytes[0]).toBe(4);
  });
});
