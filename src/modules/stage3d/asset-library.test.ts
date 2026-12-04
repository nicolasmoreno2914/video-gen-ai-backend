import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Logger } from '@nestjs/common';
import type { Browser } from 'puppeteer';
import { AssetLibrary, Candidate, ConceptRow, conceptKey, puppeteerShot, S3dMesh, thumbHtml } from './asset-library';
import { launchStage3dBrowser, openStage3dPage } from './browser';
import { resolveStage3dSpec, Stage3dSpecError } from './spec';
import { buildStage3dTemplate, runtimeSource, threeSource } from './template';
import { buildTimeline } from './timing';
import { checkStage3dLayout } from './layout-check';

Logger.overrideLogger(false);

/** Caja de 1 × 0,6 × 0,4 en el formato S3D (12 triángulos, un color). */
export function boxMesh(color = '#DC2626'): S3dMesh {
  const [x, y, z] = [0.5, 0.6, 0.2];
  const v = [[-x, 0, -z], [x, 0, -z], [x, y, -z], [-x, y, -z], [-x, 0, z], [x, 0, z], [x, y, z], [-x, y, z]].flat();
  const f = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5];
  return {
    groups: [{ c: color, p: Buffer.from(new Float32Array(v).buffer).toString('base64'), i: Buffer.from(new Uint32Array(f).buffer).toString('base64') }],
    size: [1, 0.6, 0.4], faces: 12,
  };
}

function memStore() {
  const rows = new Map<string, ConceptRow>();
  return { rows, store: { get: async (k: string) => rows.get(k) ?? null, save: async (r: ConceptRow) => { rows.set(r.key, { ...r, updated_at: new Date() }); } } };
}

const cand = (uid: string, score = 0.8): Candidate => ({ uid, name: `modelo ${uid}`, license: 'by', author: 'Ana', url: `https://x/${uid}`, path: `glbs/${uid}.glb`, faces: 100, score });

function lib(over: Partial<ConstructorParameters<typeof AssetLibrary>[0]> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3d-lib-'));
  const { rows, store } = memStore();
  const calls = { search: 0, prepare: 0, vision: 0, shot: 0 };
  const l = new AssetLibrary({
    store,
    search: {
      async search() { calls.search++; return [[cand('a'), cand('b'), cand('c', 0.3)]]; },
      async prepare() { calls.prepare++; return boxMesh(); },
    },
    vision: async () => { calls.vision++; return { pick: 2, reason: 'el 2 es un tensiómetro' }; },
    shot: async () => { calls.shot++; return 'JPEG'; },
    dir, threeJs: '', modelsJs: '', logger: new Logger('t'), jobId: 'j', ...over,
  });
  return { l, rows, calls, dir };
}

test('clave estable del concepto', () => {
  assert.equal(conceptKey('Blood pressure monitor (arm cuff)'), 'blood_pressure_monitor_arm_cuff');
  assert.equal(conceptKey('Corazón'), 'corazon');
});

test('busca, convierte los candidatos parecidos, la visión elige y queda guardado (el segundo uso no busca)', async () => {
  const { l, rows, calls } = lib();
  const e = { es: 'tensiómetro', en: 'blood pressure monitor' };
  const r = await l.resolve(e);
  assert.equal(r?.key, 'blood_pressure_monitor');
  assert.equal(calls.prepare, 2); // el de puntaje bajo no se convierte
  assert.deepEqual(r?.credit, { title: 'modelo b', author: 'Ana', url: 'https://x/b', license: 'CC BY 4.0' });
  assert.equal(rows.get('blood_pressure_monitor')?.status, 'approved');
  const again = new AssetLibrary({ ...(l as any).deps, search: null, vision: null });
  assert.equal((await again.resolve(e))?.key, 'blood_pressure_monitor');
  assert.equal(calls.search, 1);
});

test('la visión no aprueba ninguno: se anota y no se vuelve a buscar enseguida', async () => {
  const { l, rows, calls } = lib({ vision: async () => ({ pick: 0, reason: 'ninguno es un tensiómetro' }) });
  assert.equal(await l.resolve({ es: 'tensiómetro', en: 'blood pressure monitor' }), null);
  assert.equal(rows.get('blood_pressure_monitor')?.status, 'none');
  const again = new AssetLibrary({ ...(l as any).deps });
  assert.equal(await again.resolve({ es: 'tensiómetro', en: 'blood pressure monitor' }), null);
  assert.equal(calls.search, 1);
});

test('anatomía: nunca se busca en Objaverse; solo BodyParts3D con un nombre casi igual, con su crédito', async () => {
  const { l, calls } = lib();
  assert.equal(await l.resolve({ es: 'corazón', en: 'human heart', anatomy: true }), null);
  assert.equal(calls.search, 0);
  const bp = lib({ vision: async () => ({ pick: 1 }), search: {
    async search() { throw new Error('no debe buscar en Objaverse'); },
    async prepare() { return boxMesh(); },
    async anatomySearch(q: string[]) { return [q[0] === 'human heart' ? [{ id: 'FMA7088', name: 'heart', elements: 12, score: 0.91 }] : [{ id: 'FMA1', name: 'nose', elements: 1, score: 0.5 }]]; },
    async anatomyMesh() { return { ...boxMesh('#C2413A'), name: 'heart', credit: 'BodyParts3D' }; },
  } });
  const heart = await bp.l.resolve({ es: 'corazón', en: 'human heart', anatomy: true });
  assert.equal(heart?.credit?.license, 'CC BY 4.0');
  assert.match(heart?.credit?.title ?? '', /BodyParts3D: heart/);
  assert.equal(bp.rows.get('human_heart')?.source, 'bodyparts3d');
  assert.equal(await bp.l.resolve({ es: 'arteria rara', en: 'weird artery', anatomy: true }), null);
});

