/**
 * Gemini/Vertex 2026-12 (bloque C) — interruptores por pieza de Videogen y guarda de hosts de Google.
 *
 * Cada pieza elige su proveedor por variable de entorno:
 *  - VIDEOGEN_SCRIPT_PROVIDER  guion + llamadas JSON/visión de ai.service
 *  - VIDEOGEN_IMAGE_PROVIDER   imágenes de escena/portada + verificación por visión (dalle.service)
 *  - VIDEOGEN_VOICE_PROVIDER   voz de las escenas (openai-tts.service)
 *  - VIDEOGEN_STT_PROVIDER     tiempos por palabra (audio-alignment.service)
 * Vacío u `openai` = comportamiento de hoy (byte a byte); `google` = Vertex AI / Speech-to-Text v2;
 * cualquier otro valor = el proceso NO arranca (nunca se adivina un proveedor).
 *
 * Guarda de hosts (decisión del brief C): las overrides GEMINI_VERTEX_BASE_URL / GOOGLE_OAUTH_TOKEN_URL /
 * GOOGLE_STT_BASE_URL solo aceptan 127.0.0.1 / localhost / [::1] (servidor falso de pruebas, y NUNCA con
 * NODE_ENV=production) o el host oficial de Google por https. Cualquier otro host → error al arrancar y también al llamar (nunca se manda el token a otro lado).
 * El log nunca incluye la URL completa (solo esquema + host).
 */
import { googleAuthMissing } from './vertex-auth';

export type Env = Record<string, string | undefined>;
export type ProviderChoice = 'openai' | 'google';

export const PROVIDER_SWITCHES = [
  'VIDEOGEN_SCRIPT_PROVIDER',
  'VIDEOGEN_IMAGE_PROVIDER',
  'VIDEOGEN_VOICE_PROVIDER',
  'VIDEOGEN_STT_PROVIDER',
] as const;

// Modelos por defecto (ids de Vertex). Fuentes en el reporte del bloque C.
export const DEFAULT_GEMINI_TEXT_MODEL = 'gemini-3.8-flash';
// Id verificado en la ficha de Vertex «Gemini Nano Banana 2.1» (ubicación: solo `global`):
// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/models/gemini/nano-banana-2-1
export const DEFAULT_GEMINI_IMAGE_MODEL = 'gemini-nano-banana-2.1';
// Mismo modelo de voz que Cursia (un solo hablante)
export const DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export const DEFAULT_GEMINI_TTS_VOICE = 'Kore';
// Speech-to-Text v2: el modelo `long` admite tiempos por palabra en la ubicación `global`
export const DEFAULT_GOOGLE_STT_MODEL = 'long';
export const DEFAULT_GOOGLE_STT_LOCATION = 'global';
export const DEFAULT_GOOGLE_STT_LANGUAGE = 'es-US';

export interface GoogleProvidersConfig {
  scriptProvider: ProviderChoice;
  imageProvider: ProviderChoice;
  voiceProvider: ProviderChoice;
  sttProvider: ProviderChoice;
  textModel: string;
  imageModel: string;
  ttsModel: string;
  ttsVoice: string;
  sttModel: string;
  sttLocation: string;
  sttLanguage: string;
}

/** Vacío/`openai` → openai; `google` → google; otro valor → lanza (error de arranque). */
export function resolveProvider(env: Env, name: string): ProviderChoice {
  const v = (env[name] ?? '').trim().toLowerCase();
  if (v === '' || v === 'openai') return 'openai';
  if (v === 'google') return 'google';
  throw new Error(`${name} inválido: debe ser vacío, "openai" o "google"`);
}

/** Hosts oficiales por override (https). `*-` = una región (`us-central1-…`). */
export const GOOGLE_OFFICIAL_HOSTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  GEMINI_VERTEX_BASE_URL: ['aiplatform.googleapis.com', '*-aiplatform.googleapis.com'],
  GOOGLE_OAUTH_TOKEN_URL: ['oauth2.googleapis.com'],
  GOOGLE_STT_BASE_URL: ['speech.googleapis.com', '*-speech.googleapis.com'],
});

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function officialHostMatches(hostname: string, hosts: readonly string[]): boolean {
  const h = hostname.toLowerCase();
  return hosts.some((x) => {
    if (x.startsWith('*-')) {
      const suffix = x.slice(1);
      // Región (`us-central1`) o multirregión de Speech (`us`, `eu`)
      return h.endsWith(suffix) && /^([a-z]{2,20}-[a-z]{2,20}[0-9]{1,2}|us|eu)$/.test(h.slice(0, -suffix.length));
    }
    return h === x;
  });
}

