import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { WordTiming } from '../slides/reveal-timing';
import { Stage3dSpec } from './spec';
import { ACTION_SECONDS, buildTimeline, MIN_SHOT_GAP, END_GUARD, MAX_PROGRESSIVE, speechSpans } from './timing';

/** Una palabra cada 0,4 s. */
function words(text: string, start = 0.5): WordTiming[] {
  return text.split(/\s+/).filter(Boolean).map((w, i) => ({ text: w, start: start + i * 0.4, end: start + i * 0.4 + 0.35 }));
}

const NARR = 'Primero moja tus manos con agua. Luego aplica jabón y frota las palmas. Después limpia entre los dedos. Al final seca con una toalla limpia.';

function spec(beats: Stage3dSpec['beats'], pattern: Stage3dSpec['pattern'] = 'steps'): Stage3dSpec {
  return {
    stage: 'classroom', pattern, seed: 'x',
    pieces: [
      { id: 'guia', kind: 'actor', spot: 'right', text: null, image: null, prop: null, value: null, tone: 'neutral', visible: true },
      { id: 'a', kind: 'card', spot: 'board_left', text: 'A', image: null, prop: null, value: null, tone: 'neutral', visible: false },
      { id: 'b', kind: 'card', spot: 'board', text: 'B', image: null, prop: null, value: null, tone: 'neutral', visible: false },
      { id: 'c', kind: 'card', spot: 'board_right', text: 'C', image: null, prop: null, value: null, tone: 'neutral', visible: false },
    ],
    beats,
  };
}

const BEATS: Stage3dSpec['beats'] = [
  { cue: 'moja tus manos', actions: [{ do: 'show', target: 'a' }, { do: 'point', actor: 'guia', target: 'a' }] },
  { cue: 'aplica jabón', actions: [{ do: 'show', target: 'b' }, { do: 'shot', name: 'focus' }] },
  { cue: 'entre los dedos', actions: [{ do: 'stage', name: 'write', args: { text: 'Entre dedos' } }] },
  { cue: 'seca con una toalla', actions: [{ do: 'show', target: 'c' }, { do: 'stamp', text: 'LISTO', tone: 'correct' }] },
];

const wordStart = (ws: WordTiming[], w: string) => ws.find((x) => x.text.toLowerCase().startsWith(w))!.start;

test('cada beat empieza un instante antes de su frase', () => {
  const ws = words(NARR);
  const tl = buildTimeline(spec(BEATS), ws, 30);
  const first = (beat: number) => Math.min(...tl.actions.filter((a) => a.beat === beat).map((a) => a.start));
  for (const [beat, w] of [[0, 'moja'], [1, 'aplica'], [2, 'entre'], [3, 'seca']] as const) {
    const delta = first(beat) - wordStart(ws, w);
    assert.ok(delta >= -0.3 && delta <= 0.1, `beat ${beat}: ${delta.toFixed(2)} s respecto de "${w}" (C3)`);
  }
});

test('toma de apertura en t=0 y duraciones de la tabla', () => {
  const tl = buildTimeline(spec(BEATS), words(NARR), 30);
  assert.deepEqual(tl.shots[0], { start: 0, name: 'wide' });
  const show = tl.actions.find((a) => a.action.do === 'show')!;
  assert.ok(Math.abs(show.end - show.start - ACTION_SECONDS.show) < 1e-9);
});

test('dentro de un beat: la toma arranca con el beat y no retrasa lo demás; el resto se escalona 0,2 s', () => {
  const tl = buildTimeline(spec(BEATS), words(NARR), 30);
  const b1 = tl.actions.filter((a) => a.beat === 1);
  const shotA = b1.find((a) => a.action.do === 'shot')!;
  const showA = b1.find((a) => a.action.do === 'show')!;
  assert.ok(Math.abs(showA.start - shotA.start) < 1e-9);
  const b3 = tl.actions.filter((a) => a.beat === 3);
  assert.ok(Math.abs(b3[1].start - b3[0].start - 0.2) < 1e-9);
});

