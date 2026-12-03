import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { Browser, Page } from 'puppeteer';
import { launchStage3dBrowser, openStage3dPage, webglRenderer } from './browser';
import { resolveStage3dSpec } from './spec';
import { buildStage3dTemplate, resolveImages } from './template';
import { buildTimeline } from './timing';

const NARR = 'Primero moja tus manos con agua. Luego aplica jabón y frota las palmas. Al final seca con una toalla limpia.';
const RAW = {
  stage: 'classroom', pattern: 'steps',
  pieces: [
    { id: 'agua', kind: 'card', spot: 'board_left', text: 'Moja tus manos', image: 'droplet' },
    { id: 'jabon', kind: 'card', spot: 'board', text: 'Jabón y frota', image: 'soap' },
    { id: 'secar', kind: 'card', spot: 'board_right', text: 'Seca bien', image: 'no-existe-esta-imagen' },
    { id: 'meta', kind: 'label', spot: 'center', text: '20 segundos' },
  ],
  beats: [
    { cue: 'moja tus manos', actions: [{ do: 'show', target: 'agua' }] },
    { cue: 'aplica jabón', actions: [{ do: 'show', target: 'jabon' }, { do: 'shot', name: 'focus' }] },
    { cue: 'seca con una toalla', actions: [{ do: 'show', target: 'secar' }, { do: 'show', target: 'meta' }, { do: 'stamp', text: '¡LISTO!', tone: 'correct' }] },
  ],
};
const BRAND = { primaryColor: '#1E3A8A', secondaryColor: '#0EA5E9', institutionName: 'Cursia' };

let browser: Browser;
let page: Page;

before(async () => {
  const spec = resolveStage3dSpec(RAW, NARR);
  const timeline = buildTimeline(spec, null, 12);
  const html = buildStage3dTemplate(spec, timeline, { brand: BRAND, images: resolveImages(spec, null) });
  browser = await launchStage3dBrowser();
  page = await openStage3dPage(browser, html);
});
after(async () => { await browser?.close(); });

const shot = async (t: number): Promise<string> => {
  await page.evaluate((x) => (window as any).__anim.seek(x), t);
  const buf = await page.screenshot({ type: 'png' });
  return crypto.createHash('sha1').update(buf).digest('hex');
};

test('usa la GPU (no SwiftShader)', async () => {
  const r = await webglRenderer(page);
  assert.doesNotMatch(r, /swiftshader/i, r);
});

test('determinista: el mismo instante da la misma imagen (C4)', async () => {
  const times = [0.3, 2.7, 5.1, 7.9, 11.5];
  const first = [];
  for (const t of times) first.push(await shot(t));
  // En otro orden, para descartar estado que se arrastre de un seek al siguiente
  for (const [i, t] of [...times.entries()].reverse()) assert.equal(await shot(t), first[i], `t=${t}`);
});

test('la escena cambia con el tiempo', async () => {
  assert.notEqual(await shot(1), await shot(10));
});

test('tarjeta con imagen que no existe se dibuja solo con texto (Review Focus 4)', async () => {
  await page.evaluate(() => (window as any).__anim.seek(11.5));
  const info = await page.evaluate(() => {
    const el = document.querySelector('[data-piece="secar"]') as HTMLElement;
    return { imgs: el.querySelectorAll('img').length, text: el.textContent, vis: getComputedStyle(el).visibility };
  });
  assert.equal(info.imgs, 0);
  assert.match(info.text ?? '', /Seca bien/);
  assert.equal(info.vis, 'visible');
});

test('el runtime no usa reloj ni azar del navegador', () => {
  const dir = path.join(__dirname, 'runtime');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const code = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /Math\.random|Date\.now|performance\.now|requestAnimationFrame|new Date\(/, f);
  }
});

/** Fracción de píxeles distintos (umbral 24 por canal) entre el lienzo 3D de dos escenas en t. */
async function pixelDiff(htmlA: string, htmlB: string, t: number): Promise<number> {
  const grab = async (html: string) => {
    const p = await openStage3dPage(browser, html);
    const url = await p.evaluate((x) => { const an = (window as any).__anim; an.seek(x); return (document.getElementById('gl') as HTMLCanvasElement).toDataURL('image/png'); }, t);
    await p.close();
    return url;
  };
  const [a, b] = [await grab(htmlA), await grab(htmlB)];
  return page.evaluate(async (ua: string, ub: string) => {
    const load = (u: string) => new Promise<HTMLImageElement>((r) => { const i = new Image(); i.onload = () => r(i); i.src = u; });
    const [ia, ib] = [await load(ua), await load(ub)];
    const c = document.createElement('canvas');
    c.width = 480; c.height = 270;
    const g = c.getContext('2d')!;
    g.drawImage(ia, 0, 0, 480, 270);
    const da = g.getImageData(0, 0, 480, 270).data;
    g.drawImage(ib, 0, 0, 480, 270);
    const db = g.getImageData(0, 0, 480, 270).data;
    let diff = 0;
    for (let i = 0; i < da.length; i += 4) {
      if (Math.abs(da[i] - db[i]) > 24 || Math.abs(da[i + 1] - db[i + 1]) > 24 || Math.abs(da[i + 2] - db[i + 2]) > 24) diff++;
    }
    return diff / (da.length / 4);
  }, a, b);
}

for (const stage of ['classroom', 'office', 'spreadsheet'] as const) {
  test(`variedad (C9): ${stage} con dos semillas se ve distinto en ≥ 15 % de la toma general`, async () => {
    const raw = { stage, pattern: 'steps', pieces: [], beats: [
      { cue: 'uno', actions: [{ do: 'stamp', text: 'A', tone: 'neutral' }] },
      { cue: 'dos', actions: [{ do: 'stamp', text: 'B', tone: 'neutral' }] },
      { cue: 'tres', actions: [{ do: 'stamp', text: 'C', tone: 'neutral' }] },
    ] };
    const build = (seed: string) => {
      const spec = resolveStage3dSpec({ ...raw, seed }, 'uno dos tres');
      return buildStage3dTemplate(spec, buildTimeline(spec, null, 10), { brand: BRAND, images: {} });
    };
    // Varias parejas de semillas: la variedad debe aparecer en la mayoría, no por suerte
    const pairs = [['tema-a', 'tema-b'], ['salud', 'finanzas'], ['excel', 'cocina']];
    const diffs = [];
    for (const [x, y] of pairs) diffs.push(await pixelDiff(build(x), build(y), 0.5));
    const ok = diffs.filter((d) => d >= 0.15).length;
    assert.ok(ok >= 2, `diferencias: ${diffs.map((d) => (d * 100).toFixed(1) + ' %').join(', ')}`);
  });
}
