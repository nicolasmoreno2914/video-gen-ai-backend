import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { ALL_SHOTS, PATTERN_DEFS, PATTERNS } from './library/patterns';
import { STAGE_DEFS, STAGES } from './library/stages';
import { stage3dDirectorPrompt, stage3dSpecPrompt } from './prompt';
import { GESTURES, PIECE_KINDS, resolveStage3dSpec } from './spec';

test('el catálogo describe todo lugar, acción propia y patrón (para el prompt de la IA)', () => {
  for (const id of STAGES) {
    const st = STAGE_DEFS[id];
    assert.ok(st.use, `${id}: falta use`);
    for (const s of st.spots) assert.ok(st.spotNotes[s], `${id}: falta la nota del lugar ${s}`);
    for (const a of Object.keys(st.actions)) assert.ok(st.actionNotes[a], `${id}: falta la nota de la acción ${a}`);
    for (const k of Object.keys(st.spotNotes)) assert.ok(st.spots.includes(k), `${id}: nota de un lugar que no existe: ${k}`);
    for (const k of Object.keys(st.shotNotes)) assert.ok((ALL_SHOTS as readonly string[]).includes(k), `${id}: nota de una toma que no existe: ${k}`);
  }
  for (const p of PATTERNS) assert.ok(PATTERN_DEFS[p].use, `${p}: falta use`);
});

test('el prompt del escritor menciona todo lo del catálogo', () => {
  const p = stage3dSpecPrompt();
  const must = [
    ...STAGES, ...PATTERNS, ...ALL_SHOTS, ...PIECE_KINDS, ...GESTURES,
    // (los lugares de una cuadrícula van resumidos en spotSummary)
    ...STAGES.flatMap((s) => [...(STAGE_DEFS[s].spotSummary ? [] : STAGE_DEFS[s].spots), ...STAGE_DEFS[s].props, ...Object.keys(STAGE_DEFS[s].actions)]),
    'show', 'hide', 'highlight', 'point', 'walk', 'gesture', 'wear', 'stamp', 'count', 'mark', 'shot', 'stage', 'scene_image',
  ];
  for (const m of must) assert.match(p, new RegExp(`\\b${m}\\b`), `falta "${m}" en el prompt`);
  assert.match(p, /droplet/, 'incluye la lista de ilustraciones');
});

test('el prompt del director nombra los escenarios y patrones', () => {
  const p = stage3dDirectorPrompt();
  for (const m of [...STAGES, ...PATTERNS, 'classic', 'scene_image']) assert.match(p, new RegExp(`\\b${m}\\b`), m);
});

test('los ejemplos del prompt son guiones válidos', () => {
  const dir = path.join(__dirname, 'examples');
  for (const id of ['lavado-manos', 'epp-seguridad', 'excel-suma', 'mundo-estanque']) {
    const s = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
    assert.doesNotThrow(() => resolveStage3dSpec(s.spec, s.narration), id);
  }
});