test('acciones de un actor esperan a que termine de caminar', () => {
  const s = spec([
    { cue: 'moja tus manos', actions: [{ do: 'show', target: 'a' }, { do: 'walk', actor: 'guia', to: 'center' }, { do: 'point', actor: 'guia', target: 'a' }] },
    ...BEATS.slice(1),
  ]);
  const tl = buildTimeline(s, words(NARR), 30);
  const walk = tl.actions.find((a) => a.action.do === 'walk')!;
  const point = tl.actions.find((a) => a.action.do === 'point')!;
  assert.ok(point.start >= walk.end - 1e-9);
});

test('frase inexistente o repetida: se conserva el orden (Review Focus 1)', () => {
  const s = spec([
    BEATS[0],
    { ...BEATS[1], cue: 'algo que nunca se dijo' },
    { ...BEATS[2], cue: 'manos' },
    BEATS[3],
  ]);
  const tl = buildTimeline(s, words(NARR), 30);
  const starts = [0, 1, 2, 3].map((b) => Math.min(...tl.actions.filter((a) => a.beat === b).map((a) => a.start)));
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] > starts[i - 1], `beats en orden: ${starts.join(', ')}`);
});

test('escena muy corta: nada se sale del final (Review Focus 3)', () => {
  const tl = buildTimeline(spec(BEATS), words(NARR, 0.2).map((w) => ({ ...w, start: w.start / 6, end: w.end / 6 })), 5);
  for (const a of tl.actions) {
    assert.ok(a.end <= 5 - END_GUARD + 1e-9, `${a.action.do} termina en ${a.end}`);
    assert.ok(a.end - a.start >= 0.25 - 1e-9);
    assert.ok(a.start >= 0);
  }
});

test('cortes de cámara separados al menos 2,5 s; si no caben, se descartan (C5)', () => {
  const s = spec([
    { cue: 'moja tus manos', actions: [{ do: 'shot', name: 'focus' }, { do: 'show', target: 'a' }] },
    { cue: 'aplica jabón', actions: [{ do: 'shot', name: 'over_shoulder' }, { do: 'show', target: 'b' }] },
    { cue: 'entre los dedos', actions: [{ do: 'show', target: 'c' }] },
  ]);
  const tl = buildTimeline(s, words(NARR), 30);
  for (let i = 1; i < tl.shots.length; i++) {
    assert.ok(tl.shots[i].start - tl.shots[i - 1].start >= MIN_SHOT_GAP - 1e-9, JSON.stringify(tl.shots));
  }
  // Las tomas en tl.shots y las acciones shot son las mismas
  assert.equal(tl.actions.filter((a) => a.action.do === 'shot').length, tl.shots.length - 1);
});

test('sin tiempos de voz: reparto uniforme y en orden', () => {
  const tl = buildTimeline(spec(BEATS), null, 20);
  const starts = [0, 1, 2, 3].map((b) => Math.min(...tl.actions.filter((a) => a.beat === b).map((a) => a.start)));
  for (let i = 1; i < 4; i++) assert.ok(starts[i] - starts[i - 1] > 2);
});


test('tramos de habla: palabras seguidas se unen, las pausas los separan', () => {
  const ws: WordTiming[] = [
    { text: 'a', start: 0, end: 0.3 }, { text: 'b', start: 0.4, end: 0.7 }, { text: 'c.', start: 0.8, end: 1.1 },
    { text: 'd', start: 1.6, end: 1.9 },
  ];
  assert.deepEqual(speechSpans(ws), [[0, 1.1], [1.6, 1.9]]);
  assert.deepEqual(speechSpans(null), []);
});

test('escribir/teclear se estira al ritmo de la voz hasta el siguiente beat (máx. 6 s)', () => {
  const tl = buildTimeline(spec(BEATS), words(NARR), 30);
  const w = tl.actions.find((a) => a.action.do === 'stage')!;
  const next = Math.min(...tl.actions.filter((a) => a.beat === 3).map((a) => a.start));
  assert.ok(w.end <= next - 0.4 + 1e-9, `termina antes del siguiente beat (${w.end} / ${next})`);
  assert.ok(w.end - w.start <= MAX_PROGRESSIVE + 1e-9);
  assert.ok(w.end - w.start > 1.5, `se estiró (${(w.end - w.start).toFixed(2)} s)`);
});
