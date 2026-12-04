import * as fs from 'fs';
import * as path from 'path';
import { GOOGLE_FONTS } from '../slides/templates/shared';
import { Stage3dSpec } from './spec';
import { Stage3dTimeline } from './timing';

// Plantilla HTML autónoma de una escena 3D: Three.js + runtime + datos de la escena.
// La página expone window.__anim = { seek, motionWindows, ready }, igual que las diapositivas
// animadas, así sirve tanto para la captura local como para el render en GPU (Fase 2).

export interface Stage3dBrand { primaryColor: string; secondaryColor: string; institutionName: string }

const RUNTIME_DIR = path.join(__dirname, 'runtime');
const THREE_PATH = path.join(path.dirname(require.resolve('three')), 'three.min.js');
const ILLUSTRATION_3D_DIR = (): string =>
  process.env.MOTION_3D_DIR ?? path.resolve(__dirname, '..', '..', '..', 'assets', 'illustrations-3d');

const fileCache = new Map<string, string>();
function read(file: string): string {
  let s = fileCache.get(file);
  if (s === undefined) {
    s = fs.readFileSync(file, 'utf8');
    fileCache.set(file, s);
  }
  return s;
}

/** Código de three.js y de un archivo del runtime (para páginas auxiliares, p. ej. miniaturas de la biblioteca). */
export const threeSource = (): string => read(THREE_PATH);
export const runtimeSource = (file: string): string => read(path.join(RUNTIME_DIR, file));

