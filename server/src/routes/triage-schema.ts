import { z } from 'zod';
import { BUCKETS, REASONS } from '../services/inbox-triage.ts';

// Why a thread is in the caller's Inbox and how much it needs them, on its own so the Inbox list and
// GET /threads/:id?include=triage share one schema without importing each other's routes.
const build = () => z.object({
  reason: z.enum(REASONS),
  bucket: z.enum(BUCKETS),
  signals: z.array(z.string()),
  why: z.string(),
  quiet: z.boolean(),
  source: z.enum(['rules', 'model']),
  ai: z.string().optional(),
}).meta({ id: 'InboxTriage' });

let schema: ReturnType<typeof build> | undefined;
export const triageSchema = () => (schema ??= build());
