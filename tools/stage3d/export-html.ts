import * as fs from 'fs';
import * as path from 'path';
import { resolveStage3dSpec } from '../../src/modules/stage3d/spec';
import { buildStage3dTemplate, resolveImages } from '../../src/modules/stage3d/template';
import { buildTimeline } from '../../src/modules/stage3d/timing';
import type { BenchScene } from './bench';
import { fakeWordTimings } from '../../src/modules/stage3d/estimated-timings';

// Escribe el HTML listo de cada escena de referencia + su duración (para dibujarlas en Modal).
// Uso: npx ts-node tools/stage3d/export-html.ts <carpeta de salida> [id de escena ...]

const BRAND = { primaryColor: '#1E3A8A', secondaryColor: '#0EA5E9', institutionName: 'Cursia' };
const SCENES_DIR = path.join(__dirname, '..', '..', 'src', 'modules', 'stage3d', 'examples');

function main(): void {
  const [outDir, ...ids] = process.argv.slice(2);
  if (!outDir) throw new Error('falta la carpeta de salida');
  fs.mkdirSync(outDir, { recursive: true });
  const files = fs.readdirSync(SCENES_DIR).filter((f) => f.endsWith('.json') && !f.endsWith('.classic.json'));
  const index: Array<{ id: string; duration: number; file: string }> = [];
  for (const f of files) {
    const scene = JSON.parse(fs.readFileSync(path.join(SCENES_DIR, f), 'utf8')) as BenchScene;
    if (ids.length && !ids.includes(scene.id)) continue;
    const spec = resolveStage3dSpec(scene.spec, scene.narration);
    const { words, duration } = fakeWordTimings(scene.narration);
    const html = buildStage3dTemplate(spec, buildTimeline(spec, words, duration), { brand: BRAND, images: resolveImages(spec, null) });
    const file = `${scene.id}.html`;
    fs.writeFileSync(path.join(outDir, file), html);
    index.push({ id: scene.id, duration, file });
  }
  fs.writeFileSync(path.join(outDir, 'scenes.json'), JSON.stringify(index, null, 2));
  console.log(index.map((s) => `${s.id}: ${s.duration.toFixed(2)} s`).join('\n'));
}

main();
