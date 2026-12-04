import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import type { JsonCall } from '../ai/motion-director';
import { directStage3dScenes, enforceVariety, Stage3dSceneInput } from './director';
import type { Stage3dChecker } from './preview';
import type { Stage3dSpec } from './spec';

// Director con IA simulada y revisión de distribución simulada: costo $0 y sin navegador.

const quiet = new Logger('test');
quiet.log = () => undefined;
quiet.warn = () => undefined;

const NARR = 'Primero moja tus manos con agua tibia. Luego aplica jabón y frota bien las palmas. Al final seca con una toalla limpia y seca.';
const SCENES: Stage3dSceneInput[] = [
  { scene_order: 1, title: 'Bienvenida', narration: 'Hola, bienvenido al curso de higiene en el trabajo.', layout_type: 'cover' },
  { scene_order: 2, title: 'Lavado de manos', narration: NARR, layout_type: 'process_steps', on_screen_text: ['Moja', 'Frota', 'Seca'] },
];
const GOOD = {
  stage: 'classroom', pattern: 'steps',
  pieces: [
    { id: 'a', kind: 'card', spot: 'board_left', text: 'Moja tus manos', image: 'droplet' },
    { id: 'b', kind: 'card', spot: 'board', text: 'Jabón y frota', image: 'soap bar' },
    { id: 'c', kind: 'card', spot: 'board_right', text: 'Seca bien' },
  ],
  beats: [
    { cue: 'moja tus manos', actions: [{ do: 'show', target: 'a' }] },
    { cue: 'aplica jabón', actions: [{ do: 'show', target: 'b' }] },
    { cue: 'seca con una toalla', actions: [{ do: 'show', target: 'c' }] },
  ],
};
const PICK = { scenes: [{ scene_order: 2, stage: 'classroom', pattern: 'steps', idea: 'tres pasos', scene_image: false }] };

/** IA simulada: responde según la operación con una lista de respuestas por llamada. */
function fakeCall(spec: Array<unknown | Error>, pick: unknown = PICK): { call: JsonCall; calls: Array<{ op: string; user: string }> } {
  const calls: Array<{ op: string; user: string }> = [];
  let i = 0;
  const call: JsonCall = async (messages, op) => {
    calls.push({ op, user: messages[1]?.content ?? '' });
    if (op === 'stage3d_director') { if (pick instanceof Error) throw pick; return pick as Record<string, unknown>; }
    const r = spec[Math.min(i++, spec.length - 1)];
    if (r instanceof Error) throw r;
    return r as Record<string, unknown>;
  };
  return { call, calls };
}

/** Revisión simulada: devuelve problemas para los guiones que cumplen `bad`. */
function fakeChecker(bad: (s: Stage3dSpec) => boolean = () => false, kind: 'overlap' | 'clipped' = 'overlap'): Stage3dChecker & { checked: Stage3dSpec[] } {
  const checked: Stage3dSpec[] = [];
  const detail = kind === 'overlap' ? 'la pieza "a" tapa a "b" (40 %)' : 'el texto "Seca bien" no cabe en su caja';
  return {
    checked,
    async check(spec) {
      checked.push(spec);
      return { issues: bad(spec) ? [{ t: 2, kind, detail }] : [], mosaic: 'JPEG', timeline: { duration: 10, actions: [], shots: [], speech: [] } };
    },
    async close() {},
  };
}

const run = (call: JsonCall, checker: Stage3dChecker, extra: Record<string, unknown> = {}) =>
  directStage3dScenes(SCENES, { jobId: 't', call, classifierModel: 'mini', checker, logger: quiet, ...extra });

test('guion bueno al primer intento: 3D; la portada queda classic; nombres de ilustración aproximados se corrigen', async () => {
  const { call, calls } = fakeCall([GOOD]);
  const out = await run(call, fakeChecker());
  assert.equal(out[0].mode, 'classic');
  assert.equal(out[0].attempts, 0);
  assert.equal(out[1].mode, '3d');
  assert.equal(out[1].attempts, 1);
  assert.equal(out[1].spec?.pieces.find((p) => p.id === 'b')?.image, 'soap');
  assert.deepEqual(calls.map((c) => c.op), ['stage3d_director', 'stage3d_spec']);
});

test('intento corregible: el segundo intento ve su guion anterior y el problema', async () => {
  const bad = { ...GOOD, beats: [{ cue: 'esta frase no existe', actions: [{ do: 'show', target: 'a' }] }, ...GOOD.beats.slice(1)] };
  const { call, calls } = fakeCall([bad, GOOD]);
  const out = await run(call, fakeChecker());
  assert.equal(out[1].mode, '3d');
  assert.equal(out[1].attempts, 2);
  assert.match(calls[2].user, /TU INTENTO ANTERIOR/);
  assert.match(calls[2].user, /no aparece en la narración/);
});

test('ilustración inexistente vuelve a la IA; una pieza encimada se acomoda sola (sin otro intento)', async () => {
  const noImg = { ...GOOD, pieces: GOOD.pieces.map((p) => (p.id === 'a' ? { ...p, image: 'unicornio volador azul' } : p)) };
  const { call, calls } = fakeCall([noImg, GOOD, GOOD]);
  const out = await run(call, fakeChecker((s) => s.pieces.find((p) => p.id === 'a')?.spot === 'board_left'));
  assert.equal(out[1].mode, '3d');
  assert.equal(out[1].attempts, 2);
  assert.match(calls[2].user, /no existe/);
  assert.notEqual(out[1].spec?.pieces.find((p) => p.id === 'a')?.spot, 'board_left');
});

