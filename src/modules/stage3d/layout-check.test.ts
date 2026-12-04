import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { Browser } from 'puppeteer';
import { launchStage3dBrowser, openStage3dPage } from './browser';
import { checkStage3dLayout, checkTimes, Stage3dIssue } from './layout-check';
import { resolveStage3dSpec } from './spec';
import { buildStage3dTemplate } from './template';
import { buildTimeline } from './timing';
import { OFFICE_END, OFFICE_END_SPEC } from './test-fixtures';

const BRAND = { primaryColor: '#1E3A8A', secondaryColor: '#0EA5E9', institutionName: 'x' };
let browser: Browser;
before(async () => { browser = await launchStage3dBrowser(); });
after(async () => { await browser?.close(); });

async function check(raw: unknown, narration: string, duration = 14): Promise<Stage3dIssue[]> {
  const spec = resolveStage3dSpec(raw, narration);
  const tl = buildTimeline(spec, null, duration);
  const page = await openStage3dPage(browser, buildStage3dTemplate(spec, tl, { brand: BRAND, images: {} }));
  try {
    return await checkStage3dLayout(page, tl);
  } finally {
    await page.close();
  }
}
const kinds = (xs: Stage3dIssue[]) => xs.map((x) => `${x.kind}: ${x.detail}`).join('\n');

test('instantes de revisión: uno por beat, tomas asentadas y el final', () => {
  const ts = checkTimes({ duration: 20, speech: [], shots: [{ start: 0, name: 'wide' }, { start: 8, name: 'focus' }],
    actions: [
      { beat: 0, start: 1, end: 1.5, action: { do: 'show', target: 'a' } },
      { beat: 1, start: 8, end: 9.8, action: { do: 'shot', name: 'focus' } },
    ] });
  assert.deepEqual(ts, [1.8, 1.9, 9.9, 10.1, 19.4]);
});

test('escena bien hecha: sin problemas', async () => {
  const issues = await check({
    stage: 'classroom', pattern: 'steps',
    pieces: [
      { id: 'guia', kind: 'actor', spot: 'right' },
      { id: 'a', kind: 'card', spot: 'board_left', text: 'Moja tus manos' },
      { id: 'b', kind: 'card', spot: 'board', text: 'Jabón y frota' },
      { id: 'c', kind: 'card', spot: 'board_right', text: 'Seca bien' },
    ],
    beats: [
      { cue: 'uno', actions: [{ do: 'show', target: 'a' }] },
      { cue: 'dos', actions: [{ do: 'show', target: 'b' }] },
      { cue: 'tres', actions: [{ do: 'show', target: 'c' }] },
    ],
  }, 'uno dos tres');
  assert.equal(issues.length, 0, kinds(issues));
});

test('dos etiquetas flotantes en lugares vecinos se tapan → overlap', async () => {
  const issues = await check({
    stage: 'office', pattern: 'steps',
    pieces: [
      { id: 'turno', kind: 'label', spot: 'chair', text: 'Atiende en orden' },
      { id: 'total', kind: 'number', spot: 'desk', value: 0, text: 'clientes' },
    ],
    beats: [
      { cue: 'uno', actions: [{ do: 'show', target: 'turno' }] },
      { cue: 'dos', actions: [{ do: 'show', target: 'total' }] },
      { cue: 'tres', actions: [{ do: 'count', target: 'total', to: 12 }] },
    ],
  }, 'uno dos tres');
  assert.ok(issues.some((i) => i.kind === 'overlap' && /"turno"|"total"/.test(i.detail)), kinds(issues));
});

test('nombre largo en una celda → clipped', async () => {
  const issues = await check({
    stage: 'spreadsheet', pattern: 'steps', pieces: [],
    beats: [
      { cue: 'uno', actions: [{ do: 'stage', name: 'fill', args: { rows: [['Mantenimiento anual', 1000]] } }] },
      { cue: 'dos', actions: [{ do: 'stage', name: 'select_cell', args: { cell: 'B3' } }] },
      { cue: 'tres', actions: [{ do: 'stage', name: 'result', args: { cell: 'B3', value: 1000 } }] },
    ],
  }, 'uno dos tres');
  assert.ok(issues.some((i) => i.kind === 'clipped' && /Mantenimiento anual/.test(i.detail)), kinds(issues));
});

test('número largo alineado a la derecha (se desborda hacia la izquierda) → clipped', async () => {
  const issues = await check({
    stage: 'spreadsheet', pattern: 'steps', pieces: [],
    beats: [
      { cue: 'uno', actions: [{ do: 'stage', name: 'fill', args: { rows: [['Deuda', 98765432101]] } }] },
      { cue: 'dos', actions: [{ do: 'stage', name: 'select_cell', args: { cell: 'B3' } }] },
      { cue: 'tres', actions: [{ do: 'stage', name: 'select_cell', args: { cell: 'B4' } }] },
    ],
  }, 'uno dos tres');
  assert.ok(issues.some((i) => i.kind === 'clipped' && /98\.765/.test(i.detail)), kinds(issues));
});

