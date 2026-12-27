// The model behind the butler, behind a small interface so tests drive it with a fake. Two
// backends, both over plain fetch: the Anthropic Messages API, and any OpenAI-compatible
// chat-completions server with tool calling (Ollama, llama.cpp server, vLLM) for a local model.
// The loop speaks the Anthropic block shapes; the OpenAI provider translates both ways.

import type { Config } from '../config.ts';

export type TextBlock = { type: 'text'; text: string };
export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: unknown };
export type ToolResultBlock = { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
// Thinking and other blocks the API returns go back to it unchanged within a request.
export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | { type: string; [key: string]: unknown };

export type ModelMessage = { role: 'user' | 'assistant'; content: string | ContentBlock[] };
export type ModelTool = { name: string; description: string; input_schema: Record<string, unknown> };
export type ModelRequest = { system: string; context: string; messages: ModelMessage[]; tools: ModelTool[]; signal?: AbortSignal };
export type ModelResponse = { content: ContentBlock[]; stopReason: string };

export interface ModelProvider {
  // The whole ask, every round included, must finish within this.
  deadlineMs?: number;
  send(req: ModelRequest): Promise<ModelResponse>;
}

export class ModelError extends Error {
  status: number | null;
  // True only when the request provably never reached the model: the connection itself failed.
  unreached: boolean;
  constructor(message: string, status: number | null = null, unreached = false) {
    super(message);
    this.status = status;
    this.unreached = unreached;
  }
}

// Failures that happen before a byte of the request is sent: refused, no such host, no route, or
// a TLS handshake that didn't complete. A reset or anything later may come after the model got it.
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_NONAME']);
const neverSentCode = (code: unknown) =>
  typeof code === 'string' && (NEVER_SENT.has(code) || /^(ERR_TLS_|ERR_SSL_|CERT_)/.test(code) || /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code));

function fetchFailure(err: unknown, timedOut: boolean): ModelError {
  const e = err as { name?: string; cause?: { code?: unknown; errors?: { code?: unknown }[] } } | null;
  if (timedOut || e?.name === 'TimeoutError') return new ModelError('The model took too long to answer');
  if (e?.name === 'AbortError') return new ModelError('The request was cancelled');
  const causes = e?.cause?.errors?.length ? e.cause.errors : e?.cause ? [e.cause] : [];
  const unreached = causes.length > 0 && causes.every((c) => neverSentCode(c?.code));
  return new ModelError('The model could not be reached', null, unreached);
}

export const ANTHROPIC_HOST = 'api.anthropic.com';
const API_URL = `https://${ANTHROPIC_HOST}/v1/messages`;
const API_VERSION = '2026-10-21';
const CALL_TIMEOUT_MS = 45_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TOKENS = 8000;

// Reads the body up to the cap and no further, so a broken or hostile server can't fill memory.
async function readCapped(res: Response): Promise<string> {
  const tooLarge = () => new ModelError('The model answer was too large', res.status);
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let next: Awaited<ReturnType<typeof reader.read>>;
    try {
      next = await reader.read();
    } catch (err) {
      // A body that stalls past the timeout or breaks off is a failed answer like any other.
      throw new ModelError(err instanceof Error && err.name === 'TimeoutError' ? 'The model took too long to answer' : 'The model answer broke off', res.status);
    }
    const { done, value } = next;
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function anthropicProvider(opts: { apiKey: string; model: string }): ModelProvider {
  return {
    deadlineMs: 60_000,
    async send({ system, context, messages, tools, signal }) {
      const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(API_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': opts.apiKey, 'anthropic-version': API_VERSION },
          body: JSON.stringify({
            model: opts.model,
            max_tokens: MAX_TOKENS,
            // The fixed prompt is cached; the per-request context (who, when, where) follows it.
            system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }, { type: 'text', text: context }],
            ...(tools.length ? { tools } : {}),
            messages,
            output_config: { effort: 'medium' },
          }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          redirect: 'error',
        });
      } catch (err) {
        throw fetchFailure(err, timeout.aborted);
      }
      const text = await readCapped(res);
      if (!res.ok) throw new ModelError(`The model request failed (${res.status})`, res.status);
      let body: { content?: unknown; stop_reason?: unknown };
      try {
        body = JSON.parse(text);
      } catch {
        throw new ModelError('The model answer was not JSON', res.status);
      }
      if (!Array.isArray(body.content)) throw new ModelError('The model answer had no content', res.status);
      // Only blocks with a type go on; anything else in the list is dropped rather than crashing a later round.
      const content = (body.content as unknown[]).filter((b): b is ContentBlock => !!b && typeof b === 'object' && typeof (b as { type?: unknown }).type === 'string');
      return { content, stopReason: String(body.stop_reason ?? '') };
    },
  };
}

