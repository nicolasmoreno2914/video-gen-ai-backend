import type { JsonCall, VisionCall } from '../ai/motion-director';
import { AnthropicUsage, priceAnthropic, PriceResult } from '../costs/cost-config';

// Llamadas a Claude para el director 3D (fase 3: Claude Haiku 5.5 escribe y revisa los guiones 3D).
// El prompt fijo (catálogo + ilustraciones) va en caché: las llamadas siguientes lo leen con descuento.

export const DEFAULT_STAGE3D_MODEL = 'claude-haiku-5-5';

export interface ClaudeRawUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** Lo mínimo del cliente de Anthropic que se usa (permite simularlo en las pruebas). */
export interface AnthropicLike {
  messages: {
    create(body: Record<string, unknown>): Promise<{
      model?: string;
      stop_reason: string | null;
      content: Array<{ type: string; text?: string }>;
      usage: ClaudeRawUsage;
    }>;
  };
}

export interface ClaudeUsageRecord {
  operation: string;
  model: string;
  usage: AnthropicUsage;
  price: PriceResult;
}

/** Objeto JSON dentro de una respuesta de texto (tolera ```json); SyntaxError si no hay (la IA reintenta). */
export function parseJsonText(text: string): Record<string, unknown> {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a < 0 || b <= a) throw new SyntaxError('la respuesta no trae un objeto JSON');
  return JSON.parse(text.slice(a, b + 1)) as Record<string, unknown>;
}

/** Texto de una respuesta de Claude; un rechazo o una respuesta cortada se tratan como fallo de la API. */
export function claudeText(r: { stop_reason: string | null; content: Array<{ type: string; text?: string }> }): string {
  if (r.stop_reason === 'refusal') throw new Error('Claude rechazó la solicitud (refusal)');
  if (r.stop_reason === 'max_tokens') throw new Error('respuesta cortada (max_tokens)');
  return r.content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
}

function toUsage(u: ClaudeRawUsage): AnthropicUsage {
  return {
    inputTokens: u.input_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    outputTokens: u.output_tokens,
  };
}

/** JsonCall y VisionCall sobre Claude; cada llamada informa su uso y costo con `onUsage`. */
export function claudeCalls(
  client: AnthropicLike,
  model: string,
  onUsage: (rec: ClaudeUsageRecord) => Promise<void> | void,
): { call: JsonCall; vision: VisionCall } {
  const track = async (operation: string, m: string, raw: ClaudeRawUsage) => {
    const usage = toUsage(raw);
    await onUsage({ operation, model: m, usage, price: priceAnthropic(m, usage) });
  };
  const call: JsonCall = async (messages, operation, m = model) => {
    const system = messages.filter((x) => x.role === 'system').map((x) => x.content).join('\n\n');
    const user = messages.filter((x) => x.role === 'user').map((x) => x.content).join('\n\n');
    const r = await client.messages.create({
      model: m, max_tokens: 16000,
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: user }],
    });
    await track(operation, r.model ?? m, r.usage);
    return parseJsonText(claudeText(r));
  };
  const vision: VisionCall = async (jpeg, prompt) => {
    const r = await client.messages.create({
      model, max_tokens: 4000,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg } },
        { type: 'text', text: prompt },
      ] }],
    });
    await track('stage3d_vision', r.model ?? model, r.usage);
    return parseJsonText(claudeText(r));
  };
  return { call, vision };
}
