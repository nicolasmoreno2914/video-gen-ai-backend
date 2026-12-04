import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Logger } from '@nestjs/common';
import { AnthropicLike, claudeCalls, claudeText, parseJsonText } from './claude';
import { priceAnthropic, repriceUsageLog } from '../costs/cost-config';
import { CLIP_TAIL_SECONDS, LayoutChecker, SavedStage3d, Stage3dService } from './stage3d.service';
import { Stage3dChecker } from './preview';
import { fakeWordTimings } from './estimated-timings';

// Flujo stage3d del procesador con Claude, la revisión y Modal simulados: costo $0.

Logger.overrideLogger(false);

const EXAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, 'examples', 'excel-suma.json'), 'utf8'));
const usage = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 };

/** Claude falso: elige hoja de cálculo + pasos y devuelve el guion del ejemplo. */
function fakeClaude(log: Array<Record<string, unknown>>, opts: { refuse?: boolean } = {}): AnthropicLike {
  return {
    messages: {
      async create(body) {
        log.push(body);
        if (opts.refuse) return { stop_reason: 'refusal', content: [], usage };
        const content = (body.messages as Array<{ content: unknown }>)[0].content;
        const text = Array.isArray(content)
          ? '{"ok": true, "problems": []}'
          : String(content).startsWith('ESCENA ')
            ? JSON.stringify({ scenes: [{ scene_order: 2, stage: 'spreadsheet', pattern: 'steps', idea: 'suma', scene_image: false }] })
            : JSON.stringify(EXAMPLE.spec);
        return { model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: `\`\`\`json\n${text}\n\`\`\`` }], usage };
      },
    },
  };
}

const okChecker = (): Stage3dChecker => ({
  async check() { return { issues: [], mosaic: 'AAAA', timeline: null as never }; },
  async close() {},
});

function fakeVideos(scenes: Array<Record<string, unknown>>) {
  const updates: Array<{ id: string; data: Record<string, unknown> }> = [];
  const logs: Array<Record<string, unknown>> = [];
  return {
    updates, logs,
    svc: {
      async getScenes() { return scenes.map((s) => ({ ...s })); },
      async updateScene(id: string, data: Record<string, unknown>) {
        updates.push({ id, data });
        Object.assign(scenes.find((s) => s.id === id)!, data);
      },
      async logApiUsage(l: Record<string, unknown>) { logs.push(l); },
    },
  };
}

const job = (over: Record<string, unknown> = {}) => ({
  id: 'job1', institution_id: null, video_format: 'stage3d', dry_run: false,
  brand_primary_color: '#003366', brand_secondary_color: '#00AEEF', brand_institution_name: 'X', ...over,
}) as never;

function scenesFixture() {
  const { words, duration } = fakeWordTimings(EXAMPLE.narration);
  return [
    { id: 's1', scene_order: 1, title: 'Portada', narration: 'Bienvenidos.', layout_type: 'cover', on_screen_text: [], requires_ai_image: true },
    { id: 's2', scene_order: 2, title: EXAMPLE.title, narration: EXAMPLE.narration, layout_type: 'process_steps', on_screen_text: ['Total'],
      requires_ai_image: false, image_prompt: null, word_timings: words, duration_seconds: duration, image_url: null },
  ];
}

function service(videos: ReturnType<typeof fakeVideos>, over: Partial<Stage3dService['deps']> = {}) {
  const s = new Stage3dService(videos.svc as never);
  s.deps = {
    ...s.deps,
    anthropic: () => fakeClaude([]),
    modalConfig: () => ({ submitUrl: 'x', resultUrl: 'y', key: 'k', secret: 's' }),
    checker: okChecker,
    layoutChecker: (): LayoutChecker => ({ async issues() { return []; }, async close() {} }),
    ...over,
  };
  return s;
}

test('parseJsonText tolera ```json y claudeText trata rechazo y corte como error', () => {
  assert.deepEqual(parseJsonText('```json\n{"a":1}\n```'), { a: 1 });
  assert.throws(() => parseJsonText('sin json'), SyntaxError);
  assert.throws(() => claudeText({ stop_reason: 'refusal', content: [] }), /refusal/);
  assert.throws(() => claudeText({ stop_reason: 'max_tokens', content: [] }), /max_tokens/);
});

