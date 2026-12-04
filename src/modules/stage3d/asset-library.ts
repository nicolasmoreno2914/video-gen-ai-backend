import { Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import type { Browser } from 'puppeteer';
import type { VisionCall } from '../ai/motion-director';

// Biblioteca de conceptos 3D (fase 1, docs/video3d/BIBLIOTECA.md). Para una entidad de la narración
// ("tensiómetro" / "blood pressure monitor"):
//  1. ¿Ya está en la biblioteca? → se usa (sin costo).
//  2. Si no: búsqueda semántica en todo Objaverse (Modal), se convierten los 3 mejores candidatos al estilo del
//     motor, se dibujan y la revisión visual elige el que de verdad es eso (o ninguno).
//  3. El aprobado queda guardado para siempre; si ninguno sirve, se anota y la escena usa una tarjeta.
// Anatomía: nunca de Objaverse (exactitud en salud); solo de la fuente curada (BodyParts3D).

export interface Entity3d {
  /** Como lo dice la narración ("tensiómetro"). */
  es: string;
  /** Búsqueda en inglés ("blood pressure monitor with cuff"). */
  en: string;
  /** Parte del cuerpo humano (corazón, arterias…): solo fuentes curadas. */
  anatomy?: boolean;
}

export interface S3dMesh {
  /** c: color, p: posiciones, i: triángulos; n: nombre de la parte (anatomía: "left ventricle"…). */
  groups: Array<{ c: string; p: string; i: string; n?: string }>;
  size: [number, number, number];
  faces?: number;
}

export interface ConceptRow {
  key: string;
  label_es: string;
  query_en: string;
  status: string;
  source: string | null;
  source_id: string | null;
  license: string | null;
  author: string | null;
  title: string | null;
  url: string | null;
  mesh_path: string | null;
  anatomy: boolean;
  updated_at?: Date;
}

export interface ConceptStore {
  get(key: string): Promise<ConceptRow | null>;
  save(row: ConceptRow): Promise<void>;
}

export interface Candidate {
  uid: string;
  name: string;
  caption?: string | null;
  license: string;
  author: string;
  url: string;
  path: string;
  faces: number;
  score: number;
}

export interface AnatomyCandidate { id: string; name: string; elements: number; score: number }

export interface AssetSearch {
  search(queries: string[], k: number): Promise<Candidate[][]>;
  prepare(c: Candidate): Promise<S3dMesh>;
  /** Anatomía curada (BodyParts3D). */
  anatomySearch?(queries: string[], k: number): Promise<AnatomyCandidate[][]>;
  anatomyMesh?(id: string): Promise<S3dMesh & { name: string; credit: string }>;
}

/**
 * Fase 2: crear con IA un objeto que no está en la biblioteca (solo objetos, nunca anatomía). El proveedor
 * (API o modelo abierto) devuelve la malla ya convertida al estilo del motor; la revisión visual decide igual.
 */
export interface AssetGenerator {
  /** Nombre del proveedor y licencia de lo generado (para el registro y los créditos). */
  readonly name: string;
  readonly license: string;
  generate(e: Entity3d): Promise<S3dMesh>;
}

export interface ResolvedConcept {
  key: string;
  label: string;
  mesh: S3dMesh;
  credit: { title: string; author: string; url: string; license: string } | null;
}

const LICENSE_NAMES: Record<string, string> = { by: 'CC BY 4.0', cc0: 'CC0 1.0', 'cc-by-4.0': 'CC BY 4.0' };
/** Tras este tiempo, un concepto que no se encontró se vuelve a buscar (la biblioteca y el índice cambian). */
const RETRY_NONE_MS = 14 * 24 * 3600_000;
const CANDIDATES = 3;
const MIN_SCORE = 0.55;
/** La anatomía exige un nombre casi igual ("human heart" → "heart"): mejor una tarjeta que el órgano equivocado. */
const ANATOMY_MIN_SCORE = 0.72;

/** "human lungs anatomy model" puntúa bajo contra los nombres de BodyParts3D ("left lung"): se busca también
 *  sin las palabras de relleno, sin lo que va después de "with" y en singular. */
export function anatomyQueries(en: string): string[] {
  const base = en.toLowerCase().split(/\b(?:with|showing|and its|by|blocked|in the|during)\b/)[0]
    .replace(/\b(?:human|anatomy|anatomical|model|3d|organ|realistic|of the body|diagram|network|illustration|cross section)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const single = base.replace(/\b(\w{3,}?)s\b/g, (w, stem: string) => (/(ss|us|is)$/.test(w) ? w : stem));
  return [...new Set([en, base, single].filter(Boolean))];
}

/** Clave estable de un concepto: la búsqueda en inglés en minúsculas, sin tildes ni signos. */
export function conceptKey(en: string): string {
  return en.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '').slice(0, 50) || 'objeto';
}

export const VERIFY_PROMPT = (e: Entity3d, n: number) =>
  `Ves ${n} objetos 3D (numerados de izquierda a derecha, estilo de colores planos y pocos polígonos). ¿Cuál se ` +
  `reconoce claramente como "${e.es}" (${e.en}) para mostrarlo en un video educativo? Debe ser ESE objeto, completo, ` +
  'reconocible y sin nada más (no una escena, no un personaje si se pide un objeto, no otra cosa parecida). ' +
  'Un estudiante debe reconocerlo sin explicación: una pieza suelta o un fragmento que no se entiende solo no sirve. ' +
  `Responde SOLO JSON: {"pick": 1..${n} o 0 si ninguno sirve, "reason": "una frase"}`;

/** Página de una sola miniatura: el modelo de frente en 3/4, fondo claro. */
export function thumbHtml(threeJs: string, modelsJs: string, mesh: S3dMesh): string {
  return `<!doctype html><html><body style="margin:0;background:#F1F5F9"><canvas id="c" width="512" height="512"></canvas>
<script>${threeJs}</script><script>window.S3D={};</script><script>${modelsJs}</script><script>
const THREE=window.THREE;const r=new THREE.WebGLRenderer({canvas:document.getElementById('c'),antialias:true,preserveDrawingBuffer:true});
r.setClearColor('#F1F5F9');const s=new THREE.Scene();s.add(new THREE.HemisphereLight('#ffffff','#94A3B8',1.6));
const d=new THREE.DirectionalLight('#ffffff',1.6);d.position.set(3,5,4);s.add(d);
const kit={mat:(c,o)=>new THREE.MeshStandardMaterial(Object.assign({color:c,roughness:.85,flatShading:true},o||{})),cyl:()=>new THREE.Group()};
const g=S3D.models.build({THREE,kit},${JSON.stringify(mesh)},{world:true,size:'medium'});s.add(g);
const b=new THREE.Box3().setFromObject(g),c=b.getCenter(new THREE.Vector3()),z=b.getSize(new THREE.Vector3()).length();
const cam=new THREE.PerspectiveCamera(35,1,.01,100);cam.position.set(c.x+z*.9,c.y+z*.55,c.z+z*1.25);cam.lookAt(c);
r.render(s,cam);window.__done=true;</script></body></html>`;
}

/** Une miniaturas JPEG en una fila (para que la revisión visual compare los candidatos de una vez). */
export function rowHtml(jpegs: string[]): string {
  return `<html><body style="margin:0;display:flex;background:#fff">${jpegs.map((j, i) =>
    `<div style="position:relative"><img src="data:image/jpeg;base64,${j}" style="width:512px;height:512px;display:block">` +
    `<div style="position:absolute;left:12px;top:8px;font:700 44px sans-serif;color:#0F172A">${i + 1}</div></div>`).join('')}</body></html>`;
}

export class AssetLibrary {
  private readonly pending = new Map<string, Promise<ResolvedConcept | null>>();

  constructor(
    private readonly deps: {
      store: ConceptStore;
      search: AssetSearch | null;
      vision: VisionCall | null;
      /** Dibuja HTML y devuelve un JPEG en base64 (tamaño fijo). */
      shot: (html: string, size: { width: number; height: number }) => Promise<string>;
      dir: string;
      threeJs: string;
      modelsJs: string;
      logger: Logger;
      jobId: string;
      /** Fase 2 (opcional): crear lo que no esté; con un tope de objetos nuevos por video. */
      generator?: AssetGenerator | null;
      maxGenerated?: number;
    },
  ) {}

  private generated = 0;

  private meshFile(key: string): string {
    return path.join(this.deps.dir, `${key}.json`);
  }

  private load(row: ConceptRow): ResolvedConcept | null {
    if (row.status !== 'approved' || !row.mesh_path || !fs.existsSync(row.mesh_path)) return null;
    const mesh = JSON.parse(fs.readFileSync(row.mesh_path, 'utf8')) as S3dMesh;
    const credit = row.license?.startsWith('CC BY')
      ? { title: row.title ?? row.key, author: row.author ?? '', url: row.url ?? '', license: row.license }
      : null;
    return { key: row.key, label: row.label_es, mesh, credit };
  }

  /** Resuelve varias entidades (en paralelo, sin repetir trabajo por concepto). */
  async resolveAll(entities: Entity3d[]): Promise<ResolvedConcept[]> {
    const out = await Promise.all(entities.map((e) => this.resolve(e).catch((err: unknown) => {
      this.deps.logger.warn(`[AssetLibrary] [${this.deps.jobId}] "${e.es}": ${err instanceof Error ? err.message : String(err)}`);
      return null;
    })));
    return out.filter((x): x is ResolvedConcept => !!x);
  }

  resolve(e: Entity3d): Promise<ResolvedConcept | null> {
    const key = conceptKey(e.en);
    let p = this.pending.get(key);
    if (!p) {
      p = this.resolveOnce(key, e);
      this.pending.set(key, p);
    }
    return p;
  }

  /** Crea el objeto con IA (si hay generador y no se pasó el tope del video) y lo aprueba la revisión visual. */
  private async tryGenerate(key: string, e: Entity3d): Promise<ResolvedConcept | null> {
    const { generator, vision } = this.deps;
    if (!generator || !vision || e.anatomy) return null;
    if (this.generated >= (this.deps.maxGenerated ?? 3)) return null;
    this.generated++;
    const mesh = await generator.generate(e);
    if (!mesh.groups.length) return null;
    const thumb = await this.deps.shot(thumbHtml(this.deps.threeJs, this.deps.modelsJs, mesh), { width: 512, height: 512 });
    const verdict = await vision(await this.deps.shot(rowHtml([thumb]), { width: 512, height: 512 }), VERIFY_PROMPT(e, 1));
    if (Number(verdict.pick) !== 1) {
      this.deps.logger.log(`[AssetLibrary] [${this.deps.jobId}] "${e.es}": el objeto creado no se reconoce (${String(verdict.reason ?? '')})`);
      return null;
    }
    fs.mkdirSync(this.deps.dir, { recursive: true });
    const file = this.meshFile(key);
    fs.writeFileSync(file, JSON.stringify({ groups: mesh.groups, size: mesh.size, faces: mesh.faces }));
    const row: ConceptRow = {
      key, label_es: e.es, query_en: e.en, status: 'approved', source: 'generated', source_id: generator.name,
      license: generator.license, author: null, title: e.en, url: null, mesh_path: file, anatomy: false,
    };
    await this.deps.store.save(row);
    this.deps.logger.log(`[AssetLibrary] [${this.deps.jobId}] "${e.es}" → creado con ${generator.name} (${mesh.faces ?? '?'} caras)`);
    return this.load(row);
  }

  private async resolveAnatomy(key: string, e: Entity3d): Promise<ResolvedConcept | null> {
    const s = this.deps.search;
    if (!s?.anatomySearch || !s.anatomyMesh) return null;
    const queries = anatomyQueries(e.en);
    const best = new Map<string, AnatomyCandidate>();
    for (const list of await s.anatomySearch(queries, 5)) {
      for (const c of list ?? []) if ((best.get(c.id)?.score ?? -1) < c.score) best.set(c.id, c);
    }
    const cands = [...best.values()].sort((a, b) => b.score - a.score);
    const good = cands.filter((c) => c.score >= ANATOMY_MIN_SCORE).slice(0, CANDIDATES);
    if (!good.length) {
      this.deps.logger.log(`[AssetLibrary] [${this.deps.jobId}] "${e.es}" (${e.en}): sin modelo anatómico (${cands?.[0] ? cands[0].name + ' ' + cands[0].score : 'sin candidatos'})`);
      return null;
    }
    const meshes = await Promise.all(good.map((c) => s.anatomyMesh!(c.id).catch(() => null)));
    const ok = good.map((c, i) => ({ c, m: meshes[i] })).filter((x): x is { c: AnatomyCandidate; m: S3dMesh & { name: string; credit: string } } => !!x.m && x.m.groups.length > 0);
    if (!ok.length) return null;
    // La fuente es curada (exacta), pero un concepto puede venir incompleto (p. ej. solo los vasos de un
    // pulmón): la revisión visual elige el que se reconoce como el órgano. Sin visión, el de mejor puntaje.
    let pick = 1;
    if (this.deps.vision) {
      const thumbs = await Promise.all(ok.map((x) => this.deps.shot(thumbHtml(this.deps.threeJs, this.deps.modelsJs, x.m), { width: 512, height: 512 })));
      const verdict = await this.deps.vision(await this.deps.shot(rowHtml(thumbs), { width: 512 * thumbs.length, height: 512 }), VERIFY_PROMPT(e, ok.length));
      pick = Number(verdict.pick);
      if (!Number.isInteger(pick) || pick < 1 || pick > ok.length) {
        this.deps.logger.log(`[AssetLibrary] [${this.deps.jobId}] "${e.es}": ningún modelo anatómico se reconoce (${String(verdict.reason ?? '')})`);
        return null;
      }
    }
    const { c: top, m: mesh } = ok[pick - 1];
    fs.mkdirSync(this.deps.dir, { recursive: true });
    const file = this.meshFile(key);
    fs.writeFileSync(file, JSON.stringify({ groups: mesh.groups, size: mesh.size, faces: mesh.faces }));
    const row: ConceptRow = {
      key, label_es: e.es, query_en: e.en, status: 'approved', source: 'bodyparts3d', source_id: top.id,
      license: 'CC BY 4.0', author: 'The Database Center for Life Science', title: `BodyParts3D: ${top.name}`,
      url: 'https://dbarchive.biosciencedbc.jp/data/bodyparts3d/LATEST/README_e.html', mesh_path: file, anatomy: true,
    };
    await this.deps.store.save(row);
    this.deps.logger.log(`[AssetLibrary] [${this.deps.jobId}] "${e.es}" → BodyParts3D ${top.name} (${top.id}, ${mesh.faces ?? '?'} caras, ${mesh.groups.length} partes)`);
    return this.load(row);
  }

  private async resolveOnce(key: string, e: Entity3d): Promise<ResolvedConcept | null> {
    const row = await this.deps.store.get(key);
    if (row?.status === 'approved') return this.load(row);
    if (row?.status === 'none' && row.updated_at && Date.now() - new Date(row.updated_at).getTime() < RETRY_NONE_MS) return null;
    // Anatomía solo de la fuente curada (BodyParts3D), nunca de Objaverse ni generada
    if (e.anatomy) return this.resolveAnatomy(key, e);
    const { search, vision } = this.deps;
    if (!search || !vision) return null;

    const [cands] = await search.search([e.en], 8);
    const good = (cands ?? []).filter((c) => c.score >= MIN_SCORE).slice(0, CANDIDATES);
    const none = async (reason: string) => {
      const made = await this.tryGenerate(key, e).catch((err: unknown) => {
        this.deps.logger.warn(`[AssetLibrary] [${this.deps.jobId}] "${e.es}": no se pudo crear (${err instanceof Error ? err.message : String(err)})`);
        return null;
      });
      if (made) return made;
      this.deps.logger.log(`[AssetLibrary] [${this.deps.jobId}] "${e.es}" (${e.en}): sin modelo (${reason})`);
      await this.deps.store.save({ key, label_es: e.es, query_en: e.en, status: 'none', source: null, source_id: null,
        license: null, author: null, title: null, url: null, mesh_path: null, anatomy: !!e.anatomy });
      return null;
    };
    if (!good.length) return none('sin candidatos parecidos');

    const meshes = (await Promise.all(good.map((c) => search.prepare(c).catch(() => null))));
    const ok = good.map((c, i) => ({ c, m: meshes[i] })).filter((x): x is { c: Candidate; m: S3dMesh } => !!x.m && x.m.groups.length > 0);
    if (!ok.length) return none('no se pudieron convertir');

    const thumbs = await Promise.all(ok.map((x) => this.deps.shot(thumbHtml(this.deps.threeJs, this.deps.modelsJs, x.m), { width: 512, height: 512 })));
    const row3 = await this.deps.shot(rowHtml(thumbs), { width: 512 * thumbs.length, height: 512 });
    const verdict = await vision(row3, VERIFY_PROMPT(e, ok.length));
    const pick = Number(verdict.pick);
    if (!Number.isInteger(pick) || pick < 1 || pick > ok.length) return none(String(verdict.reason ?? 'la revisión visual no aprobó ninguno'));

    const { c, m } = ok[pick - 1];
    fs.mkdirSync(this.deps.dir, { recursive: true });
    const file = this.meshFile(key);
    fs.writeFileSync(file, JSON.stringify({ groups: m.groups, size: m.size, faces: m.faces }));
    const saved: ConceptRow = {
      key, label_es: e.es, query_en: e.en, status: 'approved', source: 'objaverse', source_id: c.uid,
      license: LICENSE_NAMES[c.license] ?? c.license, author: c.author || null, title: c.name || null, url: c.url || null,
      mesh_path: file, anatomy: false,
    };
    await this.deps.store.save(saved);
    this.deps.logger.log(`[AssetLibrary] [${this.deps.jobId}] "${e.es}" → ${c.name} (${c.uid}, ${saved.license}, ${m.faces ?? '?'} caras)`);
    return this.load(saved);
  }
}

const shotQueue = new WeakMap<Browser, Promise<unknown>>();

/**
 * Miniatura con Puppeteer (navegador compartido). Las capturas van de a una por navegador: sin GPU (servidor),
 * capturar varias páginas a la vez se traba (Page.captureScreenshot timed out), igual que los mosaicos.
 */
export function puppeteerShot(browser: Browser, html: string, size: { width: number; height: number }): Promise<string> {
  const turn = (shotQueue.get(browser) ?? Promise.resolve()).then(() => shotNow(browser, html, size));
  shotQueue.set(browser, turn.catch(() => undefined));
  return turn;
}

async function shotNow(browser: Browser, html: string, size: { width: number; height: number }): Promise<string> {
  const page = await browser.newPage();
  try {
    await page.setViewport({ ...size, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction('window.__done === true || !document.querySelector("canvas")', { timeout: 20000 }).catch(() => undefined);
    await page.bringToFront();
    return (await page.screenshot({ type: 'jpeg', quality: 80, encoding: 'base64', clip: { x: 0, y: 0, ...size } })) as string;
  } finally {
    await page.close().catch(() => undefined);
  }
}