/** `scheme://host[:port]` sin credenciales ni ruta; `<invalid>` si no se puede parsear. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '<invalid>';
  }
}

/** Devuelve el motivo por el que una override no es aceptable, o null si es aceptable (o no está puesta). */
export function googleBaseUrlProblem(env: Env, key: keyof typeof GOOGLE_OFFICIAL_HOSTS): string | null {
  const raw = (env[key] ?? '').trim();
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `${key}→<invalid> (no es una URL)`;
  }
  if (u.username || u.password) return `${key}→${redactUrl(raw)} (credenciales en la URL)`;
  if (LOCAL_HOSTS.has(u.hostname.toLowerCase())) {
    if ((env.NODE_ENV ?? '').trim() === 'production') return `${key}→${redactUrl(raw)} (localhost no permitido en producción)`;
    return u.protocol === 'http:' || u.protocol === 'https:' ? null : `${key}→${redactUrl(raw)} (esquema no soportado)`;
  }
  if (u.protocol !== 'https:') return `${key}→${redactUrl(raw)} (sin https)`;
  if (u.port && u.port !== '443') return `${key}→${redactUrl(raw)} (puerto no oficial)`;
  if (!officialHostMatches(u.hostname, GOOGLE_OFFICIAL_HOSTS[key])) return `${key}→${redactUrl(raw)} (host no oficial)`;
  return null;
}

/** Lanza si alguna override de Google apunta a un host no permitido. */
export function assertGoogleBaseUrlsSafe(env: Env): void {
  const problems = (Object.keys(GOOGLE_OFFICIAL_HOSTS) as Array<keyof typeof GOOGLE_OFFICIAL_HOSTS>)
    .map((k) => googleBaseUrlProblem(env, k))
    .filter((p): p is string => !!p);
  if (problems.length) {
    throw new Error(
      `GOOGLE_BASE_URL_NOT_ALLOWED: overrides de Google hacia hosts no permitidos: ${problems.join(', ')}. ` +
      'Solo 127.0.0.1/localhost (pruebas) o el host oficial de Google por https.',
    );
  }
}

/**
 * Configuración de proveedores (se llama desde configuration.ts al arrancar). Lanza si un interruptor es inválido,
 * si una override apunta a un host no permitido, o si alguna pieza usa Google y falta la cuenta de servicio.
 */
export function loadGoogleProvidersConfig(env: Env): GoogleProvidersConfig {
  const cfg: GoogleProvidersConfig = {
    scriptProvider: resolveProvider(env, 'VIDEOGEN_SCRIPT_PROVIDER'),
    imageProvider: resolveProvider(env, 'VIDEOGEN_IMAGE_PROVIDER'),
    voiceProvider: resolveProvider(env, 'VIDEOGEN_VOICE_PROVIDER'),
    sttProvider: resolveProvider(env, 'VIDEOGEN_STT_PROVIDER'),
    textModel: env.VIDEOGEN_GEMINI_TEXT_MODEL?.trim() || DEFAULT_GEMINI_TEXT_MODEL,
    imageModel: env.VIDEOGEN_GEMINI_IMAGE_MODEL?.trim() || DEFAULT_GEMINI_IMAGE_MODEL,
    ttsModel: env.VIDEOGEN_GEMINI_TTS_MODEL?.trim() || DEFAULT_GEMINI_TTS_MODEL,
    ttsVoice: env.GEMINI_TTS_VOICE?.trim() || DEFAULT_GEMINI_TTS_VOICE,
    sttModel: env.VIDEOGEN_GOOGLE_STT_MODEL?.trim() || DEFAULT_GOOGLE_STT_MODEL,
    sttLocation: env.VIDEOGEN_GOOGLE_STT_LOCATION?.trim() || DEFAULT_GOOGLE_STT_LOCATION,
    sttLanguage: env.VIDEOGEN_GOOGLE_STT_LANGUAGE?.trim() || DEFAULT_GOOGLE_STT_LANGUAGE,
  };
  assertGoogleBaseUrlsSafe(env);
  const usesGoogle = [cfg.scriptProvider, cfg.imageProvider, cfg.voiceProvider, cfg.sttProvider].includes('google');
  if (usesGoogle) {
    const missing = googleAuthMissing(env);
    if (missing.length) {
      throw new Error(`Proveedor Google elegido pero falta configuración de Vertex: ${missing.join(', ')}`);
    }
    if (!/^(global|us|eu|[a-z]{2,20}-[a-z]{2,20}[0-9]{1,2})$/.test(cfg.sttLocation)) {
      throw new Error('VIDEOGEN_GOOGLE_STT_LOCATION inválida');
    }
  }
  return cfg;
}
