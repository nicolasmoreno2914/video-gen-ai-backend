/**
 * Gemini/Vertex 2026-12 (bloque C) — cliente mínimo de Google para Videogen (sin dependencias nuevas: `fetch`).
 *
 * - Texto / visión:   Vertex `generateContent` (JSON).
 * - Imagen:           Vertex `generateContent` con responseModalities=['IMAGE'] y aspecto 16:9.
 * - Voz:              Vertex `generateContent` con responseModalities=['AUDIO'] (PCM L16 24 kHz mono).
 * - Tiempos/palabra:  Speech-to-Text v2 `recognize` con enableWordTimeOffsets.
 *
 * Errores → GoogleApiError con `retryable`:
 *   429 / 5xx / red / timeout / respuesta ilegible → true (el servicio reintenta igual que hoy);
 *   400 / 403 / 404 / config rota (credenciales, host no permitido) → false (falla visible, nunca se degrada a OpenAI).
 * 401 → se invalida el token cacheado y se reintenta UNA vez con un token nuevo; si vuelve a dar 401 → false.
 * Nunca se loguean tokens, claves ni URLs completas.
 */
import {
  Env,
  GoogleAuthError,
  googleAccessToken,
  invalidateGoogleToken,
  vertexGenerateContentUrl,
  vertexProject,
} from './vertex-auth';
import { assertGoogleBaseUrlsSafe } from './google-config';

const REQUEST_TIMEOUT_MS = 180_000;

export class GoogleApiError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly status: number | null = null) {
    super(message);
    this.name = 'GoogleApiError';
  }
}

export function isNonRetryableGoogleError(err: unknown): boolean {
  return (err instanceof GoogleApiError || err instanceof GoogleAuthError) && !err.retryable;
}

export interface GoogleTextUsage {
  inputTokens: number;
  /** Tokens de salida facturables: respuesta + razonamiento (thoughtsTokenCount). */
  outputTokens: number;
}

export interface GoogleChatMessage {
  role: 'system' | 'user';
  content:
    | string
    | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
}

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
  thought?: boolean;
}

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  modelVersion?: string;
}

export interface SttWordTiming {
  text: string;
  start: number;
  end: number;
}

/** "1.200s" → 1.2 (formato Duration de Google). */
export function parseGoogleDuration(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return 0;
  const m = /^(-?\d+(?:\.\d+)?)s$/.exec(v.trim());
  return m ? Number(m[1]) : 0;
}

function dataUrlToInline(url: string): { mimeType: string; data: string } {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (!m) throw new GoogleApiError('imagen de entrada no es un data URL base64', false);
  return { mimeType: m[1], data: m[2] };
}

export class GoogleVertexClient {
  constructor(private readonly env: Env = process.env) {}

  // ─── Texto / visión ──────────────────────────────────────────────────────