/** Imágenes de las tarjetas como data URL: 'scene_image' es la imagen de la escena; lo demás, ilustraciones 3D. */
export function resolveImages(spec: Stage3dSpec, sceneImage: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of spec.pieces) {
    if (!p.image || out[p.image]) continue;
    if (p.image === 'scene_image') {
      if (sceneImage) out[p.image] = sceneImage;
      continue;
    }
    const file = path.join(ILLUSTRATION_3D_DIR(), `${path.basename(p.image)}.png`);
    // Sin la ilustración, la tarjeta se dibuja solo con texto
    if (fs.existsSync(file)) out[p.image] = `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
  }
  return out;
}

/** JSON seguro dentro de <script>. */
const inlineJson = (v: unknown): string =>
  JSON.stringify(v).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, ' ');

const CSS = `
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:1920px;height:1080px;overflow:hidden;background:#000}
#root{position:relative;width:1920px;height:1080px;overflow:hidden}
#gl{position:absolute;inset:0;width:1920px;height:1080px}
#ov,#stamps{position:absolute;inset:0;pointer-events:none}
#lines{position:absolute;inset:0;width:1920px;height:1080px;pointer-events:none}
.ov-line{stroke:#14161A;stroke-width:3;stroke-linecap:round;stroke-dasharray:2 8}
.ov-item{position:absolute;left:0;top:0;transform-origin:0 0;visibility:hidden;--hl:0;--tone:var(--primary)}
.ov-inner{width:100%;height:100%;transform-origin:50% 50%}
.ov-surface .ov-inner{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:22px;
  border-radius:26px;background:rgba(255,253,247,.96);
  box-shadow:0 0 0 calc(var(--hl)*10px) color-mix(in srgb,var(--secondary) 70%,transparent),0 10px 24px rgba(0,0,0,.28);
  border-top:10px solid var(--tone)}
.ov-surface .ov-img{flex:0 0 auto;height:46%;max-width:100%;object-fit:contain}
.ov-text{font-family:'Inter',sans-serif;font-weight:800;color:#14161A;font-size:50px;line-height:1.15;text-align:center;
  text-wrap:balance;overflow-wrap:normal;word-break:normal;hyphens:manual;max-width:100%}
.ov-float .ov-inner{padding:14px 26px;border-radius:999px;background:#fff;border:4px solid var(--tone);
  box-shadow:0 0 0 calc(var(--hl)*10px) color-mix(in srgb,var(--secondary) 70%,transparent),0 8px 18px rgba(0,0,0,.25)}
.ov-float.ov-card .ov-inner{border-radius:24px;width:380px;display:flex;flex-direction:column;align-items:center;gap:10px}
.ov-float .ov-img{width:200px;height:200px;object-fit:contain}
.ov-float .ov-text{font-size:36px;white-space:nowrap}
.ov-float.ov-card .ov-text{white-space:normal}
.ov-float.ov-number .ov-inner{border-radius:28px;padding:16px 30px;display:flex;flex-direction:column;align-items:center}
.ov-num{font-family:'Nunito',sans-serif;font-weight:900;color:var(--tone);font-size:96px;line-height:1;white-space:nowrap}
.ov-caption{font-family:'Inter',sans-serif;font-weight:700;color:#3A3F47;font-size:34px;text-align:center}
.ov-badge{position:absolute;right:-22px;top:-22px;width:68px;height:68px;border-radius:50%;display:flex;align-items:center;
  justify-content:center;font:900 44px 'Nunito',sans-serif;color:#fff;transform:scale(0)}
.ov-badge-correct{background:#16A34A}.ov-badge-incorrect{background:#DC2626}
.ov-chalk .ov-chalk-text{width:100%;height:100%;display:flex;align-items:center;justify-content:center;
  font-family:'Caveat',cursive;font-weight:700;font-size:62px;line-height:1;color:rgba(248,250,252,.93);white-space:nowrap;
  text-shadow:0 0 2px rgba(255,255,255,.35)}
.ov-screen .ov-screen-text{width:100%;height:100%;display:flex;align-items:center;justify-content:center;
  background:rgba(15,23,42,.85);border-radius:10px;font:700 34px 'Inter',sans-serif;color:#E2E8F0;white-space:nowrap}
.ss-grid{background:transparent}
.ss-cell{position:absolute;display:flex;align-items:center;padding:0 12px;font:600 38px 'Inter',sans-serif;color:#111827;
  white-space:nowrap;overflow:hidden}
.ss-num{justify-content:flex-end;font-variant-numeric:tabular-nums}
.ss-head{justify-content:center;color:#6B7280;font-weight:700;font-size:30px}
.ss-typing{color:#15803D;justify-content:flex-start;overflow:visible;z-index:2}
.ss-total{font-weight:900}
.ss-bar{display:flex;align-items:center;gap:22px;padding:0 22px;font:600 40px 'Inter',sans-serif;color:#111827;visibility:visible}
.ss-fx{font-style:italic;color:#6B7280;font-weight:700;padding-right:18px;border-right:3px solid #E5E7EB}
.ss-bar-text{white-space:nowrap}
.ss-names{display:flex;visibility:visible}
.ss-name{display:flex;align-items:center;justify-content:center;font:700 28px 'Inter',sans-serif;color:#1F2937;
  border-top:8px solid;background:rgba(255,255,255,.9);margin:0 6px;border-radius:0 0 10px 10px;white-space:nowrap;overflow:hidden}
.ov-stamp{position:absolute;right:130px;top:80px;padding:10px 40px;border:7px solid var(--tone,#14161A);border-radius:20px;
  background:rgba(255,255,255,.94);color:var(--tone,#14161A);font:900 64px 'Nunito',sans-serif;letter-spacing:2px;
  white-space:nowrap;visibility:hidden;transform-origin:50% 50%;box-shadow:0 12px 30px rgba(0,0,0,.25)}
`;

const CHALK_FONT = 'https://fonts.googleapis.com/css2?family=Caveat:wght@700&display=swap';

const RUNTIME_FILES = ['core.js', 'props.js', 'props-world.js', 'models.js', 'actors.js', 'overlay.js'];

export function buildStage3dTemplate(
  spec: Stage3dSpec,
  timeline: Stage3dTimeline,
  opts: { brand: Stage3dBrand; images: Record<string, string>; models?: Record<string, unknown> },
): string {
  const scripts = [read(THREE_PATH)];
  for (const f of RUNTIME_FILES) {
    const file = path.join(RUNTIME_DIR, f);
    if (fs.existsSync(file)) scripts.push(read(file));
  }
  scripts.push(read(path.join(RUNTIME_DIR, `stage-${spec.stage}.js`)));
  const cfg = { spec, timeline, brand: opts.brand, images: opts.images, models: opts.models ?? {} };
  return `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${GOOGLE_FONTS}">
<link rel="stylesheet" href="${CHALK_FONT}">
<style>${CSS}</style></head><body>
<div id="root"><canvas id="gl" width="1920" height="1080"></canvas><svg id="lines"></svg><div id="ov"></div><div id="stamps"></div></div>
${scripts.map((s) => `<script>${s}</script>`).join('\n')}
<script>S3D.boot(${inlineJson(cfg)});</script>
</body></html>`;
}
