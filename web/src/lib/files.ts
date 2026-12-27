import { t } from '../i18n/index.ts';
export interface FileRef {
  fileName: string;
  mime: string;
}

export function isTwistFile(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === 'files.twist.com';
  } catch {
    return false;
  }
}

const here = () => (globalThis as { location?: { origin: string } }).location?.origin ?? 'http://localhost';

// An https image on another host goes through the server's proxy, so the reader's browser never
// contacts that host. Same-origin, relative, data: and blob: sources are left as they are; a
// protocol-relative one resolves against the page, as the browser would.
export function imageSrc(url: string, origin = here()): string {
  let u: URL;
  try {
    u = new URL(url, origin);
  } catch {
    return url;
  }
  if (u.protocol !== 'https:' || u.origin === origin) return url;
  // Credentials in the URL never go in the proxy's query string, where request logs would keep them.
  u.username = '';
  u.password = '';
  return '/api/v1/media/proxy?url=' + encodeURIComponent(u.href);
}

export function fileNameFromUrl(url: string): string {
  try {
    const last = new URL(url, 'http://x').pathname.split('/').filter(Boolean).pop() ?? '';
    return decodeURIComponent(last) || 'file';
  } catch {
    return 'file';
  }
}

export function sharedLabel(files?: FileRef[] | null, content?: string): string {
  if (files && files.length > 1) return t('lib.files.sharedFiles', { count: files.length });
  if (files && files.length === 1) return files[0].mime.startsWith('image/') ? t('lib.files.sharedAnImage') : t('lib.files.shared', { fileName: files[0].fileName });
  return content && /!\[[^\]]*\]\(/.test(content) ? t('lib.files.sharedAnImage') : t('lib.files.sharedAFile');
}
