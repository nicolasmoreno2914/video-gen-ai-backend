import * as path from 'path';
import { launchStage3dBrowser } from '../../src/modules/stage3d/browser';
import { resolveStage3dSpec } from '../../src/modules/stage3d/spec';
import { buildStage3dTemplate, resolveImages } from '../../src/modules/stage3d/template';
import { buildTimeline } from '../../src/modules/stage3d/timing';
import { renderToMp4 } from './render';

// Prueba visual del presentador: todas sus animaciones en una escena de 16 s.
// Uso: npx ts-node tools/stage3d/actor-demo.ts <carpeta de salida>

const NARR = 'Hola, hoy vamos a aprender algo nuevo. Miren aquí a la izquierda. Ahora caminemos al centro. ' +
  'Esto es muy importante, presten atención. Esto no se hace así. Pero esto sí está bien. ¿Qué opinan? ¡Lo logramos!';

const RAW = {
  stage: 'classroom', pattern: 'situation',
  pieces: [
    { id: 'guia', kind: 'actor', spot: 'right' },
    { id: 'a', kind: 'card', spot: 'board_left', text: 'Izquierda', image: 'light-bulb' },
    { id: 'b', kind: 'card', spot: 'board_right', text: 'Derecha', image: 'star' },
  ],
  beats: [
    { cue: 'hoy vamos a aprender', actions: [{ do: 'gesture', actor: 'guia', anim: 'talk' }] },
    { cue: 'miren aquí', actions: [{ do: 'show', target: 'a' }, { do: 'point', actor: 'guia', target: 'a' }] },
    { cue: 'caminemos al centro', actions: [{ do: 'walk', actor: 'guia', to: 'center' }] },
    { cue: 'esto es muy importante', actions: [{ do: 'gesture', actor: 'guia', anim: 'nod' }, { do: 'show', target: 'b' }] },
    { cue: 'no se hace así', actions: [{ do: 'gesture', actor: 'guia', anim: 'shake' }] },
    { cue: 'qué opinan', actions: [{ do: 'gesture', actor: 'guia', anim: 'think' }, { do: 'point', actor: 'guia', target: 'b' }] },
    { cue: 'lo logramos', actions: [{ do: 'gesture', actor: 'guia', anim: 'celebrate' }] },
  ],
};

(async () => {
  const out = process.argv[2] ?? '.';
  const spec = resolveStage3dSpec(RAW, NARR);
  const duration = 16;
  const timeline = buildTimeline(spec, null, duration);
  const html = buildStage3dTemplate(spec, timeline, {
    brand: { primaryColor: '#1E3A8A', secondaryColor: '#0EA5E9', institutionName: 'Cursia' },
    images: resolveImages(spec, null),
  });
  const browser = await launchStage3dBrowser();
  try {
    const r = await renderToMp4(browser, html, duration, path.join(out, 'actor-demo.mp4'));
    console.log(JSON.stringify({ ...r, timeline: timeline.actions.map((a) => [a.action.do, a.start.toFixed(2), a.end.toFixed(2)]) }));
  } finally {
    await browser.close();
  }
  process.exit(0);
})();