test('claudeCalls: prompt fijo en caché, visión con imagen, costo con lectura de caché', async () => {
  const log: Array<Record<string, unknown>> = [];
  const recs: Array<{ operation: string; price: { cost: number } }> = [];
  const { call, vision } = claudeCalls(fakeClaude(log), 'claude-haiku-5-5', (r) => { recs.push(r); });
  await call([{ role: 'system', content: 'SIS' }, { role: 'user', content: 'U' }], 'stage3d_spec');
  assert.deepEqual(log[0].system, [{ type: 'text', text: 'SIS', cache_control: { type: 'ephemeral' } }]);
  await vision('JPEG', 'revisa');
  const content = (log[1].messages as Array<{ content: Array<{ type: string }> }>)[0].content;
  assert.equal(content[0].type, 'image');
  assert.deepEqual(recs.map((r) => r.operation), ['stage3d_spec', 'stage3d_vision']);
  // 1000 × 0,10 + 9000 × 0,01 + 500 × 0,50 por 1M
  assert.equal(recs[0].price.cost, 0.00044);
});

test('precio de Claude: modelo desconocido cae al más caro y el log se puede recalcular', () => {
  assert.equal(priceAnthropic('claude-haiku-5-5', { inputTokens: 1e6, outputTokens: 0 }).cost, 0.1);
  assert.equal(priceAnthropic('otro', { inputTokens: 1e6, outputTokens: 0 }).pricing.fallback, true);
  const r = repriceUsageLog({
    provider: 'anthropic', operation: 'stage3d_spec', model_name: 'claude-haiku-5-5', input_units: 10000, output_units: 500,
    metadata: { input_tokens: 1000, cache_read_tokens: 9000, cache_write_tokens: 0 },
  } as never);
  assert.equal(r?.cost, 0.00044);
});

test('direct: guarda el resultado por escena, deja la portada classic y registra el costo de Claude', async () => {
  const videos = fakeVideos(scenesFixture());
  await service(videos).direct(job());
  const s2 = videos.updates.find((u) => u.id === 's2')!.data.stage3d as SavedStage3d;
  assert.equal(s2.mode, '3d');
  assert.equal(s2.stage, 'spreadsheet');
  assert.ok(s2.spec);
  const s1 = videos.updates.find((u) => u.id === 's1')!.data.stage3d as SavedStage3d;
  assert.equal(s1.mode, 'classic');
  assert.ok(videos.logs.length >= 2);
  assert.ok(videos.logs.every((l) => l.provider === 'anthropic' && (l.estimatedCost as number) > 0));
});

test('direct: classic, dry_run, sin llave o sin Modal → no hace nada', async () => {
  for (const [j, over] of [
    [job({ video_format: 'classic' }), {}],
    [job({ dry_run: true }), {}],
    [job(), { anthropic: () => null }],
    [job(), { modalConfig: () => null }],
  ] as const) {
    const videos = fakeVideos(scenesFixture());
    await service(videos, over).direct(j);
    assert.equal(videos.updates.length, 0);
  }
});

test('direct: si Claude rechaza todo, la escena baja a 3D simple o classic y el video sigue', async () => {
  const videos = fakeVideos(scenesFixture());
  await service(videos, { anthropic: () => fakeClaude([], { refuse: true }) }).direct(job());
  const s2 = videos.updates.find((u) => u.id === 's2')!.data.stage3d as SavedStage3d;
  assert.ok(['simple', 'classic'].includes(s2.mode));
});

