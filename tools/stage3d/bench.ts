import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { Browser } from 'puppeteer';
import { buildSubtitleCues } from '../../src/modules/renderer/subtitles';
import { normalizeToken, WordTiming } from '../../src/modules/slides/reveal-timing';
import { launchStage3dBrowser, openStage3dPage, webglRenderer } from '../../src/modules/stage3d/browser';
import { checkStage3dLayout, Stage3dIssue } from '../../src/modules/stage3d/layout-check';
import { resolveStage3dSpec, Stage3dSpec } from '../../src/modules/stage3d/spec';
import { buildStage3dTemplate, resolveImages } from '../../src/modules/stage3d/template';
import { buildTimeline, MIN_SHOT_GAP, Stage3dTimeline } from '../../src/modules/stage3d/timing';
import { fakeWordTimings } from '../../src/modules/stage3d/estimated-timings';
import { renderToMp4 } from './render';

// Banco de pruebas local del motor 3D (costo $0): guiones de ejemplo → MP4 con subtítulos + informe
// de criterios de calidad (docs/video3d/FASE1.md).
//
// Uso: npx ts-node tools/stage3d/bench.ts <carpeta de salida> [id de escena ...] [--no-video] [--seed=x]

const BRAND = { primaryColor: '#1E3A8A', secondaryColor: '#0EA5E9', institutionName: 'Cursia' };
const SCENES_DIR = path.join(__dirname, '..', '..', 'src', 'modules', 'stage3d', 'examples');

export interface BenchScene { id: string; title: string; narration: string; spec: unknown }

export interface SceneReport {
  id: string;
  duration: number;
  renderer: string;
  /** C1 y C2: problemas de distribución (fuera de cuadro, encimado, cortado, letra pequeña). */
  layout: Stage3dIssue[];
  /** C3: desfase (s) de cada beat respecto de su frase (−0,30 … +0,10). */
  sync: Array<{ cue: string; delta: number | null; ok: boolean }>;
  /** C4: mismas imágenes al repetir seek. */
  deterministic: boolean;
  /** C5: separación mínima entre cortes de cámara (s). */
  minShotGap: number | null;
  /** C7: segundos por fotograma del render local. */
  secondsPerFrame: number | null;
  pass: Record<'C1' | 'C2' | 'C3' | 'C4' | 'C5' | 'C7', boolean>;
}

/** Inicio de la primera palabra de la frase (para medir la sincronía). */
function cueWordStart(words: WordTiming[], cue: string, from: number): { start: number; index: number } | null {
  const toks = words.map((w) => normalizeToken(w.text));
  const c = cue.split(/\s+/).map(normalizeToken).filter(Boolean);
  for (let i = from; i + c.length <= toks.length; i++) {
    if (c.every((t, k) => toks[i + k] === t)) return { start: words[i].start, index: i + 1 };
  }
  return null;
}

export function measureSync(spec: Stage3dSpec, tl: Stage3dTimeline, words: WordTiming[]): SceneReport['sync'] {
  let from = 0;
  return spec.beats.map((b, i) => {
    const hit = cueWordStart(words, b.cue, from);
    const starts = tl.actions.filter((a) => a.beat === i && a.action.do !== 'shot').map((a) => a.start);
    if (!hit || !starts.length) return { cue: b.cue, delta: null, ok: false };
    from = hit.index;
    const delta = Math.round((Math.min(...starts) - hit.start) * 100) / 100;
    return { cue: b.cue, delta, ok: delta >= -0.3 && delta <= 0.1 };
  });
}

async function deterministic(browser: Browser, html: string, duration: number): Promise<boolean> {
  const page = await openStage3dPage(browser, html);
  try {
    const hash = async (t: number) => {
      await page.evaluate((x) => (window as any).__anim.seek(x), t);
      return crypto.createHash('sha1').update(await page.screenshot({ type: 'png' })).digest('hex');
    };
    const ts = [0.2, duration * 0.37, duration * 0.81];
    const a = [];
    for (const t of ts) a.push(await hash(t));
    for (let i = ts.length - 1; i >= 0; i--) if ((await hash(ts[i])) !== a[i]) return false;
    return true;
  } finally {
    await page.close();
  }
}

