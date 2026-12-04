import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { resolveStage3dSpec, Stage3dSpecError } from './spec';

const NARRATION =
  'Lavarse las manos bien toma veinte segundos. Primero, moja tus manos con agua limpia. ' +
  'Luego aplica jabón y frota las palmas. Después limpia entre los dedos y las uñas. ' +
  'Al final enjuaga y seca con una toalla limpia. ¡Así de fácil!';

/** Guion válido de referencia: aula, pasos en orden, presentador y tarjetas. */
function valid(): any {
  return {
    stage: 'classroom',
    pattern: 'steps',
    pieces: [
      { id: 'guia', kind: 'actor', spot: 'right' },
      { id: 'agua', kind: 'card', spot: 'board_left', text: 'Moja tus manos', image: 'droplet' },
      { id: 'jabon', kind: 'card', spot: 'board', text: 'Jabón y frota', image: 'soap' },
      { id: 'secar', kind: 'card', spot: 'board_right', text: 'Enjuaga y seca', image: 'raising-hands' },
      { id: 'libro', kind: 'prop', spot: 'desk', prop: 'book' },
    ],
    beats: [
      { cue: 'moja tus manos', actions: [{ do: 'show', target: 'agua' }, { do: 'point', actor: 'guia', target: 'agua' }] },
      { cue: 'aplica jabón', actions: [{ do: 'show', target: 'jabon' }, { do: 'shot', name: 'focus' }] },
      { cue: 'entre los dedos', actions: [{ do: 'stage', name: 'write', args: { text: 'Entre dedos y uñas' } }] },
      { cue: 'enjuaga y seca', actions: [{ do: 'show', target: 'secar' }, { do: 'stamp', text: '¡LISTO!', tone: 'correct' }] },
    ],
  };
}

function rejects(mutate: (s: any) => void, ...mentions: RegExp[]): void {
  const s = valid();
  mutate(s);
  assert.throws(() => resolveStage3dSpec(s, NARRATION), (e: unknown) => {
    assert.ok(e instanceof Stage3dSpecError, `se esperaba Stage3dSpecError, llegó ${String(e)}`);
    for (const m of mentions) assert.match((e as Error).message, m);
    return true;
  });
}

test('guion válido se normaliza', () => {
  const spec = resolveStage3dSpec(valid(), NARRATION);
  assert.equal(spec.stage, 'classroom');
  assert.equal(spec.pattern, 'steps');
  assert.equal(spec.pieces.length, 5);
  assert.equal(spec.beats.length, 4);
  const actor = spec.pieces.find((p) => p.id === 'guia')!;
  assert.equal(actor.visible, true, 'actores y objetos empiezan visibles');
  assert.equal(spec.pieces.find((p) => p.id === 'agua')!.visible, false, 'tarjetas empiezan ocultas');
  assert.equal(spec.pieces.find((p) => p.id === 'agua')!.tone, 'neutral');
  assert.ok(spec.seed.length > 0 && spec.seed.length <= 40);
});

test('la semilla es estable y se puede dar', () => {
  assert.equal(resolveStage3dSpec(valid(), NARRATION).seed, resolveStage3dSpec(valid(), NARRATION).seed);
  const s = valid();
  s.seed = 'otra';
  assert.equal(resolveStage3dSpec(s, NARRATION).seed, 'otra');
});

test('escenario y patrón deben existir', () => {
  rejects((s) => { s.stage = 'hospital'; }, /escenario/, /classroom, studio, office, spreadsheet/);
  rejects((s) => { s.pattern = 'quiz'; }, /patrón/, /steps/);
});

test('lugar, objeto y acción propia deben existir en el escenario', () => {
  rejects((s) => { s.pieces[1].spot = 'screen'; }, /"agua"/, /lugar/, /board_left/);
  rejects((s) => { s.pieces[4].prop = 'printer'; }, /"libro"/, /objeto/, /globe/);
  // Review Focus 5: acción de otro escenario
  rejects((s) => { s.beats[2].actions = [{ do: 'stage', name: 'type_formula', args: { text: '=SUMA(B2:B5)' } }]; },
    /type_formula/, /write, erase/);
  rejects((s) => { s.beats[2].actions = [{ do: 'stage', name: 'write', args: {} }]; }, /write/, /text/);
});

