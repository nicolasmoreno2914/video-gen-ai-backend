import { after, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { Stage3dPreview } from './preview';
import { buildSimpleStage3d, sentenceCues } from './simple';

const GOLDEN = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'tools', 'stage3d', 'golden.json'), 'utf8')) as Array<{ title: string; narration: string; on_screen_text: string[] }>;
const preview = new Stage3dPreview();
after(async () => { await preview.close(); });

test('cues al inicio de frases, literales y separados', () => {
  const cues = sentenceCues('Primero moja tus manos con agua tibia. Luego aplica jabón y frota bien las palmas. Al final seca con una toalla limpia y seca.', 4);
  assert.deepEqual(cues.slice(0, 3), ['Primero moja tus', 'Luego aplica jabón', 'Al final seca']);
});

test('los textos de pantalla aparecen como tarjetas, uno por frase; un texto con cifra inventada se descarta', () => {
  const narr = 'Primero moja tus manos con agua tibia. Luego aplica jabón y frota bien las palmas. Al final seca con una toalla limpia y seca.';
  const spec = buildSimpleStage3d({ title: 'Lavado de manos', narration: narr, on_screen_text: ['Moja tus manos', 'Frota 40 segundos', 'Seca bien'] }, { sceneImage: false })!;
  const cards = spec.pieces.filter((p) => p.kind === 'card').map((p) => p.text);
  assert.deepEqual(cards, ['Moja tus manos', 'Seca bien']);
  const shows = spec.beats.map((b) => b.actions.filter((a) => a.do === 'show').length);
  assert.deepEqual(shows, [0, 1, 1]);
});

test('narración muy corta: no hay 3D simple', () => {
  assert.equal(buildSimpleStage3d({ title: 'Hola', narration: 'Hola a todos.' }, { sceneImage: false }), null);
});

test('3D simple con las 20 narraciones del set: siempre válido y sin problemas de distribución', async () => {
  const bad: string[] = [];
  for (const g of GOLDEN) {
    for (const [sceneImage, texts] of [[false, true], [true, true], [false, false]] as const) {
      const spec = buildSimpleStage3d({ ...g, on_screen_text: texts ? g.on_screen_text : [] }, { sceneImage });
      if (!spec) { bad.push(`${g.title}: sin guion`); continue; }
      const { issues } = await preview.check(spec, g.narration);
      if (issues.length) bad.push(`${g.title} (imagen: ${sceneImage}, textos: ${texts}): ${issues.map((i) => i.detail).join('; ')}`);
    }
  }
  assert.deepEqual(bad, []);
});
