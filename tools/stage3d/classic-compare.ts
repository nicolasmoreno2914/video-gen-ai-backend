import * as fs from 'fs';
import * as path from 'path';
import { computeRevealTimes } from '../../src/modules/slides/reveal-timing';
import { prepareMotionSpec } from '../../src/modules/slides/motion/auto-layout';
import { buildMotionTemplate } from '../../src/modules/slides/motion/motion.template';
import { launchStage3dBrowser } from '../../src/modules/stage3d/browser';
import { buildSubtitleCues } from '../../src/modules/renderer/subtitles';
import { fakeWordTimings } from '../../src/modules/stage3d/estimated-timings';
import { renderToMp4 } from './render';

// La misma escena hecha con el motor de hoy (motion_scene), para comparar lado a lado con la 3D.
// Mismos tiempos simulados, mismos subtítulos, misma marca. Costo $0.
// Uso: npx ts-node tools/stage3d/classic-compare.ts <carpeta de salida> <id>   (lee src/modules/stage3d/examples/<id>.classic.json)

const BRAND = { primaryColor: '#1E3A8A', secondaryColor: '#0EA5E9', institutionName: 'Cursia', logoBase64: null };

(async () => {
  const [outDir, id] = process.argv.slice(2);
  const scene = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'modules', 'stage3d', 'examples', `${id}.json`), 'utf8'));
  const classic = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'modules', 'stage3d', 'examples', `${id}.classic.json`), 'utf8'));
  const { spec } = prepareMotionSpec(classic);
  const { words, duration } = fakeWordTimings(scene.narration);
  const cues = spec.beats.map((b) => b.cue);
  const revealTimes = computeRevealTimes(cues, cues, words, duration);
  const data = {
    scene: { title: scene.title, scene_type: 'explanation', duration_seconds: duration },
    brand: BRAND, imageBase64: null, requiresAiImage: false, timeline: { revealTimes },
  } as any;
  const html = buildMotionTemplate(data, spec, duration);
  const browser = await launchStage3dBrowser();
  try {
    const r = await renderToMp4(browser, html, duration, path.join(outDir, `${id}.classic.mp4`), { subtitles: { cues: buildSubtitleCues(scene.narration, words), color: BRAND.primaryColor } });
    console.log(`${id}.classic.mp4`, r.secondsPerFrame.toFixed(3), 's/fotograma');
  } finally {
    await browser.close();
  }
  process.exit(0);
})();
