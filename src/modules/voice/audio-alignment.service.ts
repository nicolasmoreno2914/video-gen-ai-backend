import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import * as fs from 'fs';
import pLimit from 'p-limit';
import { AppConfig } from '../../config/configuration';
import { VideoJob } from '../database/entities/video-job.entity';
import { VideoScene } from '../database/entities/video-scene.entity';
import { VideosService } from '../videos/videos.service';
import { priceStt } from '../costs/cost-config';
import { GoogleProvidersConfig, ProviderChoice } from '../google/google-config';
import { GoogleVertexClient, isNonRetryableGoogleError } from '../google/google-vertex.client';
import { logGoogleUsage } from '../google/google-usage';

const STT_MODEL = 'whisper-1';
const GOOGLE_STT_SYNC_MAX_SECONDS = 59;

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

  /** Speech-to-Text v2 `recognize` (síncrono, ≤ 60 s de audio por escena) con enableWordTimeOffsets. */
  private async alignScenesGoogle(job: VideoJob, pending: VideoScene[]): Promise<void> {
    const cfg = this.googleCfg!;
    this.logger.log(`[AudioAlignment] [${job.id}] Alineando ${pending.length} escenas con Google STT (${cfg.sttModel})`);
    let calls = 0;
    await Promise.all(
      pending.map((scene) =>
        this.limit(async () => {
          const result = await this.transcribeGoogle(job, scene);
          if (!result) return;
          calls += 1;
          await logGoogleUsage(this.videosService, {
            jobId: job.id,
            institutionId: job.institution_id,
            operation: 'audio_alignment',
            kind: 'stt',
            model: cfg.sttModel,
            inputUnits: result.billedSeconds,
            unitType: 'seconds',
            metadata: { audio_seconds: result.billedSeconds, scene_order: scene.scene_order, words: result.words.length },
          });
          scene.word_timings = result.words;
          await this.videosService.updateScene(scene.id, { word_timings: result.words });
        }),
      ),
    );
    this.logger.log(`[AudioAlignment] [${job.id}] ${calls}/${pending.length} escenas alineadas (Google)`);
  }

  private async transcribeGoogle(
    job: VideoJob,
    scene: VideoScene,
  ): Promise<{ words: Array<{ text: string; start: number; end: number }>; billedSeconds: number } | null> {
    const cfg = this.googleCfg!;
    // `recognize` síncrono admite hasta 60 s: una escena más larga va sin tiempos (reparto uniforme), avisando
    if ((scene.duration_seconds ?? 0) > GOOGLE_STT_SYNC_MAX_SECONDS) {
      this.logger.warn(
        `[AudioAlignment] [${job.id}] Escena ${scene.scene_order} dura ${scene.duration_seconds}s (> ${GOOGLE_STT_SYNC_MAX_SECONDS}s): ` +
        'Google STT síncrono no la admite, se anima con reparto uniforme',
      );
      return null;
    }
    const audio = fs.readFileSync(scene.audio_url!);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await this.google!.recognizeWords({
          audio, model: cfg.sttModel, location: cfg.sttLocation, language: cfg.sttLanguage,
        });
        return { words: res.words, billedSeconds: res.billedSeconds || (scene.duration_seconds ?? 0) };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isNonRetryableGoogleError(err)) {
          throw new Error(`Google STT escena ${scene.scene_order} (no reintentable): ${msg}`);
        }
        this.logger.warn(`[AudioAlignment] [${job.id}] Google STT escena ${scene.scene_order} intento ${attempt}/3: ${msg}`);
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
