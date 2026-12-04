/**
 * Prueba de la biblioteca de conceptos con servicios reales (cuesta centavos: Claude visión + Modal):
 * resuelve una lista de entidades y guarda una hoja con la miniatura del modelo elegido para cada una.
 *
 *   ANTHROPIC_API_KEY=… STAGE3D_ASSETS_SEARCH_URL=… STAGE3D_MODAL_KEY=… STAGE3D_MODAL_SECRET=… \
 *     npx ts-node tools/stage3d/library-trial.ts <salida> ["tensiómetro=blood pressure monitor" …]
 *
 * Usa un almacén en archivos dentro de <salida> (no la base de datos).
 */
import * as fs from 'fs';
import * as path from 'path';
import { Logger } from '@nestjs/common';
import { AssetLibrary, ConceptRow, puppeteerShot, thumbHtml } from '../../src/modules/stage3d/asset-library';
import { assetClientConfigFromEnv, modalAssetSearch } from '../../src/modules/stage3d/asset-client';
import { claudeCalls } from '../../src/modules/stage3d/claude';
import { launchStage3dBrowser } from '../../src/modules/stage3d/browser';
import { runtimeSource, threeSource } from '../../src/modules/stage3d/template';

const DEFAULT = [
  'tensiómetro=blood pressure monitor with arm cuff', 'estetoscopio=stethoscope', 'balancín petrolero=oil pumpjack',
  'planta de maíz=corn plant', 'extintor=fire extinguisher', 'montacargas=forklift', 'panel solar=solar panel',
  'casco de seguridad=safety hard hat', 'computador portátil=laptop computer', 'tractor=farm tractor',
  'corazón=human heart!', 'pulmón izquierdo=left lung!', 'riñón=kidney!', 'aorta=aorta!',
];

async function main(): Promise<void> {
  const out = process.argv[2];
  if (!out) throw new Error('falta la carpeta de salida');
  fs.mkdirSync(out, { recursive: true });
  const cfg = assetClientConfigFromEnv();
  if (!cfg) throw new Error('falta STAGE3D_ASSETS_SEARCH_URL / STAGE3D_MODAL_KEY / STAGE3D_MODAL_SECRET');
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('falta ANTHROPIC_API_KEY');
  const items = (process.argv.slice(3).length ? process.argv.slice(3) : DEFAULT).map((s) => {
    const [es, enRaw] = s.split('=');
    return { es, en: enRaw.replace(/!$/, ''), anatomy: enRaw.endsWith('!') };
  });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { default: Anthropic } = require('@anthropic-ai/sdk');
  let spent = 0;
  const { vision } = claudeCalls(new Anthropic(), 'claude-haiku-5-5', (r) => { spent += r.price.cost; });
  const storeFile = path.join(out, 'concepts.json');
  const rows: Record<string, ConceptRow> = fs.existsSync(storeFile) ? JSON.parse(fs.readFileSync(storeFile, 'utf8')) : {};
  const browser = await launchStage3dBrowser();
  const lib = new AssetLibrary({
    store: { get: async (k) => rows[k] ?? null, save: async (r) => { rows[r.key] = { ...r, updated_at: new Date() }; fs.writeFileSync(storeFile, JSON.stringify(rows, null, 1)); } },
    search: modalAssetSearch(cfg), vision,
    shot: (html, size) => puppeteerShot(browser, html, size),
    dir: path.join(out, 'meshes'), threeJs: threeSource(), modelsJs: runtimeSource('models.js'),
    logger: new Logger('library-trial'), jobId: 'trial',
  });
  const t0 = Date.now();
  const res = await Promise.all(items.map(async (e) => ({ e, r: await lib.resolve(e).catch((err: Error) => { console.log(`  ${e.es}: ERROR ${err.message}`); return null; }) })));
  const thumbs: string[] = [];
  for (const { e, r } of res) {
    console.log(`${r ? '✔' : '✖'} ${e.es} (${e.en})${r ? ` → ${r.credit?.title ?? r.key} [${r.credit?.license ?? 'CC0'}] ${r.mesh.faces ?? '?'} caras` : ''}`);
    if (r) thumbs.push(`<figure style="margin:0;width:320px;font:600 18px sans-serif;text-align:center"><img style="width:320px;height:320px" src="data:image/jpeg;base64,${await puppeteerShot(browser, thumbHtml(threeSource(), runtimeSource('models.js'), r.mesh), { width: 512, height: 512 })}"><figcaption>${e.es}</figcaption></figure>`);
  }
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1200 });
  await page.setContent(`<body style="margin:0;display:flex;flex-wrap:wrap;gap:8px;background:#fff">${thumbs.join('')}</body>`);
  await page.screenshot({ path: path.join(out, 'hoja.jpg'), type: 'jpeg', quality: 75, fullPage: true });
  await browser.close();
  console.log(`\n${res.filter((x) => x.r).length}/${items.length} resueltos en ${Math.round((Date.now() - t0) / 1000)} s; Claude US$${spent.toFixed(4)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
