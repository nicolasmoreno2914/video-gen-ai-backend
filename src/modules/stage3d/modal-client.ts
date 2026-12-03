import { Logger } from '@nestjs/common';
import * as fs from 'fs';
import { priceModalGpu, PriceResult } from '../costs/cost-config';

// Cliente del servidor para dibujar una escena 3D en Modal (backend/modal/stage3d_render.py).
//
// Flujo: POST submit (HTML + duración) → call_id; luego GET result?call_id=… cada pocos segundos
// hasta recibir el MP4 (200), con tiempo límite total. Ninguna petición queda abierta minutos.
//
// Regla: NUNCA lanza. Ante cualquier problema (sin configuración, error de red, error del render,
// tiempo agotado, MP4 inválido) devuelve { ok: false, reason } y quien llama dibuja la escena
// `classic`. Así un video stage3d nunca falla por culpa del 3D.

export interface Stage3dModalConfig {
  submitUrl: string;
  resultUrl: string;
  /** Token de acceso de Modal (proxy auth): cabeceras Modal-Key / Modal-Secret. */
  key: string;
  secret: string;
  /** Tiempo límite total por escena (ms). Predeterminado: 90 s + 3 × duración. */
  timeoutMs?: number;
  pollMs?: number;
  fetchImpl?: typeof fetch;
}

export interface Stage3dRenderMetrics {
  frames: number;
  fps: number;
  workers: number;
  renderer: string;
  launch_seconds: number;
  frames_seconds: number;
  /** Segundos de contenedor medidos dentro de Modal (base del costo). */
  total_seconds: number;
  seconds_per_frame: number;
  bytes: number;
}

export type Stage3dRenderOutcome =
  | { ok: true; file: string; metrics: Stage3dRenderMetrics | null; cost: PriceResult; billedSeconds: number; wallSeconds: number }
  | { ok: false; reason: string; wallSeconds: number };

export interface Stage3dRenderRequest {
  html: string;
  duration: number;
  fps?: number;
}

const logger = new Logger('Stage3dModal');
const REQUEST_TIMEOUT_MS = 60_000;

/** Configuración desde variables de entorno; null si falta alguna (el 3D queda apagado). */
export function stage3dModalConfigFromEnv(env: NodeJS.ProcessEnv = process.env): Stage3dModalConfig | null {
  const submitUrl = env.STAGE3D_MODAL_SUBMIT_URL?.trim();
  const resultUrl = env.STAGE3D_MODAL_RESULT_URL?.trim();
  const key = env.STAGE3D_MODAL_KEY?.trim();
  const secret = env.STAGE3D_MODAL_SECRET?.trim();
  if (!submitUrl || !resultUrl || !key || !secret) return null;
  const timeoutMs = Number(env.STAGE3D_MODAL_TIMEOUT_MS);
  return { submitUrl, resultUrl, key, secret, timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined };
}

/** true si los bytes parecen un MP4 (caja `ftyp` al inicio). */
export function looksLikeMp4(buf: Buffer): boolean {
  return buf.length > 1024 && buf.subarray(4, 8).toString('latin1') === 'ftyp';
}

function parseMetrics(raw: string | null): Stage3dRenderMetrics | null {
  if (!raw) return null;
  try {
    const m = JSON.parse(raw) as Stage3dRenderMetrics;
    return typeof m.total_seconds === 'number' && Number.isFinite(m.total_seconds) ? m : null;
  } catch {
    return null;
  }
}

/** Segundos de arranque/apagado de contenedor que se suman al costo de cada escena. */
export function containerOverheadSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.STAGE3D_CONTAINER_OVERHEAD_SECONDS);
  return Number.isFinite(n) && n >= 0 && env.STAGE3D_CONTAINER_OVERHEAD_SECONDS?.trim() ? n : 22;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function renderStage3dScene(
  cfg: Stage3dModalConfig | null,
  req: Stage3dRenderRequest,
  outFile: string,
): Promise<Stage3dRenderOutcome> {
  const t0 = Date.now();
  const wall = () => Math.round((Date.now() - t0) / 100) / 10;
  const fail = (reason: string): Stage3dRenderOutcome => {
    logger.warn(`escena 3D no dibujada (${reason}); se usa classic`);
    return { ok: false, reason, wallSeconds: wall() };
  };
  if (!cfg) return fail('Modal no está configurado');
  if (!(req.duration > 0)) return fail('duración inválida');

  const doFetch = cfg.fetchImpl ?? fetch;
  const deadline = t0 + (cfg.timeoutMs ?? 90_000 + req.duration * 3_000);
  const pollMs = cfg.pollMs ?? 3_000;
  const headers = { 'Modal-Key': cfg.key, 'Modal-Secret': cfg.secret };
  const call = async (url: string, init: RequestInit): Promise<Response> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now())));
    try {
      return await doFetch(url, { ...init, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    const sub = await call(cfg.submitUrl, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ html: req.html, duration: req.duration, fps: req.fps ?? 30 }),
    });
    if (!sub.ok) return fail(`submit respondió ${sub.status}: ${(await sub.text()).slice(0, 200)}`);
    const { call_id: callId } = (await sub.json()) as { call_id?: string };
    if (!callId) return fail('submit no devolvió call_id');

    const url = `${cfg.resultUrl}${cfg.resultUrl.includes('?') ? '&' : '?'}call_id=${encodeURIComponent(callId)}`;
    while (Date.now() < deadline) {
      const res = await call(url, { method: 'GET', headers });
      if (res.status === 202) {
        await res.arrayBuffer().catch(() => undefined);
        await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
        continue;
      }
      if (!res.ok) return fail(`result respondió ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!looksLikeMp4(buf)) return fail(`la respuesta no es un MP4 (${buf.length} bytes)`);
      fs.writeFileSync(outFile, buf);
      const metrics = parseMetrics(res.headers.get('x-stage3d-metrics'));
      // Sin métricas se cobra el tiempo de espera completo (cota superior)
      const wallSeconds = wall();
      // Modal cobra también el arranque del contenedor y unos segundos encendido tras terminar
      // (medido 2026-12-03 contra la factura: ~22 s por contenedor). Se suma una holgura por escena; sin
      // métricas se cobra todo el tiempo de espera (cota superior).
      const billedSeconds = metrics ? metrics.total_seconds + containerOverheadSeconds() : wallSeconds;
      return { ok: true, file: outFile, metrics, cost: priceModalGpu(billedSeconds), billedSeconds, wallSeconds };
    }
    return fail('tiempo agotado esperando a Modal');
  } catch (e) {
    const err = e as Error;
    return fail(err.name === 'AbortError' || Date.now() >= deadline ? 'tiempo agotado esperando a Modal' : `error de red: ${err.message}`);
  }
}
