import type { Page } from 'puppeteer';
import { Stage3dTimeline } from './timing';

// Revisión de distribución de una escena 3D ya cargada en el navegador (criterios C1 y C2).
//
// Se revisa al terminar cada beat, a mitad de cada toma y casi al final:
//  - offscreen: texto flotante o sello fuera del margen seguro o sobre la franja de subtítulos; tarjeta
//    pegada al 3D cortada por el borde (toma asentada); en la toma `wide`, un actor u objeto con menos
//    de la mitad dentro del cuadro.
//  - overlap: texto flotante o sello encima de otra pieza (más del 8 % del área de la menor).
//  - clipped: texto cortado dentro de su caja.
//  - too_small: letra de menos de 28 px de alto en pantalla (solo piezas visibles en ≥ 50 %).
// El texto pegado al 3D (pizarra, hoja) puede quedar cortado por el borde en una toma cercana, como en
// cualquier video; lo flotante, nunca. Los detalles van en español: sirven para corregir el guion.

export type Stage3dIssueKind = 'offscreen' | 'overlap' | 'clipped' | 'too_small';
export interface Stage3dIssue { t: number; kind: Stage3dIssueKind; detail: string }

export const MIN_TEXT_PX = 28;
const SUB_BAND = 150;
const SAFE = 0.05;
const OVERLAP = 0.08;

/** Instantes a revisar: fin de cada beat, mitad de cada toma ya asentada y casi el final. */
export function checkTimes(tl: Stage3dTimeline): number[] {
  const out = new Set<number>();
  const beats = new Map<number, number>();
  for (const a of tl.actions) beats.set(a.beat, Math.max(beats.get(a.beat) ?? 0, a.end));
  const beatStarts = new Map<number, number>();
  for (const a of tl.actions) beatStarts.set(a.beat, Math.min(beatStarts.get(a.beat) ?? Infinity, a.start));
  const sorted = [...beats.keys()].sort((x, y) => x - y);
  sorted.forEach((b, i) => {
    const next = i + 1 < sorted.length ? beatStarts.get(sorted[i + 1])! : tl.duration;
    out.add(Math.min(beats.get(b)! + 0.3, Math.max(next - 0.05, 0)));
  });
  tl.shots.forEach((s) => { if (s.start + 1.9 < tl.duration) out.add(s.start + 1.9); });
  out.add(Math.max(0, tl.duration - 0.6));
  return [...out].map((t) => Math.round(Math.min(t, tl.duration - 0.05) * 100) / 100).sort((a, b) => a - b);
}