test('ids únicos, lugares sin repetir y referencias válidas', () => {
  rejects((s) => { s.pieces[2].id = 'agua'; }, /repetido/, /agua/);
  rejects((s) => { s.pieces[2].spot = 'board_left'; }, /board_left/, /ocupado/);
  rejects((s) => { s.beats[0].actions[0].target = 'toalla'; }, /toalla/, /agua, jabon/);
  rejects((s) => { s.beats[0].actions[1].actor = 'agua'; }, /"agua"/, /actor/);
  rejects((s) => { s.beats[0].actions = [{ do: 'walk', actor: 'guia', to: 'pasillo' }]; }, /pasillo/, /lugar/);
  rejects((s) => { s.beats[1].actions[1].name = 'drone'; }, /toma/, /wide, focus, over_shoulder, left, right, two_shot, close/);
});

test('requisitos del patrón', () => {
  // board_left cuenta como izquierda; sin nada a la derecha (el actor no cuenta) → queda como pasos
  const oneSided = valid();
  oneSided.pattern = 'compare'; oneSided.pieces[3].spot = 'center'; oneSided.beats[1].actions.pop();
  assert.equal(resolveStage3dSpec(oneSided, NARRATION).pattern, 'steps');
  rejects((s) => {
    s.pattern = 'situation';
    s.pieces = s.pieces.filter((p: any) => p.kind !== 'actor');
    s.beats[0].actions = [{ do: 'show', target: 'agua' }];
  }, /actor/);
});

test('cantidad de beats y de acciones', () => {
  rejects((s) => { s.beats = s.beats.slice(0, 2); }, /entre 3 y 7/);
  rejects((s) => {
    s.beats[0].actions = [
      { do: 'show', target: 'agua' }, { do: 'highlight', target: 'agua' }, { do: 'gesture', actor: 'guia', anim: 'talk' },
      { do: 'point', actor: 'guia', target: 'agua' }, { do: 'stamp', text: 'UNO', tone: 'neutral' },
    ];
  }, /máximo 4 acciones/);
  rejects((s) => {
    s.beats[1].actions = [
      { do: 'shot', name: 'focus' }, { do: 'walk', actor: 'guia', to: 'center' },
      { do: 'stage', name: 'write', args: { text: 'Jabón' } }, { do: 'show', target: 'jabon' },
    ];
  }, /grandes/);
});

test('textos: largo máximo y palabras muy largas (Review Focus 2)', () => {
  rejects((s) => { s.beats[3].actions[1].text = 'MUY BIEN HECHO AHORA'; }, /sello/, /14/);
  rejects((s) => { s.pieces[1].text = 'x'.repeat(91); }, /"agua"/, /90/);
  rejects((s) => { s.pieces.push({ id: 'eeg', kind: 'label', spot: 'left', text: 'electroencefalografíamente' }); }, /"eeg"/, /palabra/);
  rejects((s) => { s.pieces[1].text = '   '; s.pieces[1].image = null; }, /"agua"/, /texto o imagen/);
});

test('las frases (cue) deben estar en la narración y en orden', () => {
  rejects((s) => { s.beats[1].cue = 'usa alcohol en gel'; }, /no aparece en la narración/, /usa alcohol en gel/);
  rejects((s) => { [s.beats[0], s.beats[1]] = [s.beats[1], s.beats[0]]; }, /orden/);
  // Mayúsculas, tildes y puntuación no importan
  const s = valid();
  s.beats[1].cue = 'APLICA JABON,';
  assert.doesNotThrow(() => resolveStage3dSpec(s, NARRATION));
});

