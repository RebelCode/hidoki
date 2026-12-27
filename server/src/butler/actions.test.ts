import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Dispatch } from '../mcp/tools.ts';
import { runActions, type ButlerAction } from './actions.ts';

test('a step that throws is reported as failed and the steps after it still run', async () => {
  const ran: string[] = [];
  const dispatch: Dispatch = async (req) => {
    ran.push(req.path);
    if (req.path === '/threads/2/read') throw new Error('connection reset');
    return { status: 200, body: {} };
  };
  const steps: ButlerAction[] = [1, 2, 3].map((threadId) => ({ tool: 'mark_thread_read', args: { threadId } }));
  const results = await runActions(dispatch, steps);
  assert.deepEqual(ran, ['/threads/1/read', '/threads/2/read', '/threads/3/read']);
  assert.deepEqual(results.map((r) => r.ok), [true, false, true]);
  assert.deepEqual(results[1], { ok: false, status: 500, error: { code: 'internal', message: 'This step failed on the server' } });
});