test('toma muy abierta sobre la hoja → too_small', async () => {
  const issues = await check({
    stage: 'spreadsheet', pattern: 'steps', pieces: [],
    beats: [
      { cue: 'uno', actions: [{ do: 'stage', name: 'fill', args: { rows: [['Arriendo', 800000]] } }] },
      { cue: 'dos', actions: [{ do: 'shot', name: 'two_shot' }] },
      { cue: 'tres', actions: [{ do: 'stage', name: 'chart_bars', args: {} }] },
    ],
  }, 'uno dos tres', 16);
  assert.ok(issues.some((i) => i.kind === 'too_small' && /Arriendo/.test(i.detail)), kinds(issues));
});

test('dato de la hoja debajo de la franja de subtítulos → offscreen', async () => {
  const issues = await check({
    stage: 'spreadsheet', pattern: 'steps', pieces: [],
    beats: [
      { cue: 'uno', actions: [{ do: 'stage', name: 'fill', args: { rows: [['a', 1], ['b', 2], ['c', 3], ['d', 4], ['e', 5], ['f', 6]] } }] },
      { cue: 'dos', actions: [{ do: 'shot', name: 'focus' }, { do: 'stage', name: 'select_cell', args: { cell: 'B8' } }] },
      { cue: 'tres', actions: [{ do: 'stage', name: 'result', args: { cell: 'B8', value: 21 } }] },
    ],
  }, 'uno dos tres', 16);
  assert.ok(issues.some((i) => i.kind === 'offscreen' && /debajo de los subtítulos/.test(i.detail)), kinds(issues));
});

test('sin dibujar WebGL la revisión da exactamente lo mismo (5 escenas de referencia + una con problemas)', async () => {
  const fs = await import('fs');
  const path = await import('path');
  const { fakeWordTimings } = await import('./estimated-timings');
  const dir = path.join(__dirname, 'examples');
  const scenes: Array<{ spec: unknown; narration: string }> = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.endsWith('.classic.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
  // Una escena con problemas a propósito: etiqueta flotante encima del escritorio y texto largo
  scenes.push({ narration: 'Mira el escritorio y la silla de la oficina con cuidado.', spec: {
    stage: 'office', pattern: 'steps',
    pieces: [
      { id: 'a', kind: 'label', spot: 'desk', text: 'Escritorio de trabajo' },
      { id: 'b', kind: 'label', spot: 'chair', text: 'Silla ergonómica nueva' },
      { id: 'c', kind: 'card', spot: 'screen', text: 'Una tarjeta con un texto bastante largo para ver si cabe bien en la pantalla' },
    ],
    beats: [
      { cue: 'Mira el escritorio', actions: [{ do: 'show', target: 'a' }, { do: 'show', target: 'c' }] },
      { cue: 'la silla', actions: [{ do: 'show', target: 'b' }, { do: 'shot', name: 'focus' }] },
      { cue: 'con cuidado', actions: [{ do: 'highlight', target: 'b' }] },
    ],
  } });
  let withIssues = 0;
  for (const s of scenes) {
    const spec = resolveStage3dSpec(s.spec, s.narration);
    const { words, duration } = fakeWordTimings(s.narration);
    const tl = buildTimeline(spec, words, duration);
    const page = await openStage3dPage(browser, buildStage3dTemplate(spec, tl, { brand: BRAND, images: {} }));
    try {
      const drawn = await checkStage3dLayout(page, tl, { draw: true });
      const fast = await checkStage3dLayout(page, tl, { draw: false });
      assert.deepEqual(fast, drawn, s.narration.slice(0, 40));
      if (drawn.length) withIssues++;
    } finally {
      await page.close();
    }
  }
  assert.ok(withIssues >= 1, 'la escena con problemas debe tener problemas (si no, la prueba no compara nada)');
});

// Casos reales del primer video stage3d (pozo petrolero, 2026-12-04)

test('acercamiento que no muestra ninguna pieza (pantalla vacía de la oficina) → offscreen con su beat', async () => {
  const issues = await check(OFFICE_END_SPEC, OFFICE_END, 17);
  assert.match(kinds(issues), /la toma "close" \(beat 4\) no muestra ninguna pieza/);
});

test('letrero pegado a la hoja que el acercamiento corta por arriba → offscreen', async () => {
  const issues = await check({
    stage: 'spreadsheet', pattern: 'steps',
    pieces: [{ id: 'titulo', kind: 'label', spot: 'sheet', text: 'Campo maduro' }],
    beats: [
      { cue: 'Un balancín típico', actions: [{ do: 'show', target: 'titulo' }] },
      { cue: 'doce golpes por minuto', actions: [{ do: 'stage', name: 'fill', args: { rows: [['Mín. golpes', 6], ['Máx. golpes', 12], ['Barriles/día', 100], ['Litros/barril', 159]] } }, { do: 'shot', name: 'focus' }] },
      { cue: 'Un barril equivale a', actions: [{ do: 'stage', name: 'select_cell', args: { cell: 'B5' } }] },
    ],
  }, 'Un balancín típico da entre seis y doce golpes por minuto, unos cien barriles por día. Un barril equivale a ciento cincuenta y nueve litros.', 16);
  assert.match(kinds(issues), /"titulo" queda cortada por el borde del cuadro/);
});