test('varias escenas piden lo mismo a la vez: se busca una sola vez; un error no tumba a los demás', async () => {
  const { l, calls } = lib();
  const e = { es: 'tensiómetro', en: 'blood pressure monitor' };
  const out = await l.resolveAll([e, e, { es: 'x', en: 'x' }]);
  assert.equal(calls.search, 2);
  assert.equal(out.length, 3);
  const bad = lib({ search: { async search() { throw new Error('Modal caído'); }, async prepare() { return boxMesh(); } } });
  assert.deepEqual(await bad.l.resolveAll([e]), []);
});

test('fase 2: lo que no está se crea con el generador (tope por video), la visión decide; nunca anatomía', async () => {
  let made = 0;
  const gen = { name: 'fake-gen', license: 'propio', async generate() { made++; return boxMesh('#16A34A'); } };
  const noHits = { async search() { return [[]]; }, async prepare() { return boxMesh(); } };
  const { l, rows } = lib({ search: noHits, generator: gen, maxGenerated: 1, vision: async () => ({ pick: 1 }) });
  const a = await l.resolve({ es: 'regadera de jardín', en: 'garden watering can' });
  assert.equal(a?.key, 'garden_watering_can');
  assert.equal(rows.get('garden_watering_can')?.source, 'generated');
  assert.equal(a?.credit, null); // lo creado por nosotros no lleva crédito
  assert.equal(await l.resolve({ es: 'pala', en: 'shovel' }), null); // tope de 1 por video
  assert.equal(made, 1);
  const anat = lib({ search: noHits, generator: gen, vision: async () => ({ pick: 1 }) });
  assert.equal(await anat.l.resolve({ es: 'bazo', en: 'spleen', anatomy: true }), null);
  assert.equal(made, 1);
});

let browser: Browser;
before(async () => { browser = await launchStage3dBrowser(); });
after(async () => { await browser?.close(); });

test('miniatura real: el modelo se dibuja (no queda solo el fondo)', async () => {
  const jpeg = await puppeteerShot(browser, thumbHtml(threeSource(), runtimeSource('models.js'), boxMesh()), { width: 512, height: 512 });
  assert.ok(jpeg.length > 3000);
  const page = await browser.newPage();
  try {
    await page.setContent(`<canvas id=c width=512 height=512></canvas><script>const i=new Image();i.onload=()=>{const x=document.getElementById('c').getContext('2d');x.drawImage(i,0,0);const d=x.getImageData(256,300,1,1).data;window.__px=[d[0],d[1],d[2]];};i.src='data:image/jpeg;base64,${jpeg}';</script>`);
    await page.waitForFunction('window.__px');
    const [r, g, b] = (await page.evaluate('window.__px')) as number[];
    assert.ok(r > g + 40 && r > b + 40, `centro rojo (caja), salió ${r},${g},${b}`);
  } finally {
    await page.close();
  }
});

test('objeto de biblioteca en una escena: el guion lo acepta solo si está disponible y el motor lo dibuja', async () => {
  const narr = 'Este es el tensiómetro digital. Se coloca en el brazo y se presiona el botón para medir la presión arterial.';
  const raw = {
    stage: 'classroom', pattern: 'parts',
    pieces: [
      { id: 'tens', kind: 'prop', spot: 'center', prop: 'm:blood_pressure_monitor', size: 'medium' },
      { id: 'n1', kind: 'card', spot: 'board_left', text: 'En el brazo' },
      { id: 'n2', kind: 'card', spot: 'board_right', text: 'Presiona el botón' },
    ],
    beats: [
      { cue: 'Este es el tensiómetro', actions: [{ do: 'highlight', target: 'tens' }] },
      { cue: 'Se coloca en el brazo', actions: [{ do: 'show', target: 'n1' }] },
      { cue: 'se presiona el botón', actions: [{ do: 'show', target: 'n2' }] },
    ],
  };
  assert.throws(() => resolveStage3dSpec(raw, narr, { models: new Set(['otro']) }), Stage3dSpecError);
  const spec = resolveStage3dSpec(raw, narr, { models: new Set(['blood_pressure_monitor']) });
  const tl = buildTimeline(spec, null, 12);
  const page = await openStage3dPage(browser, buildStage3dTemplate(spec, tl, {
    brand: { primaryColor: '#1E3A8A', secondaryColor: '#0EA5E9', institutionName: '' }, images: {},
    models: { blood_pressure_monitor: boxMesh() },
  }));
  try {
    const visible = await page.evaluate(`(() => { window.__anim.seek(3); const o = window.__anim.ctx.scene.children.find((c) => c.userData && c.userData.pieceId === 'tens'); return !!(o && o.visible && o.userData.model); })()`);
    assert.equal(visible, true);
    assert.deepEqual(await checkStage3dLayout(page, tl), []);
  } finally {
    await page.close();
  }
});

test('consultas de anatomía sin relleno', () => {
  const { anatomyQueries } = require('./asset-library');
  assert.deepEqual(anatomyQueries('human lungs anatomy model'), ['human lungs anatomy model', 'lungs', 'lung']);
  assert.deepEqual(anatomyQueries('human arm with blood pressure cuff'), ['human arm with blood pressure cuff', 'arm']);
  assert.deepEqual(anatomyQueries('heart'), ['heart']);
  assert.ok(anatomyQueries('human pelvis').includes('pelvis'));
});
