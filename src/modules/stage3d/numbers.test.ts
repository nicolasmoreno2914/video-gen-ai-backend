import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { checkStage3dNumbers, shownNumbers } from './numbers';
import { resolveStage3dSpec, Stage3dSpecError } from './spec';

const SCENES = path.join(__dirname, 'examples');

test('las 5 escenas de referencia no muestran cifras inventadas', () => {
  const files = fs.readdirSync(SCENES).filter((f) => f.endsWith('.json') && !f.endsWith('.classic.json'));
  assert.equal(files.length, 5);
  for (const f of files) {
    const s = JSON.parse(fs.readFileSync(path.join(SCENES, f), 'utf8'));
    assert.doesNotThrow(() => checkStage3dNumbers(resolveStage3dSpec(s.spec, s.narration), s.narration), f);
  }
});

const NARR = 'Anota tus gastos del mes. Selecciona la celda B6. El total es lo que gastas.';
const sheet = (rows: unknown, total: number, card = 'Gastos del mes') => resolveStage3dSpec({
  stage: 'spreadsheet', pattern: 'steps',
  pieces: [{ id: 't', kind: 'card', spot: 'left', text: card }],
  beats: [
    { cue: 'Anota tus gastos', actions: [{ do: 'stage', name: 'fill', args: { rows } }, { do: 'show', target: 't' }] },
    { cue: 'Selecciona la celda B6', actions: [{ do: 'stage', name: 'select_cell', args: { cell: 'B6' } }] },
    { cue: 'El total es', actions: [{ do: 'stage', name: 'result', args: { cell: 'B6', value: total } }] },
  ],
}, NARR);

test('las filas de la hoja son datos de práctica; el total debe ser su suma o decirse', () => {
  const ok = sheet([['Arriendo', 800000], ['Mercado', 450000]], 1250000);
  assert.doesNotThrow(() => checkStage3dNumbers(ok, NARR));
  const shown = shownNumbers(ok).map(([n]) => n);
  assert.ok(shown.includes(1250000), 'el resultado se revisa');
  assert.ok(!shown.includes(800000), 'las filas no se revisan');
  assert.ok(!shown.includes(6), 'la celda B6 no es una cifra');
  // Total dicho en la narración aunque no sea la suma (p. ej. un ejercicio con filas parciales)
  assert.doesNotThrow(() => checkStage3dNumbers(sheet([['Arriendo', 800000]], 1500000), NARR + ' En total, 1.500.000 pesos.'));
});

test('un total incoherente o una cifra inventada en un texto se rechaza con un mensaje para la IA', () => {
  assert.throws(() => checkStage3dNumbers(sheet([['Arriendo', 800000], ['Mercado', 450000]], 1300000), NARR),
    (e: Error) => e instanceof Stage3dSpecError && /1\.300\.000/.test(e.message) && /no aparece en la narración/.test(e.message));
  assert.throws(() => checkStage3dNumbers(sheet([['Arriendo', 800000]], 800000, 'Ahorra el 30 %'), NARR), /30/);
  // Promedio (como =PROMEDIO), redondeado a 2 decimales
  assert.doesNotThrow(() => checkStage3dNumbers(sheet([['Mat', 85], ['Esp', 90], ['Cie', 80.5], ['His', 85.5]], 85.25), NARR));
  assert.doesNotThrow(() => checkStage3dNumbers(sheet([['A', 1], ['B', 1], ['C', 2]], 1.33), NARR));
  // Un porcentaje que sale de las filas sí vale: 600.000 de 1.000.000 = 60 %
  assert.doesNotThrow(() => checkStage3dNumbers(sheet([['Arriendo', 600000], ['Mercado', 400000]], 1000000, 'Arriendo: 60 %'), NARR));
  assert.throws(() => checkStage3dNumbers(sheet([['Arriendo', 600000], ['Mercado', 400000]], 1000000, 'Arriendo: 65 %'), NARR), /65/);
});

test('números, count y sellos', () => {
  const narr = 'Lávate las manos durante veinte segundos. Así eliminas el 99 % de los gérmenes.';
  const spec = (to: number, stamp: string) => resolveStage3dSpec({
    stage: 'classroom', pattern: 'steps',
    pieces: [{ id: 'n', kind: 'number', spot: 'center', value: 0, text: 'segundos' }],
    beats: [
      { cue: 'Lávate las manos', actions: [{ do: 'show', target: 'n' }] },
      { cue: 'durante veinte segundos', actions: [{ do: 'count', target: 'n', to }] },
      { cue: 'Así eliminas', actions: [{ do: 'stamp', text: stamp, tone: 'correct' }] },
    ],
  }, narr);
  assert.doesNotThrow(() => checkStage3dNumbers(spec(20, '99 %'), narr), 'veinte dicho con palabras');
  assert.throws(() => checkStage3dNumbers(spec(30, '99 %'), narr), /30/);
  assert.throws(() => checkStage3dNumbers(spec(20, '95 %'), narr), /95/);
});
