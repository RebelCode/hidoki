import sharp from 'sharp';
import { badRequest } from '../errors.ts';
import { decodeSlot } from './avatar-variant.ts';

export const AVATAR_MAX = 5 * 1024 * 1024;
// Room for the largest phone photos; an animated image counts every frame.
const MAX_PIXELS = 100_000_000;
const MAX_SIDE = 1024;

// Everyone who shares a workspace can load an avatar, and a phone writes where a photo was taken into
// the file. Encoding it again keeps the picture and drops everything else, in the format it came in.
export function cleanAvatar(src: string): Promise<Buffer> {
  return decodeSlot(async () => {
    try {
      const input = sharp(src, { animated: true, limitInputPixels: MAX_PIXELS, failOn: 'truncated' });
      const { format, pages = 1 } = await input.metadata();
      // The orientation tag goes too, so a sideways photo is turned first. Animations don't carry one.
      const upright = pages > 1 ? input : input.autoOrient();
      const sized = upright.resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true });
      if (format === 'png') return await sized.png().toBuffer();
      if (format === 'gif') return await sized.gif().toBuffer();
      if (format === 'webp') return await sized.webp({ quality: 85 }).toBuffer();
      return await sized.jpeg({ quality: 85 }).toBuffer();
    } catch {
      throw badRequest('That image could not be read', 'not_an_image');
    }
  });
}
