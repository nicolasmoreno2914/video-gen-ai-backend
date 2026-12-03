import { Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import type { JsonCall, VisionCall } from '../../src/modules/ai/motion-director';
import { directStage3dScenes, Stage3dOutcome, Stage3dSceneInput } from '../../src/modules/stage3d/director';
import { fakeWordTimings } from '../../src/modules/stage3d/estimated-timings';
import { Stage3dPreview } from '../../src/modules/stage3d/preview';
import { buildStage3dTemplate, resolveImages } from '../../src/modules/stage3d/template';
import { buildTimeline } from '../../src/modules/stage3d/timing';

// Corre el director 3D sobre el set de prueba (tools/stage3d/golden.json) y escribe un informe.
//
//   Simulado ($0):  npx ts-node tools/stage3d/direct-golden.ts <salida>
//     La "IA" elige aula + pasos y escribe guiones vacíos: todo baja al 3D simple. Sirve para medir
//     el tiempo de revisión y probar el informe y la exportación.
//   Real (cuesta):  OPENAI_API_KEY=… npx ts-node tools/stage3d/direct-golden.ts <salida> --real
//                     [--writer=gpt-4.1-mini] [--budget=0.6] [--only=1,2,3] [--no-vision]
//     Se detiene si el gasto estimado pasa de --budget (US$). Requiere aprobación del usuario.
//
// Salida: informe.json (criterios F1, F2, F4, F5, F7 de docs/video3d/FASE3.md) y, por cada escena en
// 3D o 3D simple, <orden>.html + scenes.json para dibujarlas en Modal (backend/modal/stage3d_render.py).

interface GoldenScene extends Stage3dSceneInput { topic: string }

const BRAND = { primaryColor: '#1E3A8A', secondaryColor: '#0EA5E9', institutionName: 'Cursia' };
/** USD por 1M tokens: entrada, entrada en caché, salida. */
const PRICES: Record<string, [number, number, number]> = {
  'gpt-4.1': [2, 0.5, 8],
  'gpt-4.1-mini': [0.4, 0.1, 1.6],
};

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

interface Usage { calls: number; input: number; cached: number; output: number; cost: number }
const usage: Record<string, Usage> = {};

function track(op: string, model: string, u: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | undefined): number {
  const [pin, pcached, pout] = PRICES[model.replace(/-\d{4}-\d{2}-\d{2}$/, '')] ?? PRICES['gpt-4.1'];
  const input = u?.prompt_tokens ?? 0;
  const cached = u?.prompt_tokens_details?.cached_tokens ?? 0;
  const output = u?.completion_tokens ?? 0;
  const cost = ((input - cached) * pin + cached * pcached + output * pout) / 1e6;
  const k = `${op} · ${model}`;
  usage[k] ??= { calls: 0, input: 0, cached: 0, output: 0, cost: 0 };
  Object.assign(usage[k], { calls: usage[k].calls + 1, input: usage[k].input + input, cached: usage[k].cached + cached, output: usage[k].output + output, cost: usage[k].cost + cost });
  return cost;
}

async function main(): Promise<void> {
  const outDir = process.argv[2];
  if (!outDir || outDir.startsWith('--')) throw new Error('falta la carpeta de salida');
  fs.mkdirSync(outDir, { recursive: true });
  const only = arg('only')?.split(',').map(Number);
  const golden = (JSON.parse(fs.readFileSync(path.join(__dirname, 'golden.json'), 'utf8')) as GoldenScene[])
    .filter((g) => !only || only.includes(g.scene_order));
  const real = flag('real');
  const writer = arg('writer') ?? 'gpt-4.1-mini';
  const classifier = 'gpt-4.1-mini';
  const budget = Number(arg('budget') ?? '0.6');
  let spent = 0;

  let call: JsonCall;
  let vision: VisionCall | undefined;
  if (real) {
    if (!process.env.OPENAI_API_KEY) throw new Error('falta OPENAI_API_KEY');
    const { default: OpenAI } = await import('openai');
    const client = new OpenAI();
    const guard = () => { if (spent > budget) throw new Error(`presupuesto agotado: US$${spent.toFixed(3)} > US$${budget}`); };
    call = async (messages, op, model) => {
      guard();
      const m = model ?? writer;
      const r = await client.chat.completions.create({ model: m, messages, temperature: 0.3, max_tokens: 4000, response_format: { type: 'json_object' } });
      spent += track(op, m, r.usage as never);
      return JSON.parse(r.choices[0]?.message?.content ?? '{}') as Record<string, unknown>;
    };
    if (!flag('no-vision')) {
      vision = async (jpeg, prompt) => {
        guard();
        const r = await client.chat.completions.create({
          model: classifier, temperature: 0, max_tokens: 600, response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg}`, detail: 'high' } }] }],
        });
        spent += track('stage3d_vision', classifier, r.usage as never);
        return JSON.parse(r.choices[0]?.message?.content ?? '{}') as Record<string, unknown>;
      };
    }
  } else {
    call = async (_messages, op) => (op === 'stage3d_director'
      ? { scenes: golden.map((g) => ({ scene_order: g.scene_order, stage: 'classroom', pattern: 'steps', idea: '', scene_image: false })) }
      : {});
  }

  const checker = new Stage3dPreview(BRAND);
  const logger = new Logger('Golden');
  const t0 = Date.now();
  let outcomes: Stage3dOutcome[];
  try {
    outcomes = await directStage3dScenes(golden, { jobId: 'golden', call, classifierModel: classifier, writerModel: writer, vision, checker, logger, concurrency: 4 });
  } finally {
    await checker.close();
  }
  const wall = (Date.now() - t0) / 1000;

  // Exportar HTML para dibujar en Modal
  const index: Array<{ id: string; duration: number; file: string }> = [];
  for (const o of outcomes) {
    if (!o.spec) continue;
    const g = golden.find((x) => x.scene_order === o.scene_order)!;
    const { words, duration } = fakeWordTimings(g.narration);
    const html = buildStage3dTemplate(o.spec, buildTimeline(o.spec, words, duration), { brand: BRAND, images: resolveImages(o.spec, null) });
    const file = `${String(o.scene_order).padStart(2, '0')}-${o.mode}.html`;
    fs.writeFileSync(path.join(outDir, file), html);
    index.push({ id: file.replace('.html', ''), duration, file });
  }
  fs.writeFileSync(path.join(outDir, 'scenes.json'), JSON.stringify(index, null, 2));

  const n = outcomes.length;
  const count = (m: string) => outcomes.filter((o) => o.mode === m).length;
  const tried = outcomes.filter((o) => o.attempts > 0);
  const firstTry = tried.filter((o) => o.mode === '3d' && o.attempts === 1).length;
  const seq = outcomes.map((o) => `${o.stage}/${o.pattern}`);
  const triples = seq.filter((s, i) => i >= 2 && s === seq[i - 1] && s === seq[i - 2] && !s.startsWith('null')).length;
  // Proyección a un video de 9 min (~25 escenas): costo y tiempo por escena × 25
  const report = {
    mode: real ? 'real' : 'simulado', writer, scenes: n, wall_seconds: Math.round(wall),
    F1_full_3d_pct: Math.round((100 * count('3d')) / n),
    simple: count('simple'), classic: count('classic'),
    F2_first_attempt_valid_pct: tried.length ? Math.round((100 * firstTry) / tried.length) : null,
    F4_cost_usd: Number(spent.toFixed(4)), F4_projected_per_video_usd: Number(((spent / n) * 25).toFixed(3)),
    F5_projected_minutes_per_video: Number(((wall / n) * 25 / 60).toFixed(1)),
    F7_stages_used: [...new Set(outcomes.map((o) => o.stage).filter(Boolean))], F7_triples: triples,
    usage,
    per_scene: outcomes.map((o) => ({ ...o, spec: undefined, title: golden.find((g) => g.scene_order === o.scene_order)?.title })),
    specs: Object.fromEntries(outcomes.filter((o) => o.spec).map((o) => [o.scene_order, o.spec])),
  };
  fs.writeFileSync(path.join(outDir, 'informe.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, per_scene: undefined, specs: undefined }, null, 2));
  for (const o of report.per_scene) console.log(`${o.scene_order} ${o.mode.padEnd(7)} ${String(o.stage)}/${String(o.pattern)} intentos=${o.attempts} — ${o.title}${o.problems.length ? `\n    ${o.problems.join('\n    ')}` : ''}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
