import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AssetConcept } from '../database/entities/asset-concept.entity';
import type { VisionCall } from '../ai/motion-director';
import { AssetLibrary, ConceptRow, ConceptStore, puppeteerShot, ResolvedConcept } from './asset-library';
import { assetClientConfigFromEnv, modalAssetSearch } from './asset-client';
import * as fs from 'fs';
import * as path from 'path';
import pLimit from 'p-limit';

/** Videos que preparan escenas 3D a la vez en este proceso (ver direct). */
const DIRECT_LIMIT = pLimit(Math.max(1, Number(process.env.STAGE3D_DIRECT_JOBS) || 1));
import { VideosService } from '../videos/videos.service';
import { VideoJob } from '../database/entities/video-job.entity';
import { VideoScene } from '../database/entities/video-scene.entity';
import { STAGE3D_RENDER_RESOURCES } from '../costs/cost-config';
import { AnthropicLike, claudeCalls, DEFAULT_STAGE3D_MODEL } from './claude';
import { directStage3dScenes, Stage3dOutcome } from './director';
import { Stage3dChecker, Stage3dPreview } from './preview';
import { isModelProp, MODEL_PREFIX, Stage3dSpec } from './spec';
import { buildTimeline, Stage3dTimeline } from './timing';
import { buildStage3dTemplate, resolveImages, runtimeSource, Stage3dBrand, threeSource } from './template';
import { launchStage3dBrowser, openStage3dPage } from './browser';
import { checkStage3dLayout } from './layout-check';
import { dropEmptyShot } from './layout-fix';
import { renderStage3dScene, Stage3dModalConfig, stage3dModalConfigFromEnv, Stage3dRenderOutcome, Stage3dRenderRequest } from './modal-client';

// Videos stage3d (fase 4, docs/video3d/FASE4.md):
//  - direct(): en el paso generating_scenes, el director 3D (Claude) decide y escribe cada escena;
//    el resultado queda en video_scenes.stage3d.
//  - render(): en el paso generating_slides, después de los slides classic (respaldo), cada escena
//    3D se revisa con los tiempos reales de la voz y se dibuja en Modal; el clip queda en
//    video_scenes.stage3d_clip_url. Cualquier fallo deja la escena con su slide: nunca hace fallar
//    el video.

/** Quita las tarjetas sin texto cuya imagen no está disponible, con las acciones que las nombran. */
export function dropBlankCards(spec: Stage3dSpec, images: Record<string, string>): Stage3dSpec {
  const blank = new Set(spec.pieces.filter((p) => p.kind === 'card' && !p.text?.trim() && p.image && !images[p.image]).map((p) => p.id));
  if (!blank.size) return spec;
  const names = (a: Record<string, unknown>) => ['target', 'to', 'from'].some((k) => typeof a[k] === 'string' && blank.has(a[k] as string));
  return {
    ...spec,
    pieces: spec.pieces.filter((p) => !blank.has(p.id)),
    beats: spec.beats.map((b) => ({ ...b, actions: b.actions.filter((a) => !names(a as unknown as Record<string, unknown>)) })),
  };
}

/** Quita los objetos de biblioteca cuya malla no está, con las acciones que los nombran. */
export function dropMissingModels(spec: Stage3dSpec, models: ReadonlyMap<string, unknown>): Stage3dSpec {
  const gone = new Set(spec.pieces.filter((p) => isModelProp(p.prop) && !models.has(p.prop!.slice(MODEL_PREFIX.length))).map((p) => p.id));
  if (!gone.size) return spec;
  const names = (a: Record<string, unknown>) => ['target', 'to', 'from'].some((k) => typeof a[k] === 'string' && gone.has(a[k] as string));
  return {
    ...spec,
    pieces: spec.pieces.filter((p) => !gone.has(p.id)),
    beats: spec.beats.map((b) => ({ ...b, actions: b.actions.filter((a) => !names(a as unknown as Record<string, unknown>)) })),
  };
}

/** Lo que se guarda en video_scenes.stage3d. */
export type SavedStage3d = Omit<Stage3dOutcome, 'scene_order'>;

