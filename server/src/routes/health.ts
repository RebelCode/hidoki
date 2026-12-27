import { defineRoute } from '../api/registry.ts';
import { listMigrations, schemaVersion } from '../db/migrate.ts';

const expectedVersion = Math.max(1, ...listMigrations().map((m) => m.version));

export default [
  defineRoute({
    operationId: 'getHealth',
    method: 'GET',
    path: '/health',
    summary: 'Report whether the server is up and its schema is current',
    tags: ['meta'],
    auth: 'none',
    stability: 'stable',
    handler: ({ deps }) => {
      try {
        const version = schemaVersion(deps.db);
        if (version === expectedVersion) return { body: { status: 'ok', schemaVersion: version } };
      } catch {
        // fall through to unavailable
      }
      return { status: 503, body: { status: 'unavailable' } };
    },
  }),
];
