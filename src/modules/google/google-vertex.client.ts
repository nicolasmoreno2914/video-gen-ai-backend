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
 * Bloqueo de seguridad (SAFETY/IMAGE_SAFETY/PROHIBITED…) → `blocked=true`, no reintentable: el servicio decide
 * (imagen: escena sin imagen; texto: falla visible).
 * Respuesta cortada (finishReason MAX_TOKENS) → error explícito reintentable, nunca texto truncado.
 *
 * Cobro: toda respuesta HTTP 200 de Google ya está facturada. `onUsage` se llama JUSTO después de recibirla, antes
 * de validar nada, para que el uso quede registrado aunque luego la respuesta se descarte (vacía, cortada, JSON
 * inválido, bloqueada).
 *
 * Fix round 1 — reglas de Gemini 3 (texto):
 *  - thinkingConfig.thinkingLevel='low' y una RESERVA de tokens de razonamiento sumada a maxOutputTokens
 *    (VIDEOGEN_GEMINI_THINKING_RESERVE_TOKENS, default 4096): el razonamiento cuenta como salida y sin reserva se
 *    comería el presupuesto del JSON.
 *  - temperatura 1.0 siempre (guía de Google para Gemini 3: bajarla puede causar bucles o peor rendimiento); el JSON
 *    lo garantiza responseMimeType=application/json, no la temperatura.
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
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status: number | null = null,
    /** true = Google bloqueó el contenido por seguridad (no reintentable, pero no es config rota). */
    readonly blocked = false,
    /** true = la respuesta se cortó por MAX_TOKENS (reintentable con más presupuesto). */
    readonly truncated = false,
  ) {
    super(message);
    this.name = 'GoogleApiError';
  }
}

export function isGoogleSafetyBlock(err: unknown): boolean {
  return err instanceof GoogleApiError && err.blocked;
}

export function isGoogleTruncation(err: unknown): boolean {
  return err instanceof GoogleApiError && err.truncated;
}

const BLOCK_REASONS = /SAFETY|PROHIBITED|BLOCKLIST|RECITATION|SPII/;
export const GEMINI_TEXT_TEMPERATURE = 1.0;
export const DEFAULT_THINKING_RESERVE_TOKENS = 4096;

/** Uso de una respuesta ya facturada (tokens, o segundos en STT). */
export interface GoogleBilledUsage {
  inputTokens: number;
  outputTokens: number;
  model: string;
  /** Solo STT. */
  billedSeconds?: number;
}
export type OnGoogleUsage = (u: GoogleBilledUsage) => Promise<void>;

export function isNonRetryableGoogleError(err: unknown): boolean {
  return (err instanceof GoogleApiError || err instanceof GoogleAuthError) && !err.retryable;
}

export interface GoogleTextUsage {
  inputTokens: number;
  /** Tokens de salida facturables: respuesta + razonamiento (thoughtsTokenCount). */
  outputTokens: number;
}

export interface GoogleChatMessage {
  role: 'system' | 'user' | 'assistant';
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
  promptFeedback?: { blockReason?: string };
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

/** PCM 16 bits mono de una parte de audio de Gemini TTS (L16 crudo o WAV completo). Lanza GoogleApiError no reintentable. */
export function decodeGeminiAudio(mime: string, b: Buffer): { pcm: Buffer; sampleRate: number; bigEndian: boolean } {
  const bad = (why: string) => new GoogleApiError(`Gemini TTS devolvió un formato inesperado (${why})`, false);
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE') {
    let off = 12;
    let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
    let data: Buffer | null = null;
    while (off + 8 <= b.length) {
      const id = b.toString('latin1', off, off + 4);
      const size = b.readUInt32LE(off + 4);
      const start = off + 8;
      const end = Math.min(b.length, start + size);
      if (id === 'fmt ' && end - start >= 16) {
        fmt = { format: b.readUInt16LE(start), channels: b.readUInt16LE(start + 2), rate: b.readUInt32LE(start + 4), bits: b.readUInt16LE(start + 14) };
      } else if (id === 'data') {
        // 0 / 0xFFFFFFFF = tamaño desconocido (WAV en streaming) → hasta el final; uno mayor que lo recibido = truncado.
        const open = size === 0 || size === 0xffffffff;
        if (!open && start + size > b.length) throw bad(`WAV truncado (${b.length - start} de ${size} bytes)`);
        data = b.subarray(start, open ? b.length : end);
        if (data.length % 2 !== 0) throw bad('WAV con un número impar de bytes de audio');
        break;
      }
      off = start + size + (size % 2);
    }
    if (!fmt || !data) throw bad(`${mime || 'WAV'} sin fmt/data`);
    if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels !== 1) throw bad(`WAV formato ${fmt.format}, ${fmt.bits} bits, ${fmt.channels} canales`);
    if (!(fmt.rate >= 8000 && fmt.rate <= 96000)) throw bad(`WAV a ${fmt.rate} Hz`);
    return { pcm: data, sampleRate: fmt.rate, bigEndian: false };
  }
  if (!/l16|pcm/i.test(mime)) throw bad(mime);
  // Docs de Gemini TTS: PCM 16 bits little-endian. Si algún día el mimeType declara big-endian, se respeta.
  return { pcm: b, sampleRate: Number(/rate=(\d+)/i.exec(mime)?.[1] ?? 24000), bigEndian: /endian(ness)?=big|big-endian/i.test(mime) };
}