/** Silencio máximo entre escenas que agrega el render (PAUSE_END/PAUSE_NEW_BLOCK): el clip lo cubre. */
export const CLIP_TAIL_SECONDS = 2;
const DIRECT_CONCURRENCY = 6;
const RENDER_CONCURRENCY = 8;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Partes que se pueden reemplazar en las pruebas. */
export interface Stage3dDeps {
  anthropic: () => AnthropicLike | null;
  modalConfig: () => Stage3dModalConfig | null;
  checker: (brand: Stage3dBrand) => Stage3dChecker;
  renderClip: (cfg: Stage3dModalConfig | null, req: Stage3dRenderRequest, outFile: string) => Promise<Stage3dRenderOutcome>;
  /** Revisión de distribución con los tiempos reales (un navegador por video). */
  layoutChecker: () => LayoutChecker;
  /** Biblioteca de conceptos 3D para un video (null = sin biblioteca). */
  library: (jobId: string, vision: VisionCall) => (AssetLibrary & { close(): Promise<void> }) | null;
  /** Conceptos ya aprobados (para dibujar y para los créditos). */
  concepts: () => ConceptStore | null;
}

export interface LayoutChecker {
  issues(html: string, timeline: Stage3dTimeline): Promise<string[]>;
  close(): Promise<void>;
}

/** Revisión sin dibujar en un navegador compartido por las escenas del video (cada una en su pestaña). */
function browserLayoutChecker(): LayoutChecker {
  let browser: ReturnType<typeof launchStage3dBrowser> | null = null;
  return {
    async issues(html, timeline) {
      browser ??= launchStage3dBrowser();
      const page = await openStage3dPage(await browser, html);
      try {
        const found = await checkStage3dLayout(page, timeline, { draw: false });
        return found.map((i) => `${i.kind} en t=${i.t.toFixed(1)} s: ${i.detail}`);
      } finally {
        await page.close().catch(() => undefined);
      }
    },
    async close() {
      if (browser) await (await browser).close().catch(() => undefined);
      browser = null;
    },
  };
}

function defaultAnthropic(): AnthropicLike | null {
  if (!process.env.ANTHROPIC_API_KEY?.trim()) return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { default: Anthropic } = require('@anthropic-ai/sdk') as { default: new () => AnthropicLike };
  return new Anthropic();
}

@Injectable()
export class Stage3dService {
  private readonly logger = new Logger(Stage3dService.name);
  private readonly basePath = process.env.STORAGE_BASE_PATH ?? '/tmp/video-engine';
  private readonly model = process.env.STAGE3D_WRITER_MODEL?.trim() || DEFAULT_STAGE3D_MODEL;
  deps: Stage3dDeps = {
    anthropic: defaultAnthropic,
    modalConfig: () => stage3dModalConfigFromEnv(),
    checker: (brand) => new Stage3dPreview(brand),
    renderClip: renderStage3dScene,
    layoutChecker: browserLayoutChecker,
    library: (jobId, vision) => this.makeLibrary(jobId, vision),
    concepts: () => this.store(),
  };

  constructor(
    private readonly videosService: VideosService,
    @Optional() @InjectRepository(AssetConcept) private readonly conceptRepo?: Repository<AssetConcept>,
    @Optional() @InjectRepository(VideoJob) private readonly jobRepo?: Repository<VideoJob>,
  ) {}

  private store(): ConceptStore | null {
    const repo = this.conceptRepo;
    if (!repo) return null;
    return {
      get: async (key) => (await repo.findOne({ where: { key } })) as ConceptRow | null,
      save: async (row) => { await repo.save(repo.create(row)); },
    };
  }

