import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signWebhookBody, verifyWebhook } from './index.ts';
import { LEGACY_SIGNATURE_HEADER } from './legacy.ts';

test('a legacy webhook signed under the pre-rename header name verifies', async () => {
  assert.equal(LEGACY_SIGNATURE_HEADER, 'x-filo-signature');
  const body = JSON.stringify({ event: 'thread.created', workspaceId: 1, data: {} });
  const sig = await signWebhookBody('s3cret', body);
  assert.equal(await verifyWebhook({ 'X-Filo-Signature': sig }, body, 's3cret', { legacy: true }), true);
  assert.equal(await verifyWebhook({ 'X-Filo-Signature': sig }, body, 'other', { legacy: true }), false, 'control: wrong secret');
  assert.equal(await verifyWebhook({ 'X-Other-Signature': sig }, body, 's3cret', { legacy: true }), false, 'control: unknown header');
});
