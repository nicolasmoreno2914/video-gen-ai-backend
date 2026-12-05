import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import * as fs from 'fs';
import { createHash } from 'crypto';
import pLimit from 'p-limit';
import { AppConfig } from '../../config/configuration';
import { VideoJob } from '../database/entities/video-job.entity';
import { VideoScene } from '../database/entities/video-scene.entity';
import { VideosService } from '../videos/videos.service';
import { priceStt } from '../costs/cost-config';
import { GoogleProvidersConfig, ProviderChoice } from '../google/google-config';
import { GoogleVertexClient, isNonRetryableGoogleError } from '../google/google-vertex.client';
import { logGoogleUsage } from '../google/google-usage';
import {
  STT_WINDOW_MAX_SECONDS,
  detectSilenceMidpoints,
  extractWindowFlac,
  planSttWindows,
  probeDurationSeconds,
} from './audio-windows';

const STT_MODEL = 'whisper-1';
const STT_WINDOW_CACHE_MAX = 500;

/**
 * Obtiene los tiempos por palabra de la narración de cada escena (Whisper) y los guarda
 * en video_scenes.word_timings. Se ejecuta antes de los slides para sincronizar las
 * animaciones con la voz; el renderer reutiliza los mismos tiempos para los subtítulos,
 * así Whisper se paga una sola vez por escena.
 */
@Injectable()
export class AudioAlignmentService {
  private readonly logger = new Logger(AudioAlignmentService.name);
  private readonly client: OpenAI;
  private readonly limit = pLimit(4);
  /** VIDEOGEN_STT_PROVIDER: openai (Whisper, defecto, igual que hoy) o google (Speech-to-Text v2). */
  private readonly provider: ProviderChoice;
  private readonly googleCfg: GoogleProvidersConfig | null;
  private readonly google: GoogleVertexClient | null;
  /**
   * Resultados de Google STT por ventana (hash del audio + modelo/idioma/ubicación). Si la alineación del pipeline
   * falló a mitad de escena y el renderer la reintenta, las ventanas que ya salieron bien no se vuelven a pagar.
   * En memoria del proceso (el pipeline y el render corren en el mismo worker); acotada.
   */
  private readonly sttWindowCache = new Map<string, Array<{ text: string; start: number; end: number }>>();

  constructor(
    private readonly configService: ConfigService<AppConfig>,
    private readonly videosService: VideosService,
  ) {
    const cfg = this.configService.get<AppConfig['openai']>('openai')!;
    this.client = new OpenAI({ apiKey: cfg.apiKey });
    this.googleCfg = this.configService.get<AppConfig['google']>('google') ?? null;
    this.provider = this.googleCfg?.sttProvider ?? 'openai';
    this.google = this.provider === 'google' ? new GoogleVertexClient(process.env) : null;
  }

  /**
   * Alinea las escenas que tienen audio y aún no tienen word_timings. Con OpenAI nunca lanza: sin tiempos, se anima
   * con reparto uniforme. Con Google, un error no reintentable (400/403/config rota) SÍ lanza (falla visible).
   */
  async alignScenes(job: VideoJob, scenes: VideoScene[]): Promise<void> {
    const pending = scenes.filter(
      (s) => !s.word_timings?.length && s.audio_url && fs.existsSync(s.audio_url),
    );
    if (pending.length === 0) return;
    if (this.provider === 'google') return this.alignScenesGoogle(job, pending);

    this.logger.log(`[AudioAlignment] [${job.id}] Alineando ${pending.length} escenas con ${STT_MODEL}`);

    let billedSeconds = 0;
    let calls = 0;
    await Promise.all(
      pending.map((scene) =>
        this.limit(async () => {
          const result = await this.transcribe(scene.audio_url!);
          if (!result) return;
          billedSeconds += result.billedSeconds || (scene.duration_seconds ?? 0);
          calls += 1;
          scene.word_timings = result.words;
          await this.videosService.updateScene(scene.id, { word_timings: result.words });
        }),
      ),
    );

    if (calls > 0) {
      const price = priceStt(STT_MODEL, billedSeconds);
      await this.videosService.logApiUsage({
        videoJobId: job.id,
        institutionId: job.institution_id,
        provider: 'openai_stt',
        operation: 'audio_alignment',
        inputUnits: Math.round(billedSeconds),
        estimatedCost: price.cost,
        modelName: STT_MODEL,
        unitType: 'seconds',
        metadata: { audio_seconds: billedSeconds, calls, pricing: price.pricing },
      });
    }

    this.logger.log(`[AudioAlignment] [${job.id}] ${calls}/${pending.length} escenas alineadas`);
  }

  /**
   * Speech-to-Text v2 `recognize` con enableWordTimeOffsets. La duración se mide en el archivo (ffprobe); un audio de
   * más de 55 s se parte en ventanas (cortando en silencios) y los tiempos se desplazan y unen. Cada respuesta se
   * registra apenas Google la cobra.
   */
  private async alignScenesGoogle(job: VideoJob, pending: VideoScene[]): Promise<void> {
    const cfg = this.googleCfg!;
    this.logger.log(`[AudioAlignment] [${job.id}] Alineando ${pending.length} escenas con Google STT (${cfg.sttModel})`);
    let aligned = 0;
    await Promise.all(
      pending.map((scene) =>
        this.limit(async () => {
          const words = await this.transcribeGoogle(job, scene);
          if (!words) return;
          aligned += 1;
          scene.word_timings = words;
          await this.videosService.updateScene(scene.id, { word_timings: words });
        }),
      ),
    );
    this.logger.log(`[AudioAlignment] [${job.id}] ${aligned}/${pending.length} escenas alineadas (Google)`);
  }

