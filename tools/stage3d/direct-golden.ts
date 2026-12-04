import { Logger } from '@nestjs/common';
import { AssetLibrary, ConceptRow, puppeteerShot } from '../../src/modules/stage3d/asset-library';
import { assetClientConfigFromEnv, modalAssetSearch } from '../../src/modules/stage3d/asset-client';
import { launchStage3dBrowser } from '../../src/modules/stage3d/browser';
import * as fs from 'fs';
import * as path from 'path';
import type { JsonCall, VisionCall } from '../../src/modules/ai/motion-director';
import { directStage3dScenes, Stage3dOutcome, Stage3dSceneInput } from '../../src/modules/stage3d/director';
import { fakeWordTimings } from '../../src/modules/stage3d/estimated-timings';
import { Stage3dPreview } from '../../src/modules/stage3d/preview';
import { buildStage3dTemplate, resolveImages, runtimeSource, threeSource } from '../../src/modules/stage3d/template';
import { buildTimeline } from '../../src/modules/stage3d/timing';

// Corre el director 3D sobre el set de prueba (tools/stage3d/golden.json) y escribe un informe.
//
//   Simulado ($0):  npx ts-node tools/stage3d/direct-golden.ts <salida>
//     La "IA" elige aula + pasos y escribe guiones vacíos: todo baja al 3D simple. Sirve para medir
//     el tiempo de revisión y probar el informe y la exportación.
//   Real (cuesta):  OPENAI_API_KEY=… npx ts-node tools/stage3d/direct-golden.ts <salida> --real
//                     [--writer=gpt-4.1-mini] [--budget=0.6] [--only=1,2,3] [--no-vision]
//   Real con Claude: ANTHROPIC_API_KEY=… … --real --provider=anthropic [--writer=claude-haiku-5-5]
//                     [--effort=low|medium|high]   (el mismo modelo elige, escribe y revisa; prompt fijo en caché)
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
/** Claude (USD por 1M tokens): entrada, lectura de caché, escritura de caché, salida. */
const CLAUDE_PRICES: Record<string, [number, number, number, number]> = {
  'claude-haiku-5-5': [0.1, 0.01, 0.125, 0.5],
  'claude-sonnet-5-5': [2, 0.1, 2.5, 10],
  'claude-opus-5-5': [4, 0.2, 5, 20],
};

interface ClaudeUsage { input_tokens: number; output_tokens: number; cache_read_input_tokens: number | null; cache_creation_input_tokens: number | null }

function trackClaude(op: string, model: string, u: ClaudeUsage): number {
  const [pin, pread, pwrite, pout] = CLAUDE_PRICES[model] ?? CLAUDE_PRICES['claude-opus-5-5'];
  const read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  const cost = (u.input_tokens * pin + read * pread + write * pwrite + u.output_tokens * pout) / 1e6;
  const k = `${op} · ${model}`;
  usage[k] ??= { calls: 0, input: 0, cached: 0, output: 0, cost: 0 };
  Object.assign(usage[k], {
    calls: usage[k].calls + 1, input: usage[k].input + u.input_tokens + read + write,
    cached: usage[k].cached + read, output: usage[k].output + u.output_tokens, cost: usage[k].cost + cost,
  });
  return cost;
}

/** Objeto JSON dentro de una respuesta de texto (tolera ```json); SyntaxError si no hay (la IA reintenta). */
export function parseJsonText(text: string): Record<string, unknown> {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a < 0 || b <= a) throw new SyntaxError('la respuesta no trae un objeto JSON');
  return JSON.parse(text.slice(a, b + 1)) as Record<string, unknown>;
}

