import { createHash } from 'node:crypto';
import { jsonParse } from '../../db/db.ts';

const sha = (v: unknown) => createHash('sha1').update(JSON.stringify(v)).digest('hex');

type Any = Record<string, any>;

export function remoteHash(o: Any): string {
  const files = Array.isArray(o.attachments) ? o.attachments.map((a: Any) => a?.attachment_id ?? a?.url ?? null) : [];
  return sha([o.title ?? null, o.content ?? '', !!o.deleted]) + ':' + sha(files);
}

export function localHash(row: Any): string {
  const files = row.deleted ? [] : jsonParse<Any[]>(row.attachments, []).map((a) => a?.fileId ?? a?.url ?? null);
  return sha([row.title ?? null, row.deleted ? '' : row.content ?? '', !!row.deleted]) + ':' + sha(files);
}

export const hashParts = (h: string | null | undefined) => {
  const [text, files] = (h ?? ':').split(':');
  return { text: text ?? '', files: files ?? '' };
};
