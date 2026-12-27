import { z } from 'zod';

// The poll field a new thread, comment or message (or a scheduled one) takes. Kept apart from
// polls.ts, which imports the routes: the routes build their schemas from this at load time.

export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 10;
export const MAX_CLOSE_AHEAD_SEC = 366 * 86400;

const optionLabel = () => z.string().trim().min(1).max(100);

const sameOption = (a: string) => a.trim().toLocaleLowerCase();

export const pollInputSchema = () => z.object({
  question: z.string().trim().min(1).max(300),
  options: z.array(optionLabel()).min(MIN_OPTIONS).max(MAX_OPTIONS)
    .refine((o) => new Set(o.map(sameOption)).size === o.length, 'Each option must be different.'),
  multiple: z.boolean().optional(),
  anonymous: z.boolean().optional(),
  // Epoch seconds, or null for a poll that stays open until someone closes it.
  closesAt: z.number().int().positive().nullable().optional(),
  // Seconds from when the post goes out; a scheduled post uses it to keep "In 3 days" relative.
  closesIn: z.number().int().positive().max(MAX_CLOSE_AHEAD_SEC).optional(),
  addToSummary: z.boolean().optional(),
});

export type PollInput = z.output<ReturnType<typeof pollInputSchema>>;
