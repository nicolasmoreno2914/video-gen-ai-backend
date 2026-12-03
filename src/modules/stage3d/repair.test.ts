import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { repairStage3dRaw } from './repair';
import { resolveStage3dSpec } from './spec';

const NARR = 'Mira la pizarra con atención. Primero revisa los peldaños de la escalera. Luego usa un pañuelo limpio siempre.';

test('acomoda ids con ñ, lugares de otro escenario, lugares repetidos y actores equivocados; el resultado es válido', () => {
  const raw: Record<string, unknown> = {
    stage: 'office', pattern: 'steps',
    pieces: [
      { id: 'titulo', kind: 'card', spot: 'board', text: 'Revisión' },
      { id: 'peldaños', kind: 'card', spot: 'whiteboard_left', text: 'Peldaños' },
      { id: 'pañuelo', kind: 'card', spot: 'whiteboard_left', text: 'Pañuelo' },
      { id: 'guia', kind: 'actor', spot: 'center' },
    ],
    beats: [
      { cue: 'Mira la pizarra', actions: [{ do: 'show', target: 'titulo' }] },
      { cue: 'revisa los peldaños', actions: [{ do: 'show', target: 'peldaños' }, { do: 'point', actor: 'titulo', target: 'peldaños' }] },
      { cue: 'usa un pañuelo', actions: [{ do: 'show', target: 'pañuelo' }, { do: 'gesture', actor: 'presentador', anim: 'nod' }] },
    ],
  };
  const fixes = repairStage3dRaw(raw);
  assert.ok(fixes.length >= 5, fixes.join('\n'));
  const spec = resolveStage3dSpec(raw, NARR);
  const spots = spec.pieces.map((p) => p.spot);
  assert.equal(new Set(spots).size, spots.length);
  assert.deepEqual(spec.pieces.map((p) => p.id), ['titulo', 'peldanos', 'panuelo', 'guia']);
  assert.ok(spec.pieces.filter((p) => p.kind === 'card').every((p) => ['screen', 'whiteboard_left', 'whiteboard_right'].includes(p.spot)));
  assert.equal((spec.beats[1].actions[1] as { actor: string }).actor, 'guia');
});

test('sin actores: point se vuelve highlight y gesture se quita', () => {
  const raw: Record<string, unknown> = {
    stage: 'classroom', pattern: 'steps',
    pieces: [{ id: 'a', kind: 'card', spot: 'board', text: 'A' }],
    beats: [{ cue: 'x', actions: [{ do: 'show', target: 'a' }, { do: 'point', actor: 'guia', target: 'a' }, { do: 'gesture', actor: 'guia', anim: 'nod' }] }],
  };
  repairStage3dRaw(raw);
  assert.deepEqual((raw.beats as Array<{ actions: unknown[] }>)[0].actions, [{ do: 'show', target: 'a' }, { do: 'highlight', target: 'a' }]);
});

test('un guion correcto no se toca', () => {
  const raw = { stage: 'classroom', pattern: 'steps', pieces: [{ id: 'a', kind: 'card', spot: 'board', text: 'A' }], beats: [] };
  const before = JSON.stringify(raw);
  assert.deepEqual(repairStage3dRaw(raw), []);
  assert.equal(JSON.stringify(raw), before);
});

test('objeto inexistente → tarjeta con ilustración; write en la oficina → screen; gesto inválido → talk', () => {
  const raw: Record<string, unknown> = {
    stage: 'office', pattern: 'steps',
    pieces: [{ id: 'plato', kind: 'prop', spot: 'desk', prop: 'plate' }, { id: 'guia', kind: 'actor', spot: 'center' }],
    beats: [
      { cue: 'Mira la pizarra', actions: [{ do: 'gesture', actor: 'guia', anim: 'point' }] },
      { cue: 'revisa los peldaños', actions: [{ do: 'stage', name: 'write', args: { text: 'Hola' } }] },
      { cue: 'usa un pañuelo', actions: [{ do: 'highlight', target: 'plato' }] },
    ],
  };
  repairStage3dRaw(raw);
  const spec = resolveStage3dSpec(raw, NARR);
  const plato = spec.pieces.find((p) => p.id === 'plato')!;
  assert.equal(plato.kind, 'card');
  assert.ok(plato.image);
  assert.deepEqual(spec.beats[0].actions[0], { do: 'show', target: 'plato' });
  assert.equal((spec.beats[0].actions[1] as { anim: string }).anim, 'talk');
  assert.equal((spec.beats[1].actions[0] as { name: string }).name, 'screen');
});