export async function benchScene(browser: Browser, scene: BenchScene, outDir: string, opts: { video: boolean; seed?: string }): Promise<SceneReport> {
  const spec = resolveStage3dSpec(opts.seed ? { ...(scene.spec as object), seed: opts.seed } : scene.spec, scene.narration);
  const { words, duration } = fakeWordTimings(scene.narration);
  const tl = buildTimeline(spec, words, duration);
  const html = buildStage3dTemplate(spec, tl, { brand: BRAND, images: resolveImages(spec, null) });
  const suffix = opts.seed ? `-${opts.seed}` : '';
  fs.writeFileSync(path.join(outDir, `${scene.id}${suffix}.html`), html, 'utf8');

  const probe = await openStage3dPage(browser, html);
  const renderer = await webglRenderer(probe);
  const layout = await checkStage3dLayout(probe, tl);
  await probe.close();

  let spf: number | null = null;
  if (opts.video) {
    const r = await renderToMp4(browser, html, duration, path.join(outDir, `${scene.id}${suffix}.mp4`), {
      subtitles: { cues: buildSubtitleCues(scene.narration, words), color: BRAND.primaryColor },
    });
    spf = Math.round(r.secondsPerFrame * 1000) / 1000;
  }
  const sync = measureSync(spec, tl, words);
  const gaps = tl.shots.slice(1).map((s, i) => s.start - tl.shots[i].start);
  const minShotGap = gaps.length ? Math.round(Math.min(...gaps) * 100) / 100 : null;
  const det = await deterministic(browser, html, duration);
  return {
    id: scene.id + suffix, duration, renderer, layout, sync, deterministic: det, minShotGap, secondsPerFrame: spf,
    pass: {
      C1: !layout.some((i) => i.kind !== 'too_small'),
      C2: !layout.some((i) => i.kind === 'too_small'),
      C3: sync.every((s) => s.ok),
      C4: det,
      C5: minShotGap == null || minShotGap >= MIN_SHOT_GAP - 1e-6,
      C7: spf == null || spf <= 0.15,
    },
  };
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const outDir = args.find((a) => !a.startsWith('--')) ?? '.';
    const ids = args.filter((a) => !a.startsWith('--')).slice(1);
    const video = !args.includes('--no-video');
    const seed = args.find((a) => a.startsWith('--seed='))?.slice(7);
    fs.mkdirSync(outDir, { recursive: true });
    const files = fs.readdirSync(SCENES_DIR).filter((f) => f.endsWith('.json') && !f.endsWith('.classic.json'))
      .filter((f) => !ids.length || ids.includes(f.replace(/\.json$/, '')));
    const browser = await launchStage3dBrowser();
    const reports: SceneReport[] = [];
    try {
      for (const f of files) {
        const scene = JSON.parse(fs.readFileSync(path.join(SCENES_DIR, f), 'utf8')) as BenchScene;
        const r = await benchScene(browser, scene, outDir, { video, seed });
        reports.push(r);
        console.log(`${r.id}: ${Object.entries(r.pass).map(([k, v]) => `${k} ${v ? 'OK' : 'FALLA'}`).join(' · ')} · ${r.secondsPerFrame ?? '-'} s/fotograma`);
        for (const i of r.layout) console.log(`   t=${i.t} ${i.kind}: ${i.detail}`);
      }
    } finally {
      await browser.close();
    }
    fs.writeFileSync(path.join(outDir, 'informe.json'), JSON.stringify(reports, null, 2), 'utf8');
    process.exit(reports.every((r) => Object.values(r.pass).every(Boolean)) ? 0 : 1);
  })().catch((e) => { console.error(e); process.exit(2); });
}