test('visibilidad coherente', () => {
  rejects((s) => { s.beats[0].actions.unshift({ do: 'hide', target: 'jabon' }); }, /"jabon"/, /oculta/);
  rejects((s) => { s.beats[1].actions[0].target = 'agua'; }, /"agua"/, /ya está visible/);
  rejects((s) => { s.beats[0].actions[1] = { do: 'point', actor: 'guia', target: 'jabon' }; }, /"jabon"/, /oculta/);
});

test('acciones de hoja de cálculo validan sus argumentos', () => {
  const sheetNarr = 'Escribe los gastos. Selecciona la celda B6. Escribe igual SUMA. Presiona Enter y listo.';
  const sheet = {
    stage: 'spreadsheet', pattern: 'steps',
    pieces: [{ id: 'total', kind: 'number', spot: 'right', value: 0, text: 'Total' }],
    beats: [
      { cue: 'escribe los gastos', actions: [{ do: 'stage', name: 'fill', args: { rows: [['Arriendo', 800000], ['Mercado', 450000]] } }] },
      { cue: 'selecciona la celda', actions: [{ do: 'stage', name: 'select_cell', args: { cell: 'B6' } }] },
      { cue: 'escribe igual suma', actions: [{ do: 'stage', name: 'type_formula', args: { text: '=SUMA(B2:B5)' } }] },
      { cue: 'presiona enter', actions: [{ do: 'stage', name: 'result', args: { cell: 'B6', value: 1250000 } }, { do: 'show', target: 'total' }, { do: 'count', target: 'total', to: 1250000 }] },
    ],
  };
  const ok = resolveStage3dSpec(structuredClone(sheet), sheetNarr);
  const fill = ok.beats[0].actions[0];
  assert.ok(fill.do === 'stage' && Array.isArray(fill.args.rows));

  const bad = (mut: (s: any) => void, re: RegExp) => {
    const s: any = structuredClone(sheet);
    mut(s);
    assert.throws(() => resolveStage3dSpec(s, sheetNarr), re);
  };
  bad((s) => { s.beats[1].actions[0].args.cell = 'Z99'; }, /celda/);
  bad((s) => { s.beats[0].actions[0].args.rows = []; }, /filas/);
  bad((s) => { s.beats[0].actions[0].args.rows = [['A', 'mucho']]; }, /número/);
  bad((s) => { s.beats[3].actions[2].target = 'nadie'; }, /nadie/);
  bad((s) => { s.beats[3].actions = [{ do: 'count', target: 'total', to: 5 }]; }, /oculta/);
});

test('entrada que no es un objeto', () => {
  assert.throws(() => resolveStage3dSpec(null, NARRATION), Stage3dSpecError);
  assert.throws(() => resolveStage3dSpec({ stage: 'classroom', pattern: 'steps', pieces: 'x', beats: [] }, NARRATION), /pieces/);
});

test('ponerse un objeto (wear): solo equipo, visible y una vez', () => {
  const narr = 'Llega Ana. Se pone el casco. Luego el chaleco. Listo para trabajar.';
  const base = () => ({
    stage: 'office', pattern: 'situation',
    pieces: [
      { id: 'ana', kind: 'actor', spot: 'door' },
      { id: 'casco', kind: 'prop', spot: 'cabinet', prop: 'helmet' },
      { id: 'cafe', kind: 'prop', spot: 'desk', prop: 'coffee' },
    ],
    beats: [
      { cue: 'llega ana', actions: [{ do: 'walk', actor: 'ana', to: 'center' }] },
      { cue: 'se pone el casco', actions: [{ do: 'wear', actor: 'ana', target: 'casco' }] },
      { cue: 'listo para trabajar', actions: [{ do: 'gesture', actor: 'ana', anim: 'celebrate' }] },
    ],
  });
  assert.doesNotThrow(() => resolveStage3dSpec(base(), narr));
  const bad = (mut: (s: any) => void, re: RegExp) => { const s: any = base(); mut(s); assert.throws(() => resolveStage3dSpec(s, narr), re); };
  bad((s) => { s.beats[1].actions[0].target = 'cafe'; }, /no se puede poner/);
  bad((s) => { s.beats[2].actions = [{ do: 'wear', actor: 'ana', target: 'casco' }]; }, /oculta|ya lleva/);
  bad((s) => { s.beats[2].actions = [{ do: 'highlight', target: 'casco' }]; }, /oculta/);
  bad((s) => { s.beats[1].actions[0].actor = 'casco'; }, /no es un actor/);
});