  /** Biblioteca con búsqueda en Objaverse (si está configurada) y miniaturas en un navegador propio. */
  private makeLibrary(jobId: string, vision: VisionCall): (AssetLibrary & { close(): Promise<void> }) | null {
    const store = this.store();
    if (!store) return null;
    const cfg = assetClientConfigFromEnv();
    let browser: ReturnType<typeof launchStage3dBrowser> | null = null;
    const lib = new AssetLibrary({
      store,
      search: cfg ? modalAssetSearch(cfg) : null,
      vision,
      shot: async (html, size) => {
        browser ??= launchStage3dBrowser();
        return puppeteerShot(await browser, html, size);
      },
      dir: path.join(this.basePath, 'assets3d'),
      threeJs: threeSource(),
      modelsJs: runtimeSource('models.js'),
      logger: this.logger,
      jobId,
    });
    return Object.assign(lib, {
      close: async () => {
        if (browser) await (await browser).close().catch(() => undefined);
        browser = null;
      },
    });
  }

  /** ¿Este video lleva escenas 3D? (dry_run no: no hay voz). */
  wants(job: VideoJob): boolean {
    return job.video_format === 'stage3d' && !job.dry_run;
  }

  private brand(job: VideoJob): Stage3dBrand {
    return {
      primaryColor: job.brand_primary_color || '#003366',
      secondaryColor: job.brand_secondary_color || '#00AEEF',
      institutionName: job.brand_institution_name ?? '',
    };
  }

  /** Paso generating_scenes: dirige las escenas y guarda el resultado de cada una. */
  /**
   * Paso generating_scenes. La preparación 3D abre varios navegadores por video (revisión de distribución y
   * miniaturas): con varios videos a la vez el servidor se satura y las escenas caen a "simple" por lentitud. Por
   * eso va de a STAGE3D_DIRECT_JOBS videos (1 por defecto); los demás esperan aquí con el latido activo.
   */
  async direct(job: VideoJob): Promise<void> {
    if (!this.wants(job)) return;
    const waiting = DIRECT_LIMIT.activeCount + DIRECT_LIMIT.pendingCount;
    if (waiting > 0) this.logger.log(`[Stage3d] [${job.id}] Esperando turno para preparar las escenas 3D (${waiting} antes)`);
    await DIRECT_LIMIT(() => this.directNow(job));
  }

  private async directNow(job: VideoJob): Promise<void> {
    const client = this.deps.anthropic();
    if (!client || !this.deps.modalConfig()) {
      this.logger.warn(`[Stage3d] [${job.id}] Video stage3d sin ${client ? 'Modal configurado' : 'ANTHROPIC_API_KEY'}: sale classic`);
      return;
    }
    const scenes = await this.videosService.getScenes(job.id);
    const { call, vision } = claudeCalls(client, this.model, (rec) =>
      this.videosService.logApiUsage({
        videoJobId: job.id,
        institutionId: job.institution_id ?? null,
        provider: 'anthropic',
        operation: rec.operation,
        inputUnits: rec.usage.inputTokens + (rec.usage.cacheReadTokens ?? 0) + (rec.usage.cacheWriteTokens ?? 0),
        outputUnits: rec.usage.outputTokens,
        estimatedCost: rec.price.cost,
        modelName: rec.model,
        unitType: 'tokens',
        metadata: {
          input_tokens: rec.usage.inputTokens,
          cache_read_tokens: rec.usage.cacheReadTokens ?? 0,
          cache_write_tokens: rec.usage.cacheWriteTokens ?? 0,
          output_tokens: rec.usage.outputTokens,
          pricing: rec.price.pricing,
        },
      }).catch((e: unknown) => this.logger.warn(`[Stage3d] [${job.id}] Costo no registrado: ${msg(e)}`)),
    );
    const checker = this.deps.checker(this.brand(job));
    const library = this.deps.library(job.id, vision);
    const t0 = Date.now();
    let outcomes: Stage3dOutcome[];
    try {
      outcomes = await directStage3dScenes(
        scenes.map((s) => ({
          scene_order: s.scene_order,
          title: s.title ?? '',
          narration: s.narration ?? '',
          layout_type: s.layout_type ?? undefined,
          on_screen_text: s.on_screen_text ?? null,
        })),
        {
          jobId: job.id, call, vision, checker, logger: this.logger,
          classifierModel: this.model, writerModel: this.model, concurrency: DIRECT_CONCURRENCY,
          library: library ?? undefined,
        },
      );
    } finally {
      await checker.close();
      await library?.close();
    }
    const byOrder = new Map(outcomes.map((o) => [o.scene_order, o]));
    for (const scene of scenes) {
      const o = byOrder.get(scene.scene_order);
      if (!o) continue;
      const { scene_order: _order, ...saved } = o;
      const update: Partial<VideoScene> = { stage3d: saved, stage3d_clip_url: null };
      // El guion 3D muestra la imagen de la escena: se genera aunque el guion normal no la pidiera
      if (o.mode !== 'classic' && o.sceneImage && scene.requires_ai_image === false && scene.image_prompt) {
        update.requires_ai_image = true;
      }
      await this.videosService.updateScene(scene.id, update);
    }
    const count = (m: string) => outcomes.filter((o) => o.mode === m).length;
    this.logger.log(
      `[Stage3d] [${job.id}] Director: ${count('3d')} en 3D, ${count('simple')} 3D simple, ${count('classic')} classic ` +
      `(${Math.round((Date.now() - t0) / 1000)} s)`,
    );
  }