// A local model on modest hardware can take a while per round.
const LOCAL_TIMEOUT_MS = 120_000;

type ChatToolCall = { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } };
type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }
  | { role: 'tool'; tool_call_id: string; content: string };

function toChat(system: string, context: string, messages: ModelMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'system', content: `${system}\n\n${context}` }];
  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content } as ChatMessage);
      continue;
    }
    const text = m.content.filter((b): b is TextBlock => b.type === 'text').map((b) => b.text).join('\n');
    if (m.role === 'assistant') {
      const calls = m.content.filter((b): b is ToolUseBlock => b.type === 'tool_use').map((b) => ({
        id: b.id, type: 'function' as const,
        // A call whose arguments weren't a JSON object goes back as {}: servers reject invalid JSON there.
        function: { name: b.name, arguments: b.input && typeof b.input === 'object' && !Array.isArray(b.input) ? JSON.stringify(b.input) : '{}' },
      }));
      out.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    for (const b of m.content) if (b.type === 'tool_result') out.push({ role: 'tool', tool_call_id: (b as ToolResultBlock).tool_use_id, content: (b as ToolResultBlock).content });
    if (text) out.push({ role: 'user', content: text });
  }
  return out;
}

// Arguments arrive as a JSON string (some servers send an object). Text that isn't a JSON object
// goes through as a string, and the loop answers it with an error result rather than failing.
function parseArguments(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return raw === undefined || raw === '' ? {} : String(raw);
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : raw;
  } catch {
    return raw;
  }
}

function fromChat(body: any): ModelResponse {
  const choice = Array.isArray(body?.choices) ? body.choices[0] : undefined;
  const message = choice?.message;
  if (!message || typeof message !== 'object') throw new ModelError('The model answer had no message');
  const content: ContentBlock[] = [];
  if (typeof message.content === 'string' && message.content.trim()) content.push({ type: 'text', text: message.content });
  const calls: ChatToolCall[] = (Array.isArray(message.tool_calls) ? message.tool_calls : []).filter((c: unknown) => !!c && typeof c === 'object');
  calls.forEach((c, i) => {
    content.push({
      type: 'tool_use',
      id: typeof c.id === 'string' && c.id ? c.id : `call_${i}`,
      name: typeof c.function?.name === 'string' ? c.function.name : '',
      input: parseArguments(c.function?.arguments),
    });
  });
  // Some servers finish with "stop" even when they return tool calls.
  const finish = String(choice.finish_reason ?? '');
  const stopReason = calls.length ? 'tool_use'
    : finish === 'stop' ? 'end_turn' : finish === 'length' ? 'max_tokens' : finish === 'content_filter' ? 'refusal' : finish || 'end_turn';
  return { content, stopReason };
}

export function openaiProvider(opts: { baseUrl: string; apiKey: string | null; model: string }): ModelProvider {
  return {
    deadlineMs: 180_000,
    async send({ system, context, messages, tools, signal }) {
      const timeout = AbortSignal.timeout(LOCAL_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(`${opts.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
          body: JSON.stringify({
            model: opts.model,
            messages: toChat(system, context, messages),
            ...(tools.length ? { tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })), tool_choice: 'auto' } : {}),
            temperature: 0,
          }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          redirect: 'error',
        });
      } catch (err) {
        throw fetchFailure(err, timeout.aborted);
      }
      const text = await readCapped(res);
      if (!res.ok) throw new ModelError(`The model request failed (${res.status})`, res.status);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new ModelError('The model answer was not JSON', res.status);
      }
      return fromChat(body);
    },
  };
}

// A configured OpenAI-compatible server wins: setting one is the explicit choice of a local model.
export function providerFor(config: Pick<Config, 'anthropicApiKey' | 'butlerBaseUrl' | 'butlerApiKey' | 'butlerModel'>): ModelProvider | null {
  if (config.butlerBaseUrl) return openaiProvider({ baseUrl: config.butlerBaseUrl, apiKey: config.butlerApiKey, model: config.butlerModel });
  if (config.anthropicApiKey) return anthropicProvider({ apiKey: config.anthropicApiKey, model: config.butlerModel });
  return null;
}