/** Se evalúa dentro de la página (texto, no función: así no lleva ayudas de TypeScript). */
const IN_PAGE = `(${String.raw`(cfg) => {
  const W = 1920, H = 1080;
  const safe = { x0: W * cfg.safe, y0: H * cfg.safe, x1: W * (1 - cfg.safe), y1: H - cfg.subBand };
  const issues = [];
  const area = (r) => Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top);
  const inter = (a, b) => area({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const frame = { left: 0, top: 0, right: W, bottom: H };
  const shown = (el) => { const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && Number(cs.opacity) > 0.5; };
  const name = (el) => el.dataset.piece ? '"' + el.dataset.piece + '"' : (el.textContent || '').trim().slice(0, 30);

  const floats = [...document.querySelectorAll('.ov-float, .ov-stamp')].filter(shown);
  const surfaces = [...document.querySelectorAll('.ov-surface, .ov-chalk, .ov-screen, .ss-grid, .ss-bar, .ss-names')].filter(shown);

  // Flotantes y sellos: dentro del margen seguro y sin pisar otras piezas
  floats.forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.left < safe.x0 - 1 || r.top < safe.y0 - 1 || r.right > safe.x1 + 1 || r.bottom > safe.y1 + 1) {
      issues.push({ kind: 'offscreen', detail: 'la pieza ' + name(el) + ' queda fuera del margen seguro o sobre los subtítulos' });
    }
  });
  const all = floats.concat(surfaces.filter((el) => el.classList.contains('ov-surface')));
  for (let i = 0; i < floats.length; i++) {
    for (let j = 0; j < all.length; j++) {
      const a = floats[i], b = all[j];
      if (a === b || (j < i && floats.includes(b))) continue;
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      const ov = inter(ra, rb) / Math.max(1, Math.min(area(ra), area(rb)));
      if (ov > cfg.overlap) issues.push({ kind: 'overlap', detail: 'la pieza ' + name(a) + ' tapa a ' + name(b) + ' (' + Math.round(ov * 100) + ' %)' });
    }
  }

  // Texto: cortado dentro de su caja, o demasiado pequeño en pantalla
  const texts = [...document.querySelectorAll('.ov-text, .ov-num, .ov-caption, .ov-chalk-text, .ov-screen-text, .ss-cell:not(.ss-head), .ss-bar-text, .ss-name')];
  texts.forEach((el) => {
    const host = el.closest('.ov-item');
    if (!host || !shown(host) || !(el.textContent || '').trim() || Number(getComputedStyle(el).opacity) < 0.5) return;
    const hr = host.getBoundingClientRect();
    if (inter(hr, frame) < 0.5 * area(hr)) return;
    // Solo cuenta como cortado si su caja recorta (overflow hidden/clip); si no, se desborda a la vista
    const ovf = getComputedStyle(el);
    const clips = ovf.overflowX !== 'visible' || ovf.overflowY !== 'visible';
    // Una sola línea: se mide el ancho real del texto con su fuente (el desborde hacia la izquierda de
    // un número alineado a la derecha no aparece en scrollWidth). Varias líneas: alto/ancho de desplazamiento.
    let tooWide = false;
    if (ovf.whiteSpace === 'nowrap' || ovf.whiteSpace === 'pre') {
      const c2 = (window.__measure = window.__measure || document.createElement('canvas').getContext('2d'));
      c2.font = ovf.fontStyle + ' ' + ovf.fontWeight + ' ' + ovf.fontSize + ' ' + ovf.fontFamily;
      const avail = el.clientWidth - parseFloat(ovf.paddingLeft) - parseFloat(ovf.paddingRight);
      tooWide = c2.measureText(el.textContent.trim()).width > avail + 1;
    }
    if (clips && (tooWide || el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)) {
      issues.push({ kind: 'clipped', detail: 'el texto "' + el.textContent.trim().slice(0, 40) + '" no cabe en su caja' });
    }
    const r = el.getBoundingClientRect();
    // Texto pegado al 3D que cae debajo de la franja de subtítulos: los subtítulos lo taparían
    if (!host.classList.contains('ov-float') && r.bottom > safe.y1 && r.top < H && inter(r, { left: 0, top: safe.y1, right: W, bottom: H }) > 0.3 * area(r)) {
      issues.push({ kind: 'offscreen', detail: 'el texto "' + el.textContent.trim().slice(0, 40) + '" queda debajo de los subtítulos' });
    }
    if (!el.offsetHeight) return;
    const scale = r.height / el.offsetHeight;
    const px = parseFloat(getComputedStyle(el).fontSize) * scale;
    if (px < cfg.minPx) issues.push({ kind: 'too_small', detail: 'el texto "' + el.textContent.trim().slice(0, 40) + '" se ve de ' + Math.round(px) + ' px (mínimo ' + cfg.minPx + ')' });
  });

  // Tarjetas pegadas al 3D: el contenido no puede salirse de la tarjeta
  document.querySelectorAll('.ov-surface .ov-inner').forEach((inner) => {
    const host = inner.closest('.ov-item');
    if (!shown(host)) return;
    if (inner.scrollHeight > inner.clientHeight + 2 || inner.scrollWidth > inner.clientWidth + 2) {
      issues.push({ kind: 'clipped', detail: 'el contenido de ' + name(host) + ' no cabe en la tarjeta' });
    }
  });

  // Toma asentada: una tarjeta o letrero pegado al 3D no puede quedar cortado por el borde del cuadro
  // (fuera del todo sí: la toma muestra otra parte del escenario)
  if (cfg.settled) {
    document.querySelectorAll('.ov-surface').forEach((el) => {
      if (!shown(el)) return;
      const r = el.getBoundingClientRect();
      const seen = inter(r, frame) / Math.max(1, area(r));
      if (seen > 0.15 && seen < 0.95) issues.push({ kind: 'offscreen', detail: 'la pieza ' + name(el) + ' queda cortada por el borde del cuadro' });
    });
  }

  // Toma asentada que no muestra ninguna pieza (p. ej. un acercamiento a una pantalla vacía). En el
  // mundo no aplica: la toma puede mostrar un proceso del terreno, que no es una pieza.
  const an0 = window.__anim;
  if (cfg.settled && cfg.shot && an0.ctx.cfg.spec.stage !== 'world') {
    const THREE = window.THREE, ctx = an0.ctx;
    const inFrame = (o) => {
      const box = new THREE.Box3().setFromObject(o);
      if (box.isEmpty()) return false;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) {
        const p = an0.project(x, y, z);
        x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      }
      const r = { left: x0, top: y0, right: x1, bottom: y1 };
      return inter(r, frame) >= 0.4 * area(r);
    };
    const html = [...document.querySelectorAll('.ov-item')].filter(shown).some((el) => {
      const r = el.getBoundingClientRect();
      return inter(r, frame) >= 0.5 * area(r);
    });
    const actors = Object.keys(ctx.actorsById || {}).some((id) => inFrame(ctx.actorsById[id].root));
    const props = ctx.scene.children.some((o) => o.userData && o.userData.pieceId && o.visible && inFrame(o));
    if (!html && !actors && !props) issues.push({ kind: 'offscreen', detail: 'la toma "' + cfg.shot.name + '"' + (cfg.shot.beat != null ? ' (beat ' + (cfg.shot.beat + 1) + ')' : '') + ' no muestra ninguna pieza de la escena' });
  }

  // Toma wide asentada: actores y objetos al menos a la mitad dentro del cuadro
  if (cfg.wide) {
    const an = window.__anim, THREE = window.THREE, ctx = an.ctx;
    const objs = [];
    Object.keys(ctx.actorsById || {}).forEach((id) => objs.push([id, ctx.actorsById[id].root]));
    ctx.scene.children.forEach((o) => { if (o.userData && o.userData.pieceId && o.visible) objs.push([o.userData.pieceId, o]); });
    objs.forEach(([id, o]) => {
      const box = new THREE.Box3().setFromObject(o);
      if (box.isEmpty()) return;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) {
        const p = an.project(x, y, z);
        x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      }
      const r = { left: x0, top: y0, right: x1, bottom: y1 };
      if (inter(r, frame) < 0.5 * area(r)) issues.push({ kind: 'offscreen', detail: '"' + id + '" queda fuera de cuadro en la toma general' });
    });
  }
  return issues;
}`})`;

