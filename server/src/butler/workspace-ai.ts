import type { Config } from '../config.ts';
import { one, type DB } from '../db/db.ts';
import { ANTHROPIC_HOST, ModelError, type ModelProvider } from './model.ts';

// Each workspace's AI switch: off until one of its admins turns it on. The server's model is only ever
// handed out wrapped in gated(), so the switch is read again right before every request to it and
// nothing leaves for a workspace that has it off, whichever feature is asking.

export const aiEnabled = (db: DB, workspaceId: number): boolean =>
  one<{ ai_enabled: number }>(db, 'SELECT ai_enabled FROM workspaces WHERE id = ?', workspaceId)?.ai_enabled === 1;

// Nothing was sent, so callers give back what the ask cost, as for a model that was never reached.
export class AiOffError extends ModelError {
  constructor() {
    super('AI is off for this workspace', null, true);
  }
}

export function gated(provider: ModelProvider, db: DB, workspaceId: number): ModelProvider {
  return {
    deadlineMs: provider.deadlineMs,
    async send(req) {
      if (!aiEnabled(db, workspaceId)) throw new AiOffError();
      return provider.send(req);
    },
  };
}

// Who the server's model requests go to, for the admin deciding on the switch. Never a key, a path or
// a login from the URL.
export type AiProvider = { kind: 'anthropic' | 'openai-compatible'; host: string; model: string };

export function aiProviderOf(config: Pick<Config, 'anthropicApiKey' | 'butlerBaseUrl' | 'butlerModel'>): AiProvider | null {
  if (config.butlerBaseUrl) return { kind: 'openai-compatible', host: new URL(config.butlerBaseUrl).host, model: config.butlerModel };
  if (config.anthropicApiKey) return { kind: 'anthropic', host: ANTHROPIC_HOST, model: config.butlerModel };
  return null;
}