export class GoogleVertexClient {
  constructor(private readonly env: Env = process.env) {}

  // ─── Texto / visión ──────────────────────────────────────────────────────

  /** Reserva de tokens de razonamiento que se suma a maxOutputTokens. */
  thinkingReserve(): number {
    const n = Number((this.env.VIDEOGEN_GEMINI_THINKING_RESERVE_TOKENS ?? '').trim() || NaN);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_THINKING_RESERVE_TOKENS;
  }

  async generateText(opts: {
    model: string;
    messages: GoogleChatMessage[];
    /** Se ignora: Gemini 3 va siempre a 1.0 (ver cabecera). Se acepta para no cambiar la firma de los servicios. */
    temperature?: number;
    /** Tokens para la RESPUESTA; la reserva de razonamiento se suma aparte. */
    maxOutputTokens?: number;
    json?: boolean;
    onUsage?: OnGoogleUsage;
  }): Promise<{ text: string; usage: GoogleTextUsage; model: string; finishReason: string | null }> {
    const system: string[] = [];
    const contents: Array<{ role: string; parts: unknown[] }> = [];
    for (const m of opts.messages) {
      const parts =
        typeof m.content === 'string'
          ? [{ text: m.content }]
          : m.content.map((p) => (p.type === 'text' ? { text: p.text } : { inlineData: dataUrlToInline(p.image_url.url) }));
      if (m.role === 'system') {
        system.push(typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n'));
      } else if (m.role === 'user' || m.role === 'assistant') {
        // Gemini llama «model» al turno del asistente
        contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
      } else {
        throw new GoogleApiError(`rol de mensaje no soportado por Gemini: ${String((m as { role?: unknown }).role)}`, false);
      }
    }
    if (!contents.length) throw new GoogleApiError('Gemini necesita al menos un mensaje de usuario', false);
    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        temperature: GEMINI_TEXT_TEMPERATURE,
        ...(opts.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens + this.thinkingReserve() } : {}),
        thinkingConfig: { thinkingLevel: 'low' },
        ...(opts.json ? { responseMimeType: 'application/json' } : {}),
      },
    };
    if (system.length) body.systemInstruction = { parts: [{ text: system.join('\n\n') }] };

    const res = await this.vertexGenerate(opts.model, body);
    const usage = this.textUsage(res);
    const model = res.modelVersion || opts.model;
    await opts.onUsage?.({ ...usage, model });
    const cand = res.candidates?.[0];
    const finishReason = cand?.finishReason ?? res.promptFeedback?.blockReason ?? null;
    if (finishReason && BLOCK_REASONS.test(finishReason)) {
      throw new GoogleApiError(`Gemini bloqueó la respuesta (finishReason=${finishReason})`, false, null, true);
    }
    if (finishReason === 'MAX_TOKENS') {
      throw new GoogleApiError(
        `respuesta cortada (MAX_TOKENS: ${usage.outputTokens} tokens de salida incl. razonamiento)`, true, null, false, true,
      );
    }
    const text = (cand?.content?.parts ?? []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
    if (!text) throw new GoogleApiError(`Gemini no devolvió texto (finishReason=${finishReason ?? 'ninguno'})`, true);
    return { text, usage, model, finishReason };
  }

  // ─── Imagen ──────────────────────────────────────────────────────────────

  async generateImage(opts: { model: string; prompt: string; aspectRatio: string; onUsage?: OnGoogleUsage }): Promise<{
    data: Buffer;
    mimeType: string;
    usage: { inputTokens: number; outputImageTokens: number };
    model: string;
  }> {
    const res = await this.vertexGenerate(opts.model, {
      contents: [{ role: 'user', parts: [{ text: opts.prompt }] }],
      generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: opts.aspectRatio } },
    });
    const imgUsage = { inputTokens: res.usageMetadata?.promptTokenCount ?? 0, outputTokens: res.usageMetadata?.candidatesTokenCount ?? 0 };
    await opts.onUsage?.({ ...imgUsage, model: res.modelVersion || opts.model });
    const cand = res.candidates?.[0];
    const reason = cand?.finishReason ?? res.promptFeedback?.blockReason ?? null;
    const part = (cand?.content?.parts ?? []).find((p) => p.inlineData?.data && /^image\//.test(p.inlineData.mimeType ?? ''));
    if (!part?.inlineData?.data) {
      const blocked = !!reason && BLOCK_REASONS.test(reason);
      throw new GoogleApiError(`Gemini no devolvió imagen (finishReason=${reason ?? 'ninguno'})`, !blocked, null, blocked);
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

  async synthesizeSpeech(opts: { model: string; voice: string; text: string; onUsage?: OnGoogleUsage }): Promise<{
    pcm: Buffer;
    sampleRate: number;
    /** Orden de bytes del PCM según el mimeType (Google entrega little-endian salvo que el mimeType diga otra cosa). */
    bigEndian: boolean;
    finishReason: string | null;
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
    const ttsUsage = this.textUsage(res);
    await opts.onUsage?.({ ...ttsUsage, model: res.modelVersion || opts.model });
    const finishReason = res.candidates?.[0]?.finishReason ?? res.promptFeedback?.blockReason ?? null;
    if (finishReason && BLOCK_REASONS.test(finishReason)) {
      throw new GoogleApiError(`Gemini TTS bloqueó el texto (finishReason=${finishReason})`, false, null, true);
    }
    if (finishReason && finishReason !== 'STOP') {
      // MAX_TOKENS u otro corte: el audio estaría incompleto
      throw new GoogleApiError(`Gemini TTS no terminó el audio (finishReason=${finishReason})`, true);
    }
    const parts = res.candidates?.[0]?.content?.parts ?? [];
    const audioParts = parts.filter((p) => p.inlineData?.data && /^audio\//i.test(p.inlineData.mimeType ?? ''));
    if (!audioParts.length) {
      throw new GoogleApiError(`Gemini TTS no devolvió audio (finishReason=${res.candidates?.[0]?.finishReason ?? 'ninguno'})`, true);
    }
    // Vertex entrega PCM crudo (audio/L16;…;rate=24000) o un WAV COMPLETO (audio/wav: gemini-3.8-flash-lite-tts,
    // verificado contra Vertex real el 2026-12-06). El WAV se decodifica (cabecera fuera, tasa de la cabecera); un WAV que
    // no sea PCM 16 bits mono, o partes con tasas/orden distintos, es un error visible no reintentable.
    const decoded = audioParts.map((p) => decodeGeminiAudio(p.inlineData!.mimeType ?? '', Buffer.from(p.inlineData!.data!, 'base64')));
    const rate = decoded[0].sampleRate;
    const bigEndian = decoded[0].bigEndian;
    if (decoded.some((d) => d.sampleRate !== rate || d.bigEndian !== bigEndian)) {
      throw new GoogleApiError('Gemini TTS devolvió partes de audio con formatos distintos', false);
    }
    const pcm = Buffer.concat(decoded.map((d) => d.pcm));
    if (pcm.length < 2) throw new GoogleApiError('Gemini TTS devolvió audio vacío', true);
    return { pcm, sampleRate: rate, bigEndian, finishReason, usage: ttsUsage, model: res.modelVersion || opts.model };
  }

  // ─── Speech-to-Text v2 ───────────────────────────────────────────────────

  async recognizeWords(opts: { audio: Buffer; model: string; location: string; language: string; onUsage?: OnGoogleUsage }): Promise<{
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
    const billedSeconds = parseGoogleDuration(json.metadata?.totalBilledDuration);
    await opts.onUsage?.({ inputTokens: 0, outputTokens: 0, model: opts.model, billedSeconds });
    const words: SttWordTiming[] = [];
    for (const r of json.results ?? []) {
      for (const w of r.alternatives?.[0]?.words ?? []) {
        if (!w.word) continue;
        words.push({ text: w.word, start: parseGoogleDuration(w.startOffset), end: parseGoogleDuration(w.endOffset) });
      }
    }
    words.sort((a, b) => a.start - b.start || a.end - b.end);
    return { words, billedSeconds };
  }

  sttRecognizeUrl(location: string): string {
    const project = this.guard(() => vertexProject(this.env));
    if (!/^(global|us|eu|[a-z]{2,20}-[a-z]{2,20}[0-9]{1,2})$/.test(location)) {
      throw new GoogleApiError('ubicación de Speech-to-Text inválida', false);
    }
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