test('acciones de biblioteca: dentro de "stage" se aceptan; sin partes o sin modelo se vuelven highlight', () => {
  const narr = 'Este es el tensiómetro digital. Se coloca en el brazo y se presiona el botón para medir la presión arterial.';
  const raw = (actions: unknown[]) => ({
    stage: 'classroom', pattern: 'parts',
    pieces: [
      { id: 'tens', kind: 'prop', spot: 'center', prop: 'm:bp' },
      { id: 'n1', kind: 'card', spot: 'board_left', text: 'En el brazo' },
      { id: 'n2', kind: 'card', spot: 'board_right', text: 'Presiona el botón' },
    ],
    beats: [
      { cue: 'Este es el tensiómetro', actions },
      { cue: 'Se coloca en el brazo', actions: [{ do: 'show', target: 'n1' }] },
      { cue: 'se presiona el botón', actions: [{ do: 'show', target: 'n2' }] },
    ],
  });
  const withParts = resolveStage3dSpec(raw([{ do: 'stage', name: 'focus_part', args: { target: 'tens', part: 'cuff', text: 'Brazalete' } }]), narr, { models: new Set(['bp']), modelParts: { bp: ['cuff', 'screen'] } });
  assert.equal(withParts.beats[0].actions[0].do, 'focus_part');
  const noParts = resolveStage3dSpec(raw([{ do: 'focus_part', target: 'tens', part: 'cuff', text: 'Brazalete' }, { do: 'explode', target: 'tens' }]), narr, { models: new Set(['bp']), modelParts: { bp: [] } });
  assert.deepEqual(noParts.beats[0].actions.map((a) => a.do), ['highlight', 'highlight']);
  assert.throws(() => resolveStage3dSpec(raw([{ do: 'focus_part', target: 'tens', part: 'pump', text: 'Bomba' }]), narr, { models: new Set(['bp']), modelParts: { bp: ['cuff'] } }), /no existe/);
});

test('acción del escenario escrita directo en "do" se acepta como stage', () => {
  const s = valid();
  s.beats[2].actions = [{ do: 'write', text: 'Entre dedos y uñas' }];
  const out = resolveStage3dSpec(s, NARRATION);
  assert.deepEqual(out.beats[2].actions[0], { do: 'stage', name: 'write', args: { text: 'Entre dedos y uñas' } });
});

test('estudio: exige un objeto de biblioteca en center', () => {
  const narr = 'Este es el corazón humano. Tiene cuatro cavidades y válvulas que dejan pasar la sangre en una sola dirección.';
  const raw = (prop: string) => ({
    stage: 'studio', pattern: 'parts',
    pieces: [
      { id: 'cor', kind: 'prop', spot: 'center', prop },
      { id: 'n1', kind: 'card', spot: 'panel_left', text: 'Cuatro cavidades' },
      { id: 'n2', kind: 'card', spot: 'panel_right', text: 'Válvulas' },
    ],
    beats: [
      { cue: 'Este es el corazón', actions: [{ do: 'highlight', target: 'cor' }] },
      { cue: 'cuatro cavidades', actions: [{ do: 'show', target: 'n1' }] },
      { cue: 'válvulas que dejan', actions: [{ do: 'show', target: 'n2' }] },
    ],
  });
  assert.equal(resolveStage3dSpec(raw('m:heart'), narr, { models: new Set(['heart']) }).stage, 'studio');
  assert.throws(() => resolveStage3dSpec(raw('book'), narr), Stage3dSpecError);
});
