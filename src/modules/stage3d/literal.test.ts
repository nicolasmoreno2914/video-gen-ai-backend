import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { checkLiteralProps, cleanEntities, entityQuestions, narrationFitsWorld, propNamed } from './literal';
import { resolveStage3dSpec, Stage3dSpecError } from './spec';

const HEART = 'El corazón funciona como una bomba. Cada vez que late, empuja la sangre hacia las arterias. ' +
  'Por eso la presión se escribe con dos números: el primero es la sistólica y el segundo la diastólica.';

test('el balancín petrolero para explicar el corazón (caso real) es un error', () => {
  const spec = resolveStage3dSpec({
    stage: 'world', pattern: 'parts',
    pieces: [{ id: 'bomba', kind: 'prop', spot: 'C2', prop: 'pumpjack' }, { id: 'n1', kind: 'label', spot: 'B1', text: 'Sistólica' }],
    beats: [
      { cue: 'El corazón funciona', actions: [{ do: 'show', target: 'bomba' }] },
      { cue: 'empuja la sangre', actions: [{ do: 'highlight', target: 'bomba' }] },
      { cue: 'el primero es la sistólica', actions: [{ do: 'show', target: 'n1' }] },
    ],
  }, HEART);
  assert.throws(() => checkLiteralProps(spec, HEART), (e: unknown) => e instanceof Stage3dSpecError && /pumpjack.*no aparece en la narración/.test((e as Error).message));
  assert.equal(narrationFitsWorld(HEART), false);
});

test('las escenas de referencia (a mano) pasan: sus objetos están en la narración', () => {
  const dir = path.join(__dirname, 'examples');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json') && !x.endsWith('.classic.json'))) {
    const ex = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const spec = resolveStage3dSpec(ex.spec, ex.narration);
    assert.doesNotThrow(() => checkLiteralProps(spec, ex.narration), f);
    if (spec.stage === 'world') assert.ok(narrationFitsWorld(ex.narration), `${f}: mundo sin lugar`);
  }
});

test('palabras al inicio de palabra: "res" no cuenta dentro de "presión"; los adornos siempre pasan', () => {
  assert.equal(propNamed('cow', 'la presión arterial'), false);
  assert.equal(propNamed('cow', 'el ganado de la finca'), true);
  assert.equal(propNamed('pumpjack', 'un balancín típico da seis golpes'), true);
  assert.equal(narrationFitsWorld('Perforamos el pozo hasta la roca almacén'), true);
});

test('entidades limpias y preguntas para la revisión visual', () => {
  assert.deepEqual(cleanEntities(['corazón', 'Corazón', '', 42, 'arterias', 'a', 'b', 'c', 'd']), ['corazón', 'arterias', 'a', 'b', 'c']);
  assert.deepEqual(cleanEntities('x'), []);
  const q = entityQuestions(['tensiómetro']);
  assert.match(q, /¿Se ve o se nombra claramente "tensiómetro"/);
  assert.match(q, /una máquina para explicar un órgano/);
  assert.equal(entityQuestions([]), '');
});

test('partes sueltas de un órgano se piden como el órgano completo', () => {
  const { cleanEntities3d } = require('./literal');
  assert.deepEqual(cleanEntities3d([
    { es: 'válvula cardíaca', en: 'heart valve model', anatomy: true },
    { es: 'ventrículo izquierdo', en: 'left ventricle', anatomy: true },
    { es: 'alvéolos', en: 'lung alveoli', anatomy: true },
    { es: 'válvula de paso', en: 'water valve', anatomy: false },
  ]), [
    { es: 'corazón', en: 'heart', anatomy: true },
    { es: 'pulmones', en: 'lung', anatomy: true },
    { es: 'válvula de paso', en: 'water valve', anatomy: false },
  ]);
});
