import type { AnatomyCandidate, AssetSearch, Candidate, S3dMesh } from './asset-library';

// Cliente de la biblioteca en Modal (app `videogen-assets`, backend/modal/assets_library.py): búsqueda en todo
// Objaverse y conversión de un modelo al estilo del motor. Usa el mismo token de Modal que el dibujo 3D.

export interface AssetClientConfig {
  searchUrl: string;
  prepareUrl: string;
  anatomySearchUrl: string;
  anatomyMeshUrl: string;
  key: string;
  secret: string;
  fetchImpl?: typeof fetch;
}

/** Configuración desde variables de entorno; null si falta alguna (la biblioteca queda en solo lectura). */
export function assetClientConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AssetClientConfig | null {
  // Una sola variable: los demás puntos web de la app se llaman igual salvo la función
  // (…-videogen-assets-search.modal.run → …-prepare-model, …-anatomy-search, …-anatomy-mesh)
  const searchUrl = env.STAGE3D_ASSETS_SEARCH_URL?.trim();
  const key = env.STAGE3D_MODAL_KEY?.trim();
  const secret = env.STAGE3D_MODAL_SECRET?.trim();
  // (también las URLs de prueba de `modal serve`: …-search-dev.us-east.modal.run)
  const m = searchUrl ? /^(.*)-search(-dev)?(\.(?:[a-z0-9-]+\.)?modal\.run)\/?$/.exec(searchUrl) : null;
  if (!searchUrl || !key || !secret || !m) return null;
  const fn = (name: string) => `${m[1]}-${name}${m[2] ?? ''}${m[3]}`;
  return { searchUrl, prepareUrl: fn('prepare-model'), anatomySearchUrl: fn('anatomy-search'), anatomyMeshUrl: fn('anatomy-mesh'), key, secret };
}

async function post<T>(cfg: AssetClientConfig, url: string, body: unknown, timeoutMs: number): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await (cfg.fetchImpl ?? fetch)(url, {
      method: 'POST',
      headers: { 'Modal-Key': cfg.key, 'Modal-Secret': cfg.secret, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`${url.split('/').pop()} respondió ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export function modalAssetSearch(cfg: AssetClientConfig): AssetSearch {
  return {
    async search(queries: string[], k: number): Promise<Candidate[][]> {
      const r = await post<{ results: Candidate[][] }>(cfg, cfg.searchUrl, { queries, k }, 90_000);
      return r.results ?? [];
    },
    async prepare(c: Candidate): Promise<S3dMesh> {
      return post<S3dMesh>(cfg, cfg.prepareUrl, { uid: c.uid, path: c.path }, 200_000);
    },
    async anatomySearch(queries: string[], k: number): Promise<AnatomyCandidate[][]> {
      const r = await post<{ results: AnatomyCandidate[][] }>(cfg, cfg.anatomySearchUrl, { queries, k }, 90_000);
      return r.results ?? [];
    },
    async anatomyMesh(id: string): Promise<S3dMesh & { name: string; credit: string }> {
      return post(cfg, cfg.anatomyMeshUrl, { id }, 200_000);
    },
  };
}
