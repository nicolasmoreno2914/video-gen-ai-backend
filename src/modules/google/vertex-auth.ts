/**
 * COPIA (no import entre repos) de cursia-backend `src/google/vertex-auth.ts` (2026-12-05), sin cambios de lógica.
 * Si se corrige algo aquí, corregirlo también allá.
 *
 * Gemini 2026-12 — acceso a Google Cloud (Vertex AI, Speech-to-Text) con una CUENTA DE SERVICIO, sin dependencias:
 * JWT RS256 firmado con `crypto` → token OAuth2 (`urn:ietf:params:oauth:grant-type:jwt-bearer`) → `Authorization: Bearer`.
 *
 * Por qué Vertex y no la clave de AI Studio: AI Studio es PREPAGO (saldo en cero → todas las claves se apagan a la vez);
 * Vertex usa la facturación de Google Cloud (pospago). Decisión D3 de Nicolas (2026-12-05).
 *
 * Entorno (nunca se loguea ningún valor):
 *  - GOOGLE_APPLICATION_CREDENTIALS  ruta del JSON de la cuenta de servicio (permisos 600, solo en el servidor);
 *  - GEMINI_VERTEX_PROJECT           proyecto (default: `project_id` del JSON);
 *  - GEMINI_VERTEX_LOCATION          región (default `global`);
 *  - GEMINI_VERTEX_BASE_URL          override SOLO para pruebas (servidor falso); guardado por provider-base-url-guard;
 *  - GOOGLE_OAUTH_TOKEN_URL          override SOLO para pruebas; guardado igual. El `token_uri` del JSON se ignora.
 * En Videogen la guarda es `google-base-url-guard.ts` (solo 127.0.0.1/localhost o el host oficial de Google).
 */
import { createSign } from 'crypto';
import { readFileSync, statSync } from 'fs';

export type Env = Record<string, string | undefined>;

export const GOOGLE_CREDENTIALS_ENV = 'GOOGLE_APPLICATION_CREDENTIALS';
export const GEMINI_VERTEX_PROJECT_ENV = 'GEMINI_VERTEX_PROJECT';
export const GEMINI_VERTEX_LOCATION_ENV = 'GEMINI_VERTEX_LOCATION';
export const GEMINI_VERTEX_BASE_URL_ENV = 'GEMINI_VERTEX_BASE_URL';
export const GOOGLE_OAUTH_TOKEN_URL_ENV = 'GOOGLE_OAUTH_TOKEN_URL';
export const GOOGLE_OAUTH_TOKEN_URL_DEFAULT = 'https://oauth2.googleapis.com/token';
export const GEMINI_VERTEX_LOCATION_DEFAULT = 'global';
export const GOOGLE_CLOUD_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
/** Renovar el token 2 min antes de que venza (Google lo da por 1 h). */
const TOKEN_SKEW_MS = 120_000;
const TOKEN_TIMEOUT_MS = 20_000;

export class GoogleAuthError extends Error {
  /** true = vale reintentar (red / 5xx del servidor de tokens); false = configuración rota (archivo, clave, permiso). */
  constructor(message: string, readonly retryable: boolean, readonly status: number | null = null) {
    super(message);
    this.name = 'GoogleAuthError';
  }
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
}

function trim(env: Env, k: string): string {
  return (env[k] ?? '').trim();
}

/** Región válida: `global` o `us-central1`, `southamerica-east1`… (nunca un host arbitrario). */
export function vertexLocation(env: Env): string {
  const v = trim(env, GEMINI_VERTEX_LOCATION_ENV) || GEMINI_VERTEX_LOCATION_DEFAULT;
  if (!/^(global|[a-z]{2,20}-[a-z]{2,20}[0-9]{1,2})$/.test(v)) throw new GoogleAuthError(`${GEMINI_VERTEX_LOCATION_ENV} inválida`, false);
  return v;
}

/** Host oficial de Vertex para la región (`global` → aiplatform.googleapis.com). */
export function vertexHost(location: string): string {
  return location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
}

function readServiceAccount(env: Env): ServiceAccount {
  const path = trim(env, GOOGLE_CREDENTIALS_ENV);
  if (!path) throw new GoogleAuthError(`${GOOGLE_CREDENTIALS_ENV} no configurada`, false);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    throw new GoogleAuthError(`no se pudo leer el archivo de ${GOOGLE_CREDENTIALS_ENV}`, false);
  }
  let j: any;
  try {
    j = JSON.parse(raw);
  } catch {
    throw new GoogleAuthError(`el archivo de ${GOOGLE_CREDENTIALS_ENV} no es JSON`, false);
  }
  if (!j || j.type !== 'service_account' || typeof j.client_email !== 'string' || typeof j.private_key !== 'string' || !j.private_key.includes('PRIVATE KEY')) {
    throw new GoogleAuthError(`el archivo de ${GOOGLE_CREDENTIALS_ENV} no es una clave de cuenta de servicio`, false);
  }
  return { client_email: j.client_email, private_key: j.private_key, project_id: typeof j.project_id === 'string' ? j.project_id : undefined };
}