test('un problema que no se puede acomodar (texto cortado) vuelve a la IA', async () => {
  const { call, calls } = fakeCall([GOOD, GOOD]);
  let n = 0;
  const out = await run(call, fakeChecker(() => n++ === 0, 'clipped'));
  assert.equal(out[1].attempts, 2);
  assert.match(calls[2].user, /clipped/);
});

test('cifra inventada vuelve a la IA', async () => {
  const withNum = { ...GOOD, pieces: GOOD.pieces.map((p) => (p.id === 'c' ? { ...p, text: 'Seca 30 segundos' } : p)) };
  const { call, calls } = fakeCall([withNum, GOOD]);
  const out = await run(call, fakeChecker());
  assert.equal(out[1].attempts, 2);
  assert.match(calls[2].user, /la cifra 30/);
});

test('respuestas basura en los 3 intentos: 3D simple (con los textos de pantalla)', async () => {
  const { call } = fakeCall([{ hola: 1 }, { stage: 'luna' }, []]);
  const out = await run(call, fakeChecker());
  assert.equal(out[1].mode, 'simple');
  assert.equal(out[1].attempts, 3);
  assert.equal(out[1].problems.length, 3);
  assert.ok(out[1].spec?.pieces.some((p) => p.text === 'Moja'));
});

test('error de la API: no reintenta y baja al 3D simple', async () => {
  const { call, calls } = fakeCall([new Error('429 rate limit')]);
  const out = await run(call, fakeChecker());
  assert.equal(out[1].mode, 'simple');
  assert.equal(out[1].attempts, 1);
  assert.equal(calls.filter((c) => c.op === 'stage3d_spec').length, 1);
});

test('si ni el 3D simple pasa la revisión: classic', async () => {
  const { call } = fakeCall([{ x: 1 }]);
  const out = await run(call, fakeChecker(() => true));
  assert.equal(out[1].mode, 'classic');
  assert.equal(out[1].spec, null);
  assert.match(out[1].problems.at(-1) ?? '', /3D simple/);
});

test('falla la elección: se intenta aula + pasos igual', async () => {
  const { call } = fakeCall([GOOD], new Error('timeout'));
  const out = await run(call, fakeChecker());
  assert.equal(out[1].mode, '3d');
  assert.equal(out[1].stage, 'classroom');
});

test('el director deja una escena en classic', async () => {
  const { call, calls } = fakeCall([GOOD], { scenes: [{ scene_order: 2, classic: true, reason: 'nada que mostrar' }] });
  const out = await run(call, fakeChecker());
  assert.equal(out[1].mode, 'classic');
  assert.equal(calls.length, 1);
});

test('revisión visual: un problema vuelve a la IA; si la API de visión falla se acepta', async () => {
  const { call, calls } = fakeCall([GOOD, GOOD]);
  let v = 0;
  const vision = async () => (v++ === 0 ? { ok: false, problems: ['el jabón parece un queso'] } : { ok: true, problems: [] });
  const out = await run(call, fakeChecker(), { vision });
  assert.equal(out[1].attempts, 2);
  assert.match(calls[2].user, /revisión visual: el jabón parece un queso/);

  const { call: call2 } = fakeCall([GOOD]);
  const out2 = await run(call2, fakeChecker(), { vision: async () => { throw new Error('500'); } });
  assert.equal(out2[1].mode, '3d');
  assert.equal(out2[1].attempts, 1);
});

test('scene_image sin imagen disponible vuelve a la IA', async () => {
  const withImg = { ...GOOD, pieces: GOOD.pieces.map((p) => (p.id === 'a' ? { ...p, image: 'scene_image' } : p)) };
  const { call, calls } = fakeCall([withImg, GOOD]);
  const out = await run(call, fakeChecker());
  assert.equal(out[1].attempts, 2);
  assert.match(calls[2].user, /no tiene imagen/);
  assert.equal(out[1].sceneImage, false);
});

test('variedad: el mismo escenario + patrón no va tres veces seguidas', () => {
  const v = enforceVariety([1, 2, 3, 4].map(() => ({ stage: 'classroom' as const, pattern: 'steps' as const })));
  assert.deepEqual(v.map((x) => x.pattern), ['steps', 'steps', 'parts', 'steps']);
});

test('variedad: tres escenas seguidas en el aula con objetos pasan por el estudio', () => {
  const v = enforceVariety([0, 1, 2].map((i) => ({ stage: 'classroom' as const, pattern: (['steps', 'parts', 'compare'] as const)[i], entities: [{ es: 'corazón', en: 'heart' }] })));
  assert.deepEqual(v.map((x) => x.stage), ['classroom', 'classroom', 'studio']);
});

test('objetos de biblioteca: llevan su nombre y el estudio siempre exhibe uno al centro', async () => {
  const { placeLibraryPieces } = await import('./director');
  const raw: any = { stage: 'studio', pieces: [
    { id: 'a', kind: 'card', spot: 'center', text: 'Hola' },
    { id: 'm', kind: 'prop', spot: 'left', prop: 'm:pulse_oximeter' },
  ] };
  placeLibraryPieces(raw, { pulse_oximeter: 'oxímetro de pulso' });
  assert.equal(raw.pieces[1].spot, 'center');
  assert.equal(raw.pieces[0].spot, 'left');
  assert.equal(raw.pieces[1].text, 'Oxímetro de pulso');
  const none: any = { stage: 'studio', pieces: [{ id: 'c', kind: 'card', spot: 'panel_left', text: 'X' }] };
  placeLibraryPieces(none, {});
  assert.equal(none.stage, 'classroom');
  assert.equal(none.pieces[0].spot, 'board_left');
});
