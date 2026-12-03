import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { ALL_SHOTS, PATTERN_DEFS } from './patterns';
import { STAGE_DEFS, STAGES } from './stages';

const RUNTIME = path.join(__dirname, '..', 'runtime');

test('cada escenario tiene su runtime con todos sus lugares y las 7 tomas', () => {
  for (const id of STAGES) {
    const file = path.join(RUNTIME, `stage-${id}.js`);
    assert.ok(fs.existsSync(file), `falta ${file}`);
    const code = fs.readFileSync(file, 'utf8');
    // El mundo arma su cuadrícula de lugares en código (A0–G4)
    if (id !== 'world') for (const spot of STAGE_DEFS[id].spots) assert.match(code, new RegExp(`\\b${spot}:\\s`), `${id}: falta el lugar ${spot}`);
    // (El mundo calcula sus tomas según el sujeto: basta con que defina cada nombre)
    for (const shot of ALL_SHOTS) assert.match(code, new RegExp(id === 'world' ? `\\b${shot}:\\s` : `\\b${shot}:\\s*\\{\\s*pos`), `${id}: falta la toma ${shot}`);
    for (const action of Object.keys(STAGE_DEFS[id].actions)) assert.match(code, new RegExp(`'${action}'`), `${id}: falta la acción ${action}`);
  }
});

test('los objetos de cada escenario existen en props.js', () => {
  const code = fs.readFileSync(path.join(RUNTIME, 'props.js'), 'utf8') + fs.readFileSync(path.join(RUNTIME, 'props-world.js'), 'utf8');
  for (const id of STAGES) for (const p of STAGE_DEFS[id].props) assert.match(code, new RegExp(`case '${p}'`), `${id}: falta el objeto ${p}`);
});

test('las tomas recomendadas de los patrones son tomas válidas', () => {
  for (const p of Object.values(PATTERN_DEFS)) for (const s of p.shots) assert.ok((ALL_SHOTS as readonly string[]).includes(s), `${p.id}: ${s}`);
});