/** Proyecto efectivo (env o el del JSON). Lanza si no hay ninguno válido. */
export function vertexProject(env: Env): string {
  const p = trim(env, GEMINI_VERTEX_PROJECT_ENV) || readServiceAccount(env).project_id || '';
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(p)) throw new GoogleAuthError(`${GEMINI_VERTEX_PROJECT_ENV} inválido o ausente`, false);
  return p;
}

/**
 * Qué falta para poder llamar a Google (nombres, nunca valores). [] = listo. No hace red: solo mira el archivo.
 * Un archivo con permisos de lectura para otros usuarios se reporta (la clave tiene que ser 600).
 */
export function googleAuthMissing(env: Env): string[] {
  const miss: string[] = [];
  const path = trim(env, GOOGLE_CREDENTIALS_ENV);
  if (!path) return [GOOGLE_CREDENTIALS_ENV];
  try {
    readServiceAccount(env);
    const mode = statSync(path).mode & 0o077;
    if (mode !== 0) miss.push(`${GOOGLE_CREDENTIALS_ENV}:permisos (debe ser 600)`);
  } catch {
    return [`${GOOGLE_CREDENTIALS_ENV}:archivo inválido`];
  }
  try {
    vertexProject(env);
  } catch {
    miss.push(GEMINI_VERTEX_PROJECT_ENV);
  }
  try {
    vertexLocation(env);
  } catch {
    miss.push(GEMINI_VERTEX_LOCATION_ENV);
  }
  return miss;
}

function b64url(s: string | Buffer): string {
  return Buffer.from(s).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** JWT firmado (RS256) para el intercambio por token. Puro salvo la firma. Exportado para las pruebas. */
export function signServiceAccountJwt(sa: { client_email: string; private_key: string }, audience: string, nowSec: number): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iss: sa.client_email, scope: GOOGLE_CLOUD_SCOPE, aud: audience, iat: nowSec, exp: nowSec + 3600 }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${b64url(signer.sign(sa.private_key))}`;
}

interface CachedToken {
  key: string;
  token: string;
  expiresAt: number;
}
let cache: CachedToken | null = null;
let inflight: { key: string; p: Promise<string> } | null = null;

/** Solo pruebas: olvida el token en memoria. */
export function resetGoogleTokenCacheForTests(): void {
  cache = null;
  inflight = null;
}

/**
 * Olvida el token cacheado (Vertex respondió 401: el token se revocó antes de vencer, p. ej. clave rotada o cuenta
 * deshabilitada). La próxima llamada pide uno nuevo en vez de fallar hasta el vencimiento (hasta ~58 min).
 */
export function invalidateGoogleToken(): void {
  cache = null;
}

/**
 * Token de acceso vigente (cacheado por proceso; una sola renovación a la vez). Lanza GoogleAuthError:
 * retryable=true para red / 5xx / 429 del servidor de tokens; false para archivo, clave o cuenta rotos (400/401/403).
 */
export async function googleAccessToken(env: Env, now: () => number = Date.now): Promise<string> {
  const sa = readServiceAccount(env);
  const tokenUrl = trim(env, GOOGLE_OAUTH_TOKEN_URL_ENV) || GOOGLE_OAUTH_TOKEN_URL_DEFAULT;
  const key = `${sa.client_email}|${tokenUrl}`;
  if (cache && cache.key === key && cache.expiresAt - TOKEN_SKEW_MS > now()) return cache.token;
  if (inflight && inflight.key === key) return inflight.p;
  const p = (async () => {
    const assertion = signServiceAccountJwt(sa, GOOGLE_OAUTH_TOKEN_URL_DEFAULT, Math.floor(now() / 1000));
    let res: Response;
    try {
      res = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      });
    } catch (err) {
      throw new GoogleAuthError(`token de Google: sin respuesta (${err instanceof Error ? err.name : 'error'})`, true);
    }
    if (!res.ok) {
      const retry = res.status === 429 || res.status >= 500;
      // El cuerpo de error de OAuth trae `error` + `error_description` (sin secretos); se recorta igual.
      let why = '';
      try {
        const j: any = await res.json();
        why = String(j?.error ?? '').slice(0, 60);
      } catch {
        /* sin cuerpo legible */
      }
      throw new GoogleAuthError(`token de Google: HTTP ${res.status}${why ? ` (${why})` : ''}`, retry, res.status);
    }
    let j: any;
    try {
      j = await res.json();
    } catch {
      throw new GoogleAuthError('token de Google: respuesta ilegible', true);
    }
    const token = typeof j?.access_token === 'string' ? j.access_token : '';
    const ttl = Number(j?.expires_in);
    if (!token || !Number.isFinite(ttl) || ttl <= 0) throw new GoogleAuthError('token de Google: respuesta sin access_token', true);
    cache = { key, token, expiresAt: now() + ttl * 1000 };
    return token;
  })();
  inflight = { key, p };
  try {
    return await p;
  } finally {
    if (inflight && inflight.p === p) inflight = null;
  }
}

/** URL `…:generateContent` de un modelo de Google en Vertex (respeta el override de pruebas). */
export function vertexGenerateContentUrl(env: Env, model: string): string {
  const location = vertexLocation(env);
  const project = vertexProject(env);
  const base = (trim(env, GEMINI_VERTEX_BASE_URL_ENV) || `https://${vertexHost(location)}`).replace(/\/+$/, '');
  return `${base}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}
