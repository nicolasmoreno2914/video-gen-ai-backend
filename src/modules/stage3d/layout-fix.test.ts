import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { autoFixLayout, candidateSpots } from './layout-fix';
import type { Stage3dChecker } from './preview';
import { resolveStage3dSpec, Stage3dSpec } from './spec';

const NARR = 'Mira el escritorio y la silla de la oficina con mucho cuidado antes de sentarte a trabajar hoy.';
const P = (id: string, spot: string, prop: string) => ({ id, kind: 'prop', spot, prop });
const build = (props: unknown[]) => resolveStage3dSpec({
  stage: 'office', pattern: 'steps',
  pieces: [{ id: 'a', kind: 'label', spot: 'desk', text: 'Escritorio' }, { id: 'b', kind: 'label', spot: 'chair', text: 'Silla' }, ...props],
  beats: [
    { cue: 'Mira el escritorio', actions: [{ do: 'show', target: 'a' }] },
    { cue: 'la silla', actions: [{ do: 'show', target: 'b' }] },
    { cue: 'con mucho cuidado', actions: [{ do: 'highlight', target: 'b' }] },
  ],
}, NARR);

/** Revisión simulada: "a" tapa a "b" mientras estén en desk y chair y "a" siga visible al final. */
const checker = (): Stage3dChecker => ({
  async check(spec: Stage3dSpec) {
    const a = spec.pieces.find((p) => p.id === 'a')!;
    const hidden = spec.beats.some((b) => b.actions.some((x) => x.do === 'hide' && x.target === 'a'));
    const bad = a.spot === 'desk' && !hidden;
    return { issues: bad ? [{ t: 3, kind: 'overlap', detail: 'la pieza "a" tapa a "b" (30 %)' }] : [], mosaic: null, timeline: { duration: 9, actions: [], shots: [], speech: [] } };
  },
  async close() {},
});

test('con lugar libre: mueve la pieza al más cercano del mismo tipo', async () => {
  const spec = build([]);
  assert.ok(candidateSpots(spec, 'a').length > 0);
  assert.ok(!candidateSpots(spec, 'a').some((s) => ['screen', 'whiteboard_left', 'whiteboard_right', 'door', 'chair'].includes(s)));
  const r = await autoFixLayout(spec, NARR, checker());
  assert.deepEqual(r.issues, []);
  assert.notEqual(r.spec.pieces.find((p) => p.id === 'a')!.spot, 'desk');
});

test('sin lugar libre: la anterior se oculta cuando aparece la otra', async () => {
  const spec = build([P('p1', 'left', 'plant'), P('p2', 'center', 'printer'), P('p3', 'right', 'plant'), P('p4', 'cabinet', 'folder'), P('p5', 'side_table', 'coffee')]);
  assert.deepEqual(candidateSpots(spec, 'a'), []);
  const r = await autoFixLayout(spec, NARR, checker());
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.spec.beats[1].actions[0], { do: 'hide', target: 'a' });
});
