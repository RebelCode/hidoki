import { afterAll, describe, expect, it } from 'vitest';
import { setLocale } from '../i18n/index.ts';
import { systemMessageText } from '../ui/SystemMessage.tsx';
import { policyAddedText, policyRemoveTitle } from './approvals.ts';
import { itCanText } from './oauthConsent.ts';

const label = () => '#ops';

describe('policy sentences', () => {
  afterAll(() => setLocale('en'));

  it('reads as one sentence in English', async () => {
    await setLocale('en');
    expect(policyAddedText({ kind: 'agent_move', channelId: 7, conversationId: null }, label)).toBe('Agents now ask before moving threads in #ops');
    expect(policyAddedText({ kind: 'agent_delete', channelId: null, conversationId: 3 }, label)).toBe('Agents now ask before deleting in a conversation');
    expect(policyRemoveTitle({ kind: 'agent_invite', channelId: null, conversationId: null }, label)).toBe('Stop asking about adding people anywhere in the workspace?');
  });

  it('keeps German nouns capitalised and puts the verb last', async () => {
    await setLocale('de');
    expect(policyAddedText({ kind: 'agent_move', channelId: 7, conversationId: null }, label)).toBe('Agents fragen jetzt nach, bevor sie in #ops Threads verschieben');
  });
});

describe('consent legend and integration messages', () => {
  afterAll(() => setLocale('en'));

  it('builds the legend from whole catalog sentences', async () => {
    await setLocale('en');
    expect(itCanText('mcp', 'Acme')).toBe('It can, through MCP, in Acme');
    expect(itCanText('api')).toBe('It can, through the API');
    await setLocale('ja');
    expect(itCanText('mcp', 'Acme')).toBe('許可する操作: MCP経由 (Acme)');
  });

  it('says "an integration" when the name is missing', async () => {
    await setLocale('en');
    expect(systemMessageText({ type: 'INTEGRATION_PAUSED' })).toBe('An integration was paused automatically. Reopen this thread to turn it back on.');
    expect(systemMessageText({ type: 'INTEGRATION_PAUSED', integration_name: 'GitHub' })).toBe('The GitHub integration was paused automatically. Reopen this thread to turn it back on.');
  });
});