  async generateText(opts: {
    model: string;
    messages: GoogleChatMessage[];
    temperature?: number;
    maxOutputTokens?: number;
    json?: boolean;
  }): Promise<{ text: string; usage: GoogleTextUsage; model: string; finishReason: string | null }> {
    const system = opts.messages.filter((m) => m.role === 'system').map((m) => (typeof m.content === 'string' ? m.content : ''));
    const contents = opts.messages
      .filter((m) => m.role === 'user')
      .map((m) => ({
        role: 'user',
        parts:
          typeof m.content === 'string'
            ? [{ text: m.content }]
            : m.content.map((p) => (p.type === 'text' ? { text: p.text } : { inlineData: dataUrlToInline(p.image_url.url) })),
      }));
    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
        ...(opts.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens } : {}),
        ...(opts.json ? { responseMimeType: 'application/json' } : {}),
      },
    };
    if (system.length) body.systemInstruction = { parts: [{ text: system.join('\n\n') }] };

    const res = await this.vertexGenerate(opts.model, body);
    const cand = res.candidates?.[0];
    const text = (cand?.content?.parts ?? []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
    const finishReason = cand?.finishReason ?? null;
    if (!text) {
      // Sin texto: bloqueo de seguridad (no reintentable) o respuesta vacía/cortada (reintentable)
      const blocked = finishReason === 'SAFETY' || finishReason === 'PROHIBITED_CONTENT' || finishReason === 'BLOCKLIST';
      throw new GoogleApiError(`Gemini no devolvió texto (finishReason=${finishReason ?? 'ninguno'})`, !blocked);
    }
    return { text, usage: this.textUsage(res), model: res.modelVersion || opts.model, finishReason };
  }

  // ─── Imagen ──────────────────────────────────────────────────────────────

  async generateImage(opts: { model: string; prompt: string; aspectRatio: string }): Promise<{
    data: Buffer;
    mimeType: string;
    usage: { inputTokens: number; outputImageTokens: number };
    model: string;
  }> {
    const res = await this.vertexGenerate(opts.model, {
      contents: [{ role: 'user', parts: [{ text: opts.prompt }] }],
      generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: opts.aspectRatio } },
    });
    const cand = res.candidates?.[0];
    const part = (cand?.content?.parts ?? []).find((p) => p.inlineData?.data && /^image\//.test(p.inlineData.mimeType ?? ''));
    if (!part?.inlineData?.data) {
      const blocked = cand?.finishReason === 'SAFETY' || cand?.finishReason === 'PROHIBITED_CONTENT' || cand?.finishReason === 'IMAGE_SAFETY';
      throw new GoogleApiError(`Gemini no devolvió imagen (finishReason=${cand?.finishReason ?? 'ninguno'})`, !blocked);
    }
    return {
      data: Buffer.from(part.inlineData.data, 'base64'),
      mimeType: part.inlineData.mimeType ?? 'image/png',
      usage: {
        inputTokens: res.usageMetadata?.promptTokenCount ?? 0,
        outputImageTokens: res.usageMetadata?.candidatesTokenCount ?? 0,
      },
      model: res.modelVersion || opts.model,
    };
  }

  // ─── Voz ─────────────────────────────────────────────────────────────────

  async synthesizeSpeech(opts: { model: string; voice: string; text: string }): Promise<{
    pcm: Buffer;
    sampleRate: number;
    usage: GoogleTextUsage;
    model: string;
  }> {
    const res = await this.vertexGenerate(opts.model, {
      contents: [{ role: 'user', parts: [{ text: opts.text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: opts.voice } } },
      },
    });
    const parts = res.candidates?.[0]?.content?.parts ?? [];
    const audioParts = parts.filter((p) => p.inlineData?.data && /^audio\//i.test(p.inlineData.mimeType ?? ''));
    if (!audioParts.length) {
      throw new GoogleApiError(`Gemini TTS no devolvió audio (finishReason=${res.candidates?.[0]?.finishReason ?? 'ninguno'})`, true);
    }
    const mime = audioParts[0].inlineData!.mimeType ?? '';
    if (!/l16|pcm/i.test(mime)) throw new GoogleApiError(`Gemini TTS devolvió un formato inesperado (${mime})`, false);
    const rate = Number(/rate=(\d+)/i.exec(mime)?.[1] ?? 24000);
    const pcm = Buffer.concat(audioParts.map((p) => Buffer.from(p.inlineData!.data!, 'base64')));
    if (pcm.length < 2) throw new GoogleApiError('Gemini TTS devolvió audio vacío', true);
    return { pcm, sampleRate: rate, usage: this.textUsage(res), model: res.modelVersion || opts.model };
  }

  // ─── Speech-to-Text v2 ───────────────────────────────────────────────────

  async recognizeWords(opts: { audio: Buffer; model: string; location: string; language: string }): Promise<{
    words: SttWordTiming[];
    billedSeconds: number;
  }> {
    const url = this.sttRecognizeUrl(opts.location);
    const json = (await this.postJson(url, {
      config: {
        autoDecodingConfig: {},
        model: opts.model,
        languageCodes: [opts.language],
        features: { enableWordTimeOffsets: true },
      },
      content: opts.audio.toString('base64'),
    })) as {
      results?: Array<{ alternatives?: Array<{ words?: Array<{ word?: string; startOffset?: string; endOffset?: string }> }> }>;
      metadata?: { totalBilledDuration?: string };
    };
    const words: SttWordTiming[] = [];
    for (const r of json.results ?? []) {
      for (const w of r.alternatives?.[0]?.words ?? []) {
        if (!w.word) continue;
        words.push({ text: w.word, start: parseGoogleDuration(w.startOffset), end: parseGoogleDuration(w.endOffset) });
      }
    }
    words.sort((a, b) => a.start - b.start || a.end - b.end);
    return { words, billedSeconds: parseGoogleDuration(json.metadata?.totalBilledDuration) };
  }

  sttRecognizeUrl(location: string): string {
    const project = this.guard(() => vertexProject(this.env));
    const host = location === 'global' ? 'speech.googleapis.com' : `${location}-speech.googleapis.com`;
    const base = ((this.env.GOOGLE_STT_BASE_URL ?? '').trim() || `https://${host}`).replace(/\/+$/, '');
    return `${base}/v2/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/recognizers/_:recognize`;
  }

  // ─── HTTP ────────────────────────────────────────────────────────────────

  private textUsage(res: GeminiResponse): GoogleTextUsage {
    const u = res.usageMetadata ?? {};
    return {
      inputTokens: u.promptTokenCount ?? 0,
      outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    };
  }

  private async vertexGenerate(model: string, body: unknown): Promise<GeminiResponse> {
    const url = this.guard(() => vertexGenerateContentUrl(this.env, model));
    return (await this.postJson(url, body)) as GeminiResponse;
  }

  /** Convierte errores de configuración (GoogleAuthError no reintentable) en GoogleApiError. */
  private guard<T>(fn: () => T): T {
    try {
      assertGoogleBaseUrlsSafe(this.env);
      return fn();
    } catch (err) {
      if (err instanceof GoogleAuthError) throw new GoogleApiError(err.message, err.retryable, err.status);
      throw new GoogleApiError(err instanceof Error ? err.message : String(err), false);
    }
  }

  private async token(): Promise<string> {
    try {
      return await googleAccessToken(this.env);
    } catch (err) {
      if (err instanceof GoogleAuthError) throw new GoogleApiError(err.message, err.retryable, err.status);
      throw new GoogleApiError(err instanceof Error ? err.message : String(err), true);
    }
  }

  private async postJson(url: string, body: unknown): Promise<unknown> {
    this.guard(() => undefined);
    for (let authAttempt = 1; authAttempt <= 2; authAttempt++) {
      const token = await this.token();
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        throw new GoogleApiError(`Google sin respuesta (${err instanceof Error ? err.name : 'error'})`, true);
      }
      if (res.status === 401 && authAttempt === 1) {
        // Token revocado antes de vencer: se pide uno nuevo una sola vez
        invalidateGoogleToken();
        continue;
      }
      if (!res.ok) {
        let detail = '';
        try {
          const j = (await res.json()) as { error?: { status?: string; message?: string } };
          detail = `${j?.error?.status ?? ''} ${String(j?.error?.message ?? '').slice(0, 200)}`.trim();
        } catch {
          /* sin cuerpo legible */
        }
        const retryable = res.status === 429 || res.status >= 500;
        throw new GoogleApiError(`Google HTTP ${res.status}${detail ? `: ${detail}` : ''}`, retryable, res.status);
      }
      try {
        return await res.json();
      } catch {
        throw new GoogleApiError('Google devolvió una respuesta ilegible', true, res.status);
      }
    }
    throw new GoogleApiError('Google HTTP 401 tras renovar el token', false, 401);
  }
}