  private async transcribeGoogle(
    job: VideoJob,
    scene: VideoScene,
  ): Promise<Array<{ text: string; start: number; end: number }> | null> {
    const file = scene.audio_url!;
    const duration = await probeDurationSeconds(file);
    if (duration == null) {
      this.logger.warn(`[AudioAlignment] [${job.id}] Escena ${scene.scene_order}: no se pudo medir el audio, sin tiempos (reparto uniforme)`);
      return null;
    }
    const windows = duration > STT_WINDOW_MAX_SECONDS
      ? planSttWindows(duration, await detectSilenceMidpoints(file))
      : [{ start: 0, end: duration }];
    if (windows.length > 1) {
      this.logger.log(
        `[AudioAlignment] [${job.id}] Escena ${scene.scene_order}: ${duration.toFixed(1)} s → ${windows.length} ventanas ` +
        `(${windows.map((w) => `${w.start.toFixed(1)}–${w.end.toFixed(1)}`).join(', ')})`,
      );
    }
    const all: Array<{ text: string; start: number; end: number }> = [];
    for (const [i, w] of windows.entries()) {
      const audio = windows.length === 1 ? fs.readFileSync(file) : await extractWindowFlac(file, w.start, w.end - w.start);
      const words = await this.recognizeWindow(job, scene, audio, w.end - w.start, i + 1, windows.length);
      if (!words) return null;
      all.push(...words.map((x) => ({ text: x.text, start: x.start + w.start, end: x.end + w.start })));
    }
    all.sort((a, b) => a.start - b.start || a.end - b.end);
    return all;
  }

  /** Una llamada `recognize` (≤ 55 s) con 3 intentos ante 429/5xx/red; null si se agotan. */
  private async recognizeWindow(
    job: VideoJob,
    scene: VideoScene,
    audio: Buffer,
    seconds: number,
    index: number,
    total: number,
  ): Promise<Array<{ text: string; start: number; end: number }> | null> {
    const cfg = this.googleCfg!;
    const label = `escena ${scene.scene_order}${total > 1 ? ` ventana ${index}/${total}` : ''}`;
    const key = `${createHash('sha1').update(audio).digest('hex')}|${cfg.sttModel}|${cfg.sttLanguage}|${cfg.sttLocation}`;
    const cached = this.sttWindowCache.get(key);
    if (cached) {
      this.logger.log(`[AudioAlignment] [${job.id}] Google STT ${label}: ya alineada antes, se reutiliza (sin costo)`);
      return cached;
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await this.google!.recognizeWords({
          audio, model: cfg.sttModel, location: cfg.sttLocation, language: cfg.sttLanguage,
          onUsage: (u) =>
            logGoogleUsage(this.videosService, {
              jobId: job.id,
              institutionId: job.institution_id,
              operation: 'audio_alignment',
              kind: 'stt',
              model: cfg.sttModel,
              // Sin duración facturada en la respuesta, se registra la duración real medida de la ventana
              inputUnits: u.billedSeconds || seconds,
              unitType: 'seconds',
              metadata: { audio_seconds: u.billedSeconds || seconds, scene_order: scene.scene_order, window: index, windows: total },
            }),
        });
        if (this.sttWindowCache.size >= STT_WINDOW_CACHE_MAX) {
          this.sttWindowCache.delete(this.sttWindowCache.keys().next().value as string);
        }
        this.sttWindowCache.set(key, res.words);
        return res.words;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isNonRetryableGoogleError(err)) {
          throw new Error(`Google STT ${label} (no reintentable): ${msg}`);
        }
        this.logger.warn(`[AudioAlignment] [${job.id}] Google STT ${label} intento ${attempt}/3: ${msg}`);
        if (attempt < 3) await this.sleep(2000 * attempt);
      }
    }
    // Reintentables agotados: sin tiempos, la escena se anima con reparto uniforme (igual que cuando Whisper falla)
    return null;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async transcribe(
    audioPath: string,
  ): Promise<{ words: Array<{ text: string; start: number; end: number }>; billedSeconds: number } | null> {
    try {
      const response = await this.client.audio.transcriptions.create({
        file: fs.createReadStream(audioPath) as unknown as File,
        model: STT_MODEL,
        language: 'es',
        response_format: 'verbose_json',
        timestamp_granularities: ['word'],
      });
      const verbose = response as unknown as {
        duration?: number;
        words?: Array<{ word: string; start: number; end: number }>;
      };
      return {
        billedSeconds: Number(verbose.duration) || 0,
        words: (verbose.words ?? []).map((w) => ({ text: w.word, start: w.start, end: w.end })),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[AudioAlignment] Whisper falló para ${audioPath}: ${msg}`);
      return null;
    }
  }
}