  /** Paso generating_slides (después de los slides classic): dibuja en Modal cada escena 3D. */
  async render(job: VideoJob, scenes: VideoScene[]): Promise<void> {
    if (!this.wants(job)) return;
    const todo = scenes.filter((s) => {
      const st = s.stage3d as SavedStage3d | null;
      return st && st.mode !== 'classic' && st.spec;
    });
    if (!todo.length) return;
    const cfg = this.deps.modalConfig();
    const dir = path.join(this.basePath, 'jobs', job.id, 'stage3d');
    fs.mkdirSync(dir, { recursive: true });
    const limit = pLimit(RENDER_CONCURRENCY);
    const t0 = Date.now();
    const checker = this.deps.layoutChecker();
    const credits = new Map<string, NonNullable<ResolvedConcept['credit']>>();
    let results: boolean[];
    try {
      results = await Promise.all(todo.map((scene) => limit(() => this.renderOne(job, scene, cfg, dir, checker, credits).catch((e: unknown) => {
        this.logger.warn(`[Stage3d] [${job.id}] Escena ${scene.scene_order}: ${msg(e)} → classic`);
        return false;
      }))));
    } finally {
      await checker.close();
    }
    // Créditos de los modelos con licencia CC-BY que quedaron en el video (descripción y cierre)
    if (this.jobRepo) {
      await this.jobRepo.update(job.id, { stage3d_credits: credits.size ? [...credits.values()] : null })
        .catch((e: unknown) => this.logger.warn(`[Stage3d] [${job.id}] Créditos no guardados: ${msg(e)}`));
    }
    this.logger.log(
      `[Stage3d] [${job.id}] ${results.filter(Boolean).length}/${todo.length} escenas 3D dibujadas en Modal ` +
      `(${Math.round((Date.now() - t0) / 1000)} s)`,
    );
  }

