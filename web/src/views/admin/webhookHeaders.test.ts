import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { en } from '../../i18n/locales/en.ts';

const read = (path: string) => readFileSync(join(import.meta.dirname, path), 'utf8');

// The admin screens name the headers a delivery carries; they are the server's header names in every language.
describe('webhook header names', () => {
  it('match what the server sends and stay out of the catalog', () => {
    const server = read('../../../../server/src/services/webhook-delivery.ts');
    const shown = read('Integrations.tsx') + read('WebhookDeliveries.tsx');
    const headers = ['webhook-id', 'webhook-signature', 'webhook-timestamp'];
    for (const h of headers) {
      expect(server, h).toContain("'" + h + "':");
      expect(shown, h).toMatch(new RegExp('(<code>|title=")' + h + '(</code>|")'));
    }
    expect(Object.values(en).filter((v) => headers.includes(v))).toEqual([]);
  });
});
