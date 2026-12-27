import { z } from 'zod';

// The FollowUp object, on its own so post schemas can carry it without importing the routes.
// overdue and dueToday are worked out at read time in the assignee's time zone. assigneeAccess says
// whether the assignee can still see the post ('no_access') or has left the workspace ('left').
// post is on list, read and event payloads only: what a list row shows about the post.
const build = () => z.object({
  object: z.literal('follow_up'),
  id: z.number().int(),
  workspaceId: z.number().int(),
  targetType: z.enum(['thread', 'comment', 'message']),
  targetId: z.number().int(),
  threadId: z.number().int().nullable(),
  conversationId: z.number().int().nullable(),
  assigneeId: z.number().int(),
  creatorId: z.number().int(),
  note: z.string(),
  dueOn: z.string().nullable(),
  state: z.enum(['open', 'done']),
  overdue: z.boolean(),
  dueToday: z.boolean(),
  source: z.enum(['person', 'suggestion']),
  assigneeAccess: z.enum(['ok', 'no_access', 'left']),
  createdAt: z.number().int(),
  completedAt: z.number().int().nullable(),
  completedBy: z.number().int().nullable(),
  post: z.object({ snippet: z.string(), creator: z.number().int().nullable(), threadTitle: z.string().nullable(), channelId: z.number().int().nullable() })
    .nullable().optional(),
}).meta({ id: 'FollowUp' });

let schema: ReturnType<typeof build> | undefined;
export const followUpSchema = () => (schema ??= build());