  private async renderOne(
    job: VideoJob, scene: VideoScene, cfg: Stage3dModalConfig | null, dir: string, checker: LayoutChecker,
    credits: Map<string, NonNullable<ResolvedConcept['credit']>>,
  ): Promise<boolean> {
    const outFile = path.join(dir, `scene_${scene.scene_order}.mp4`);
    // Reanudación: el clip ya dibujado se reutiliza
    if (scene.stage3d_clip_url === outFile && fs.existsSync(outFile)) return true;
    const saved = scene.stage3d as SavedStage3d;
    const speech = scene.duration_seconds ?? 0;
    if (!(speech > 0)) throw new Error('la escena no tiene duración de voz');
    const images = resolveImages(saved.spec as Stage3dSpec, this.sceneImage(scene.image_url));
    // Una tarjeta que solo mostraba una imagen que no existe (p. ej. la imagen de la escena no se
    // generó) se quita: si no, queda una tarjeta en blanco
    let spec = dropBlankCards(saved.spec as Stage3dSpec, images);
    // Objetos de la biblioteca: sus mallas (si una ya no está, se quita la pieza)
    const models = await this.loadModels(spec);
    spec = dropMissingModels(spec, models);
    // Tiempos reales de la voz: los beats caen cuando se dicen sus frases. Si una toma no muestra
    // ninguna pieza con esos tiempos, se quita y se revisa de nuevo
    let timeline = buildTimeline(spec, scene.word_timings ?? null, speech);
    let html = buildStage3dTemplate(spec, timeline, { brand: this.brand(job), images, models: Object.fromEntries([...models].map(([k, v]) => [k, v.mesh])) });
    let issues = await checker.issues(html, timeline);
    for (let n = 0; n < 3 && issues.length; n++) {
      const fix = issues.map((i) => dropEmptyShot(spec, { t: 0, kind: 'offscreen', detail: i })).find((x) => x);
      if (!fix) break;
      spec = fix.raw;
      timeline = buildTimeline(spec, scene.word_timings ?? null, speech);
      html = buildStage3dTemplate(spec, timeline, { brand: this.brand(job), images, models: Object.fromEntries([...models].map(([k, v]) => [k, v.mesh])) });
      issues = await checker.issues(html, timeline);
    }
    if (issues.length) throw new Error(`con los tiempos reales de la voz: ${issues.slice(0, 2).join('; ')}`);

    const r = await this.deps.renderClip(cfg, { html, duration: speech + CLIP_TAIL_SECONDS }, outFile);
    if (!r.ok) throw new Error(`Modal: ${r.reason}`);
    await this.videosService.updateScene(scene.id, { stage3d_clip_url: outFile });
    for (const c of models.values()) if (c.credit) credits.set(c.key, c.credit);
    await this.videosService.logApiUsage({
      videoJobId: job.id,
      institutionId: job.institution_id ?? null,
      provider: 'modal_gpu',
      operation: 'stage3d_render',
      // La columna es entera: segundos facturados redondeados (el costo usa los exactos)
      inputUnits: Math.round(r.billedSeconds),
      estimatedCost: r.cost.cost,
      unitType: 'seconds',
      metadata: {
        scene_order: scene.scene_order,
        mode: saved.mode,
        stage: saved.stage,
        cpu_cores: STAGE3D_RENDER_RESOURCES.cpuCores,
        memory_gib: STAGE3D_RENDER_RESOURCES.memoryGib,
        billed_seconds: r.billedSeconds,
        wall_seconds: r.wallSeconds,
        frames: r.metrics?.frames ?? null,
        pricing: r.cost.pricing,
      },
    }).catch((e: unknown) => this.logger.warn(`[Stage3d] [${job.id}] Costo no registrado: ${msg(e)}`));
    return true;
  }

  /** Mallas de los objetos de biblioteca del guion (prop "m:<clave>") ya aprobados. */
  private async loadModels(spec: Stage3dSpec): Promise<Map<string, ResolvedConcept>> {
    const out = new Map<string, ResolvedConcept>();
    const store = this.deps.concepts();
    if (!store) return out;
    for (const p of spec.pieces) {
      if (!isModelProp(p.prop)) continue;
      const key = p.prop!.slice(MODEL_PREFIX.length);
      if (out.has(key)) continue;
      const row = await store.get(key);
      if (row?.status !== 'approved' || !row.mesh_path || !fs.existsSync(row.mesh_path)) continue;
      out.set(key, {
        key, label: row.label_es, mesh: JSON.parse(fs.readFileSync(row.mesh_path, 'utf8')),
        credit: row.license?.startsWith('CC BY')
          ? { title: row.title ?? key, author: row.author ?? '', url: row.url ?? '', license: row.license } : null,
      });
    }
    return out;
  }

  private sceneImage(imagePath: string | null): string | null {
    if (!imagePath || !fs.existsSync(imagePath)) return null;
    const ext = path.extname(imagePath).toLowerCase();
    const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
    return `data:${mime};base64,${fs.readFileSync(imagePath).toString('base64')}`;
  }

}
