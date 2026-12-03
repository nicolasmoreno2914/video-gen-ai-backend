import { after, before, test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { Browser, Page } from 'puppeteer';
import { launchStage3dBrowser, openStage3dPage } from './browser';
import { resolveStage3dSpec } from './spec';
import { buildStage3dTemplate } from './template';
import { buildTimeline, Stage3dTimeline } from './timing';

const NARR = 'Miren aquí a la izquierda. Ahora caminemos al centro. ¡Lo logramos!';
const RAW = {
  stage: 'classroom', pattern: 'situation',
  pieces: [{ id: 'guia', kind: 'actor', spot: 'right' }, { id: 'a', kind: 'card', spot: 'board_left', text: 'A' }],
  beats: [
    { cue: 'miren aquí', actions: [{ do: 'show', target: 'a' }, { do: 'point', actor: 'guia', target: 'a' }] },
    { cue: 'caminemos al centro', actions: [{ do: 'walk', actor: 'guia', to: 'center' }] },
    { cue: 'lo logramos', actions: [{ do: 'gesture', actor: 'guia', anim: 'celebrate' }] },
  ],
};

let browser: Browser;
let page: Page;
let tl: Stage3dTimeline;

before(async () => {
  const spec = resolveStage3dSpec(RAW, NARR);
  tl = buildTimeline(spec, null, 10);
  const html = buildStage3dTemplate(spec, tl, { brand: { primaryColor: '#1E3A8A', secondaryColor: '#0EA5E9', institutionName: 'x' }, images: {} });
  browser = await launchStage3dBrowser();
  page = await openStage3dPage(browser, html);
});
after(async () => { await browser?.close(); });

/** Estado del actor en t: posición, giro de hombros (ángulo respecto de colgar hacia abajo) y alto del cuerpo. */
async function pose(t: number) {
  return page.evaluate((x) => {
    const an = (window as any).__anim;
    an.seek(x);
    const a = an.ctx.actorsById.guia;
    const THREE = (window as any).THREE;
    const raise = (j: any) => {
      // Ángulo entre el brazo (−y local del hombro) y la vertical hacia abajo del torso
      const v = new THREE.Vector3(0, -1, 0).applyQuaternion(j.sh.quaternion);
      return Math.acos(Math.max(-1, Math.min(1, -v.y)));
    };
    const c = an.ctx.stage.spots.center.pos;
    return { x: a.root.position.x, z: a.root.position.z, R: raise(a.joints.R), L: raise(a.joints.L), y: a.joints.body.position.y, cx: c[0], cz: c[2] };
  }, t);
}

const at = (kind: string) => tl.actions.find((a) => a.action.do === kind)!;

test('señala: el brazo se levanta hacia la tarjeta', async () => {
  const p = at('point');
  const s = await pose(p.start + 1.2);
  assert.ok(Math.max(s.R, s.L) > 1.0, `brazo levantado (${s.R.toFixed(2)}, ${s.L.toFixed(2)})`);
});

test('camina hasta el lugar y no sigue señalando mientras camina', async () => {
  const w = at('walk');
  const mid = await pose((w.start + w.end) / 2);
  assert.ok(Math.max(mid.R, mid.L) < 0.8, `brazos abajo al caminar (${mid.R.toFixed(2)}, ${mid.L.toFixed(2)})`);
  const end = await pose(w.end + 0.5);
  assert.ok(Math.abs(end.x - end.cx) < 1e-6 && Math.abs(end.z - end.cz) < 1e-6, `llega a center (${end.x}, ${end.z})`);
});

test('celebra con los dos brazos arriba y salta', async () => {
  const g = at('gesture');
  const s = await pose(g.start + (g.end - g.start) * 0.45);
  assert.ok(s.R > 2.2 && s.L > 2.2, `ambos brazos arriba (${s.R.toFixed(2)}, ${s.L.toFixed(2)})`);
  assert.ok(s.y > 0.05, `salto (${s.y.toFixed(3)})`);
});