/** Texto de una respuesta de Claude; un rechazo o una respuesta cortada se tratan como fallo de la API. */
function claudeText(r: { stop_reason: string | null; content: Array<{ type: string; text?: string }> }): string {
  if (r.stop_reason === 'refusal') throw new Error('Claude rechazó la solicitud (refusal)');
  if (r.stop_reason === 'max_tokens') throw new Error('respuesta cortada (max_tokens)');
  return r.content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
}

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
  const golden = (JSON.parse(fs.readFileSync(arg('golden') ?? path.join(__dirname, 'golden.json'), 'utf8')) as GoldenScene[])
    .filter((g) => !only || only.includes(g.scene_order));
  const real = flag('real');
  const provider = arg('provider') ?? 'openai';
  if (provider !== 'openai' && provider !== 'anthropic') throw new Error(`proveedor desconocido: ${provider}`);
  const writer = arg('writer') ?? (provider === 'anthropic' ? 'claude-haiku-5-5' : 'gpt-4.1-mini');
  const classifier = provider === 'anthropic' ? writer : 'gpt-4.1-mini';
  const effortArg = arg('effort');
  const effort = effortArg === 'low' || effortArg === 'medium' || effortArg === 'high' ? effortArg : undefined;
  const budget = Number(arg('budget') ?? '0.6');
  let spent = 0;
  const guard = () => { if (spent > budget) throw new Error(`presupuesto agotado: US$${spent.toFixed(3)} > US$${budget}`); };

  let call: JsonCall;
  let vision: VisionCall | undefined;
  if (real && provider === 'anthropic') {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error('falta ANTHROPIC_API_KEY');
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const client = new Anthropic();
    const extra: { output_config?: { effort: 'low' | 'medium' | 'high' } } = effort ? { output_config: { effort } } : {};
    call = async (messages, op, model) => {
      guard();
      const m = model ?? writer;
      const system = messages.filter((x) => x.role === 'system').map((x) => x.content).join('\n\n');
      const user = messages.filter((x) => x.role === 'user').map((x) => x.content).join('\n\n');
      // El prompt fijo (catálogo + ilustraciones) va en caché: las llamadas siguientes lo leen con descuento
      const r = await client.messages.create({
        model: m, max_tokens: 16000,
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: user }],
        ...extra,
      });
      spent += trackClaude(op, m, r.usage);
      return parseJsonText(claudeText(r));
    };
    if (!flag('no-vision')) {
      vision = async (jpeg, prompt) => {
        guard();
        const r = await client.messages.create({
          model: classifier, max_tokens: 4000,
          messages: [{ role: 'user', content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg } },
            { type: 'text', text: prompt },
          ] }],
          ...extra,
        });
        spent += trackClaude('stage3d_vision', classifier, r.usage);
        return parseJsonText(claudeText(r));
      };
    }
  } else if (real) {
    if (!process.env.OPENAI_API_KEY) throw new Error('falta OPENAI_API_KEY');
    const { default: OpenAI } = await import('openai');
    const client = new OpenAI();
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
  // --library=<carpeta>: biblioteca de conceptos real (Modal + revisión visual), con almacén en archivos
  const libDir = arg('library');
  const libRows: Record<string, ConceptRow> = libDir && fs.existsSync(path.join(libDir, 'concepts.json')) ? JSON.parse(fs.readFileSync(path.join(libDir, 'concepts.json'), 'utf8')) : {};
  const libBrowserRef: { b: Awaited<ReturnType<typeof launchStage3dBrowser>> | null } = { b: null };
  const assetCfg = assetClientConfigFromEnv();
  const library = libDir && vision ? new AssetLibrary({
    store: { get: async (k) => libRows[k] ?? null, save: async (r) => { libRows[r.key] = { ...r, updated_at: new Date() }; fs.writeFileSync(path.join(libDir, 'concepts.json'), JSON.stringify(libRows, null, 1)); } },
    search: assetCfg ? modalAssetSearch(assetCfg) : null, vision,
    shot: async (html, size) => puppeteerShot(libBrowserRef.b ??= await launchStage3dBrowser(), html, size),
    dir: path.join(libDir, 'meshes'), threeJs: threeSource(), modelsJs: runtimeSource('models.js'), logger, jobId: 'golden',
  }) : undefined;
  const t0 = Date.now();
  let outcomes: Stage3dOutcome[];
  try {
    outcomes = await directStage3dScenes(golden, { jobId: 'golden', call, classifierModel: classifier, writerModel: writer, vision, checker, logger, concurrency: 4, library });
  } finally {
    await checker.close();
    await libBrowserRef.b?.close();
  }
  const wall = (Date.now() - t0) / 1000;

  // --motion: como en producción, lo que el 3D no alcanzó (simple o classic) se ofrece a la animación 2D (OpenAI)
  const motionScenes = new Set<number>();
  if (flag('motion') && real) {
    const { default: OpenAI } = await import('openai');
    const { directMotionScenes } = await import('../../src/modules/ai/motion-director');
    const oa = new OpenAI();
    const spec = process.env.OPENAI_MODEL || 'gpt-4.1';
    const fallback = outcomes.filter((o) => o.mode !== '3d').map((o) => {
      const g = golden.find((x) => x.scene_order === o.scene_order)!;
      return { scene_order: g.scene_order, title: g.title, narration: g.narration, layout_type: 'icon_cards', estimated_duration_seconds: 30, image_prompt: null, requires_ai_image: false };
    });
    if (fallback.length) {
      await directMotionScenes({ scenes: fallback } as never, {
        jobId: 'golden', maxScenes: Number(arg('motion-max') ?? '4'), classifierModel: 'gpt-4.1-mini', logger,
        call: async (messages, op, model) => {
          const m = model ?? spec;
          const r = await oa.chat.completions.create({ model: m, messages, temperature: 0.3, max_tokens: 4000, response_format: { type: 'json_object' } });
          spent += track(op, m, r.usage as never);
          return JSON.parse(r.choices[0]?.message?.content ?? '{}') as Record<string, unknown>;
        },
        vision: async (jpeg, prompt) => {
          const r = await oa.chat.completions.create({
            model: 'gpt-4.1-mini', temperature: 0, max_tokens: 600, response_format: { type: 'json_object' },
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg}`, detail: 'high' } }] }],
          });
          spent += track('motion_vision', 'gpt-4.1-mini', r.usage as never);
          return JSON.parse(r.choices[0]?.message?.content ?? '{}') as Record<string, unknown>;
        },
      });
      for (const f of fallback) if (f.layout_type === 'motion_scene') motionScenes.add(f.scene_order);
    }
  }

  // Exportar HTML para dibujar en Modal
  const index: Array<{ id: string; duration: number; file: string }> = [];
  for (const o of outcomes) {
    if (!o.spec) continue;
    const g = golden.find((x) => x.scene_order === o.scene_order)!;
    const { words, duration } = fakeWordTimings(g.narration);
    const models: Record<string, unknown> = {};
    for (const p of o.spec.pieces) {
      const key = p.prop?.startsWith('m:') ? p.prop.slice(2) : null;
      const row = key ? libRows[key] : null;
      if (key && row?.mesh_path && fs.existsSync(row.mesh_path)) models[key] = JSON.parse(fs.readFileSync(row.mesh_path, 'utf8'));
    }
    const html = buildStage3dTemplate(o.spec, buildTimeline(o.spec, words, duration), { brand: BRAND, images: resolveImages(o.spec, null), models });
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
    mode: real ? 'real' : 'simulado', provider, writer, effort: effort ?? null, scenes: n, wall_seconds: Math.round(wall),
    F1_full_3d_pct: Math.round((100 * count('3d')) / n),
    simple: count('simple'), classic: count('classic'),
    F2_first_attempt_valid_pct: tried.length ? Math.round((100 * firstTry) / tried.length) : null,
    F4_cost_usd: Number(spent.toFixed(4)), F4_projected_per_video_usd: Number(((spent / n) * 25).toFixed(3)),
    F5_projected_minutes_per_video: Number(((wall / n) * 25 / 60).toFixed(1)),
    F7_stages_used: [...new Set(outcomes.map((o) => o.stage).filter(Boolean))], F7_triples: triples,
    usage,
    per_scene: outcomes.map((o) => ({ ...o, spec: undefined, motion: motionScenes.has(o.scene_order), title: golden.find((g) => g.scene_order === o.scene_order)?.title })),
    specs: Object.fromEntries(outcomes.filter((o) => o.spec).map((o) => [o.scene_order, o.spec])),
  };
  fs.writeFileSync(path.join(outDir, 'informe.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, per_scene: undefined, specs: undefined }, null, 2));
  for (const o of report.per_scene) console.log(`${o.scene_order} ${o.mode.padEnd(7)} ${String(o.stage)}/${String(o.pattern)} intentos=${o.attempts} — ${o.title}${o.problems.length ? `\n    ${o.problems.join('\n    ')}` : ''}`);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