/**
 * `draw: false` (predeterminado) revisa sin dibujar WebGL: las posiciones salen de la cámara y de las
 * cajas 3D, no de los píxeles, así que el resultado es el mismo y no hace falta GPU.
 */
export async function checkStage3dLayout(page: Page, timeline: Stage3dTimeline, opts: { draw?: boolean } = {}): Promise<Stage3dIssue[]> {
  const draw = opts.draw ?? false;
  const out: Stage3dIssue[] = [];
  const seen = new Set<string>();
  for (const t of checkTimes(timeline)) {
    // Toma vigente en t y si ya terminó su transición
    let shot = timeline.shots[0];
    for (const s of timeline.shots) if (s.start <= t) shot = s;
    const settled = shot.start === 0 || t >= shot.start + 1.8;
    const wide = shot.name === 'wide' && settled;
    await page.evaluate((x: number, d: boolean) => (window as any).__anim.seek(x, { draw: d }), t, draw);
    const found = (await page.evaluate(`${IN_PAGE}(${JSON.stringify({ safe: SAFE, subBand: SUB_BAND, overlap: OVERLAP, minPx: MIN_TEXT_PX, wide, settled, shot })})`)) as Array<{ kind: Stage3dIssueKind; detail: string }>;
    for (const f of found) {
      // El mismo problema en varios instantes se informa una vez (en el primero)
      const key = `${f.kind}|${f.detail.replace(/\(\d+ %\)|\d+ px/g, '')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ t, ...f });
    }
  }
  return out;
}