test('render: dibuja en Modal con los tiempos reales, guarda el clip y su costo; los fallos quedan classic', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3d-svc-'));
  process.env.STORAGE_BASE_PATH = dir;
  const videos = fakeVideos(scenesFixture());
  const reqs: Array<{ duration: number; html: string }> = [];
  const s = service(videos, {
    renderClip: async (_cfg, req, out) => {
      reqs.push(req);
      fs.writeFileSync(out, 'mp4');
      return { ok: true, file: out, metrics: null, cost: { cost: 0.01, pricing: {} as never }, billedSeconds: 60, wallSeconds: 40 };
    },
  });
  await s.direct(job());
  const scenes = await videos.svc.getScenes();
  await s.render(job(), scenes as never);
  const clip = videos.updates.find((u) => u.id === 's2' && u.data.stage3d_clip_url)?.data.stage3d_clip_url as string;
  assert.ok(clip && fs.existsSync(clip) && clip.startsWith(dir));
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].duration, (scenes[1].duration_seconds as number) + CLIP_TAIL_SECONDS);
  assert.ok(reqs[0].html.includes('S3D.boot('));
  assert.equal(videos.logs.filter((l) => l.provider === 'modal_gpu').length, 1);

  // Reanudación: el clip ya existe → no se vuelve a pagar Modal
  await s.render(job(), (await videos.svc.getScenes()) as never);
  assert.equal(reqs.length, 1);

  // Problema de distribución con los tiempos reales o Modal caído → sin clip, sin error
  for (const over of [
    { layoutChecker: (): LayoutChecker => ({ async issues() { return ['overlap en t=3 s']; }, async close() {} }) },
    { renderClip: async () => ({ ok: false as const, reason: 'caído', wallSeconds: 1 }) },
  ]) {
    const v2 = fakeVideos(scenesFixture());
    const s2 = service(v2, over);
    await s2.direct(job());
    await s2.render(job(), (await v2.svc.getScenes()) as never);
    assert.equal(v2.updates.filter((u) => u.data.stage3d_clip_url).length, 0);
  }
  delete process.env.STORAGE_BASE_PATH;
});

test('tarjeta sin texto cuya imagen no existe: se quita con sus acciones', async () => {
  const { dropBlankCards } = await import('./stage3d.service');
  const { resolveStage3dSpec } = await import('./spec');
  const spec = resolveStage3dSpec({
    stage: 'classroom', pattern: 'steps',
    pieces: [
      { id: 'foto', kind: 'card', spot: 'board', image: 'scene_image' },
      { id: 'uno', kind: 'card', spot: 'board_left', text: 'Casco' },
    ],
    beats: [
      { cue: 'Mira la imagen', actions: [{ do: 'show', target: 'foto' }, { do: 'highlight', target: 'foto' }] },
      { cue: 'usa siempre casco', actions: [{ do: 'show', target: 'uno' }] },
      { cue: 'protegerte de golpes', actions: [{ do: 'highlight', target: 'uno' }] },
    ],
  }, 'Mira la imagen del campo y usa siempre casco en la obra para protegerte de golpes.');
  const out = dropBlankCards(spec, {});
  assert.deepEqual(out.pieces.map((p) => p.id), ['uno']);
  assert.equal(out.beats[0].actions.length, 0);
  assert.equal(dropBlankCards(spec, { scene_image: 'data:x' }), spec);
});

test('guiones por sílaba en español para palabras largas', () => {
  global.window = { S3D: { math: {} } } as never;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const src = fs.readFileSync(path.join(__dirname, 'runtime', 'overlay.js'), 'utf8');
  new Function(src.split('S3D.hyphenate = hyphenate;')[0].replace(/^[\s\S]*?var PX/, 'var S3D = window.S3D; var PX') + 'S3D.hyphenate = hyphenate;')();
  const h = (w: string) => (global as any).window.S3D.hyphenate(w).replace(/­/g, '-');
  assert.equal(h('retroalimentación'), 're-tro-a-li-men-ta-ción');
  assert.equal(h('almacenamiento'), 'al-ma-ce-na-mien-to');
  assert.equal(h('extraordinario'), 'ex-tra-or-di-na-rio');
  assert.equal(h('Tecnología y casa'), 'Tec-no-lo-gía y casa');
  assert.equal(h('corto'), 'corto');
});

test('direct: varios videos a la vez preparan sus escenas 3D de uno en uno', async () => {
  const videos = fakeVideos(scenesFixture());
  let running = 0, max = 0, done = 0;
  const make = () => {
    const s = service(videos) as any;
    s.directNow = async () => { running++; max = Math.max(max, running); await new Promise((r) => setTimeout(r, 20)); running--; done++; };
    return s;
  };
  await Promise.all([make().direct(job()), make().direct(job()), make().direct(job())]);
  assert.equal(done, 3);
  assert.equal(max, 1);
});
