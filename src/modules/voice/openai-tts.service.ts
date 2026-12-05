import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosError } from 'axios';
import * as fs from 'fs';
import * as path from 'path';
import * as childProcess from 'child_process';
import pLimit from 'p-limit';
import { AppConfig } from '../../config/configuration';
import { VideoJob } from '../database/entities/video-job.entity';
import { VideoScene } from '../database/entities/video-scene.entity';
import { VideosService } from '../videos/videos.service';
import {
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  ttsModelSupportsInstructions,
} from './openai-tts.constants';
import { priceOpenAiTts } from '../costs/cost-config';
import { GoogleProvidersConfig, ProviderChoice } from '../google/google-config';
import { GoogleVertexClient, isNonRetryableGoogleError } from '../google/google-vertex.client';
import { logGoogleUsage } from '../google/google-usage';

// Voz Google: banda de palabras por segundo de un fragmento, medida DESPUÉS de recortar silencios (los mismos recortes
// que capInternalSilences: cola final y silencios internos largos), sobre el audio que de verdad se usa.
// - Techo (audio demasiado corto = cortado): desde 6 palabras.
// - Piso (audio demasiado largo = alucinado/relleno): solo desde 10 palabras y con margen amplio (0,6 pal/s).
// Fuera de banda se reintenta SOLO ese fragmento; en el último intento el audio se acepta con advertencia
// («reparar, no rechazar»). Un error del proveedor o un audio vacío sí fallan visibles.
// Audio VACÍO (nunca se acepta, ni en el último intento): duración recortada menor que
// max(0,3 s; 0,15 s × palabras) para cualquier fragmento con ≥ 1 palabra, o el fragmento completo por debajo
// del umbral de silencio (pico < -50 dB medido con volumedetect).
export const TTS_MIN_WORDS_PER_SECOND = 0.6;
export const TTS_MAX_WORDS_PER_SECOND = 4.5;
/** Con menos palabras el techo no es confiable (un «Hola.» puede durar lo que quiera). */
const TTS_CEILING_MIN_WORDS = 6;
/** El piso solo se aplica a fragmentos con al menos esta cantidad de palabras. */
const TTS_FLOOR_MIN_WORDS = 10;

/** Duración mínima absoluta del audio recortado: por debajo es audio vacío, no «rápido». */
export const TTS_EMPTY_MIN_SECONDS = 0.3;
export const TTS_EMPTY_SECONDS_PER_WORD = 0.15;
/** Pico máximo (dB) por debajo del cual el fragmento completo se considera silencio. */
export const TTS_SILENCE_MAX_DB = -50;

function countWords(text: string): number {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/**
 * Audio vacío o mudo (texto con ≥ 1 palabra): null si hay voz. `peakDb` = pico de volumedetect sobre el fragmento
 * completo (null si no se pudo medir; entonces solo cuenta la duración).
 */
export function emptyAudioProblem(text: string, seconds: number, peakDb: number | null): string | null {
  const words = countWords(text);
  if (words < 1) return null;
  const min = Math.max(TTS_EMPTY_MIN_SECONDS, TTS_EMPTY_SECONDS_PER_WORD * words);
  if (!(seconds >= min)) return `audio vacío: ${seconds.toFixed(2)} s de voz para ${words} palabra(s) (mínimo ${min.toFixed(2)} s)`;
  if (peakDb != null && peakDb < TTS_SILENCE_MAX_DB) return `audio mudo: pico ${peakDb.toFixed(1)} dB (< ${TTS_SILENCE_MAX_DB} dB)`;
  return null;
}

/** Problema de duración del fragmento (texto) o null si está dentro de la banda. */
export function speechLengthProblem(text: string, seconds: number): string | null {
  const words = countWords(text);
  if (words < TTS_CEILING_MIN_WORDS) return null;
  const wps = words / Math.max(seconds, 0.01);
  const tooFast = wps > TTS_MAX_WORDS_PER_SECOND;
  const tooSlow = words >= TTS_FLOOR_MIN_WORDS && wps < TTS_MIN_WORDS_PER_SECOND;
  if (!tooFast && !tooSlow) return null;
  return `${words} palabras en ${seconds.toFixed(1)} s (${wps.toFixed(1)} pal/s, banda ${TTS_MIN_WORDS_PER_SECOND}–${TTS_MAX_WORDS_PER_SECOND})`;
}

/** Marca del guion que se convierte en silencio real. */
export const PAUSE_MARKER = '[PAUSA]';
const PAUSE_SECONDS = 5;

export interface OpenAiTtsOpts {
  voice?: string;
  model?: string;
}

// Voices supported by gpt-4o-mini-tts and tts-1/tts-1-hd
const VALID_VOICES = new Set([
  'alloy', 'ash', 'ballad', 'coral', 'echo',
  'fable', 'nova', 'onyx', 'sage', 'shimmer',
  'verse', 'marin', 'cedar',
]);

@Injectable()
export class OpenAiTtsService {
  private readonly logger = new Logger(OpenAiTtsService.name);
  private readonly apiKey: string;
  private readonly basePath: string;
  private readonly defaultModel: string;
  private readonly instructions: string;
  private readonly limit = pLimit(3);
  /** VIDEOGEN_VOICE_PROVIDER: openai (defecto, igual que hoy) o google (Gemini TTS en Vertex). */
  private readonly provider: ProviderChoice;
  private readonly googleCfg: GoogleProvidersConfig | null;
  private readonly google: GoogleVertexClient | null;

  constructor(
    private readonly configService: ConfigService<AppConfig>,
    private readonly videosService: VideosService,
  ) {
    const cfg = this.configService.get<AppConfig['openai']>('openai')!;
    this.apiKey = cfg.apiKey;
    this.googleCfg = this.configService.get<AppConfig['google']>('google') ?? null;
    this.provider = this.googleCfg?.voiceProvider ?? 'openai';
    this.google = this.provider === 'google' ? new GoogleVertexClient(process.env) : null;
    this.defaultModel = cfg.ttsModel || DEFAULT_OPENAI_TTS_MODEL;
    this.instructions = cfg.ttsInstructions;
    this.basePath =
      this.configService.get<AppConfig['storage']>('storage')?.basePath ??
      '/tmp/video-engine';
  }

  async generateAllAudio(
    job: VideoJob,
    scenes: VideoScene[],
    opts: OpenAiTtsOpts = {},
  ): Promise<void> {
    const { voice, model } = this.resolveVoiceAndModel(job, opts);

    this.logger.log(
      `[OpenAiTtsService] [${job.id}] Generando audio para ${scenes.length} escenas ` +
      `(voice=${voice}, model=${model})`,
    );

    if (this.provider !== 'google' && !this.apiKey) {
      throw new Error(
        'OpenAI TTS: OPENAI_API_KEY no configurada en el servidor. ' +
        'Agrega la variable de entorno y reinicia el servicio.',
      );
    }

    const audioDir = path.join(this.basePath, 'jobs', job.id, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });

    // Al reintentar un video, las escenas que ya tienen su audio no se vuelven a pagar
    const pending = scenes.filter((s) => !(s.audio_url && s.duration_seconds && fs.existsSync(s.audio_url)));
    if (pending.length < scenes.length) {
      this.logger.log(`[OpenAiTtsService] [${job.id}] ${scenes.length - pending.length} escenas ya tenían audio — se reutiliza`);
    }

    await Promise.all(
      pending.map((scene) =>
        this.limit(() =>
          this.generateSceneAudio(job, scene, voice, model, audioDir),
        ),
      ),
    );

    this.logger.log(
      `[OpenAiTtsService] [${job.id}] Audio generado para todas las escenas ✓`,
    );
  }

  async regenerateScenesAudio(
    job: VideoJob,
    scenes: VideoScene[],
    opts: OpenAiTtsOpts = {},
  ): Promise<void> {
    if (scenes.length === 0) return;

    const { voice, model } = this.resolveVoiceAndModel(job, opts);

    this.logger.log(
      `[OpenAiTtsService] [${job.id}] Regenerando audio para ${scenes.length} escenas ` +
      `(voice=${voice}, model=${model})`,
    );

    const audioDir = path.join(this.basePath, 'jobs', job.id, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });

    await Promise.all(
      scenes.map((scene) =>
        this.limit(() =>
          this.generateSceneAudio(job, scene, voice, model, audioDir),
        ),
      ),
    );
  }

  private async generateSceneAudio(
    job: VideoJob,
    scene: VideoScene,
    voice: string,
    model: string,
    audioDir: string,
  ): Promise<void> {
    if (this.provider === 'google') return this.generateSceneAudioGoogle(job, scene, voice, model, audioDir);
    const outputPath = path.join(audioDir, `scene_${scene.scene_order}.mp3`);
    // [PAUSA] en el guion = silencio real (escenas de práctica: tiempo para pensar)
    const parts = (scene.narration ?? '').split(PAUSE_MARKER).map((p) => p.trim()).filter(Boolean);
    const text = parts.join(' ');
    const instructions = ttsModelSupportsInstructions(model) ? this.instructions : '';

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const buffers: Buffer[] = [];
        for (const part of parts.length ? parts : ['']) {
          const response = await axios.post<Buffer>(
            'https://api.openai.com/v1/audio/speech',
            {
              model,
              input: part,
              voice,
              response_format: 'mp3',
              ...(instructions ? { instructions } : {}),
            },
            {
              headers: {
                Authorization: `Bearer ${this.apiKey}`,
                'Content-Type': 'application/json',
              },
              responseType: 'arraybuffer',
              timeout: 60000,
            },
          );
          buffers.push(Buffer.from(response.data));
        }

        // El TTS a veces deja silencios internos de ~2 s que suenan a corte: se limitan a 0,6 s
        // (en cada fragmento, antes de añadir la pausa de práctica)
        if (buffers.length === 1) {
          fs.writeFileSync(outputPath, buffers[0]);
          await this.capInternalSilences(outputPath);
        } else await this.joinWithSilence(buffers, outputPath, PAUSE_SECONDS);

        const durationSeconds = await this.getAudioDuration(outputPath);

        await this.videosService.updateScene(scene.id, {
          audio_url: outputPath,
          duration_seconds: durationSeconds,
        });

        // Las instrucciones también se cobran como tokens de texto de entrada
        const price = priceOpenAiTts(model, text.length + instructions.length, durationSeconds);
        await this.videosService.logApiUsage({
          videoJobId: job.id,
          institutionId: job.institution_id,
          provider: 'openai_tts',
          operation: 'tts',
          inputUnits: text.length,
          estimatedCost: price.cost,
          modelName: model,
          unitType: 'characters',
          metadata: {
            characters: text.length,
            voice,
            model,
            scene_order: scene.scene_order,
            duration_seconds: durationSeconds,
            instructions_characters: instructions.length,
            pricing: price.pricing,
          },
        });

        this.logger.log(
          `[OpenAiTtsService] [${job.id}] Escena ${scene.scene_order}: ` +
          `${durationSeconds.toFixed(1)}s de audio (OpenAI/${voice})`,
        );
        return;
      } catch (err: unknown) {
        const status = axios.isAxiosError(err) ? (err as AxiosError).response?.status : null;
        const detail = this.parseError(err);

        if (status === 401) {
          throw new Error(
            `OpenAI TTS: API key inválida o expirada. ${detail}`,
          );
        }
        // 429 es tanto "sin crédito" (no tiene sentido reintentar) como "demasiadas peticiones"
        // (sí: basta esperar un poco más que en otros errores)
        if (status === 429 && /quota|billing|credit/i.test(detail)) {
          throw new Error(
            `OpenAI TTS: cuota agotada en escena ${scene.scene_order}. ` +
            `${detail}. Revisa tu cuenta en platform.openai.com/usage.`,
          );
        }
        if (status && [400, 403].includes(status)) {
          throw new Error(
            `OpenAI TTS error ${status} en escena ${scene.scene_order} (no reintentable): ${detail}`,
          );
        }

        this.logger.warn(
          `[OpenAiTtsService] [${job.id}] Escena ${scene.scene_order} ` +
          `intento ${attempt}/3 [HTTP ${status ?? 'err'}]: ${detail}`,
        );
        if (attempt < 3) await this.sleep((status === 429 ? 15000 : 3000) * attempt);
      }
    }

    throw new Error(
      `OpenAI TTS: no se pudo generar audio para escena ${scene.scene_order} después de 3 intentos`,
    );
  }

  /** Voz y modelo efectivos. Con Google, las voces/modelos de OpenAI (tts_voice/tts_model) no aplican: se usa el env. */
  private resolveVoiceAndModel(job: VideoJob, opts: OpenAiTtsOpts): { voice: string; model: string } {
    if (this.provider === 'google') {
      if (opts.voice || opts.model) {
        this.logger.log(
          `[OpenAiTtsService] [${job.id}] Voz Google: se ignoran tts_voice/tts_model de OpenAI ` +
          `(se usa GEMINI_TTS_VOICE / VIDEOGEN_GEMINI_TTS_MODEL)`,
        );
      }
      return { voice: this.googleCfg!.ttsVoice, model: this.googleCfg!.ttsModel };
    }
    return { voice: this.resolveVoice(job, opts.voice), model: opts.model ?? this.defaultModel };
  }

  /**
   * Gemini TTS (un solo hablante): PCM L16 24 kHz → MP3 con el mismo ffmpeg, mismos recortes de silencio y misma
   * pausa real para [PAUSA]; la duración se mide igual que con OpenAI. Cada fragmento ([PAUSA]) se genera y valida
   * por separado: un fragmento malo se reintenta solo (no se vuelve a pagar el resto de la escena).
   */
  private async generateSceneAudioGoogle(
    job: VideoJob,
    scene: VideoScene,
    voice: string,
    model: string,
    audioDir: string,
  ): Promise<void> {
    const outputPath = path.join(audioDir, `scene_${scene.scene_order}.mp3`);
    const parts = (scene.narration ?? '').split(PAUSE_MARKER).map((p) => p.trim()).filter(Boolean);
    const text = parts.join(' ');
    if (!parts.length) {
      throw new Error(`Voz Google: la escena ${scene.scene_order} no tiene narración`);
    }

    const buffers: Buffer[] = [];
    for (const [i, part] of parts.entries()) {
      buffers.push(await this.synthesizeFragmentGoogle(job, scene, part, i + 1, parts.length, voice, model, `${outputPath}.f${i}`));
    }
    // Los fragmentos ya vienen recortados; unir con la pausa real igual que con OpenAI
    if (buffers.length === 1) fs.writeFileSync(outputPath, buffers[0]);
    else await this.joinWithSilence(buffers, outputPath, PAUSE_SECONDS);

    const durationSeconds = await this.getAudioDuration(outputPath);
    await this.videosService.updateScene(scene.id, {
      audio_url: outputPath,
      duration_seconds: durationSeconds,
    });
    this.logger.log(
      `[OpenAiTtsService] [${job.id}] Escena ${scene.scene_order}: ` +
      `${durationSeconds.toFixed(1)}s de audio (Google/${voice}, ${parts.length} fragmento(s), ${text.length} chars)`,
    );
  }

  /**
   * Un fragmento: hasta 3 intentos. 429/5xx/red/audio vacío o cortado → reintento (espera más larga en 429, como hoy);
   * agotados → lanza (falla visible). 400/403/bloqueo/config rota → lanza sin reintentar. Duración fuera de banda
   * (medida tras recortar silencios) → reintento de ESTE fragmento; en el último intento se acepta con advertencia.
   * Audio vacío o mudo (emptyAudioProblem) y fallas de ffmpeg/ffprobe → reintento; agotados → lanza, nunca se acepta.
   * Devuelve el MP3 ya recortado.
   */
  private async synthesizeFragmentGoogle(
    job: VideoJob,
    scene: VideoScene,
    part: string,
    index: number,
    total: number,
    voice: string,
    model: string,
    tmpBase: string,
  ): Promise<Buffer> {
    const label = `escena ${scene.scene_order}${total > 1 ? ` fragmento ${index}/${total}` : ''}`;
    let lastError = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      let res;
      try {
        // El uso se registra apenas Google responde (aunque el audio luego se descarte)
        res = await this.google!.synthesizeSpeech({
          model, voice, text: part,
          onUsage: (u) =>
            logGoogleUsage(this.videosService, {
              jobId: job.id,
              institutionId: job.institution_id,
              operation: 'tts',
              kind: 'tts',
              model,
              inputUnits: u.inputTokens,
              outputUnits: u.outputTokens,
              unitType: 'tokens',
              metadata: { characters: part.length, voice, scene_order: scene.scene_order, fragment: index, attempt },
            }),
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = (err as { status?: number | null })?.status ?? null;
        if (isNonRetryableGoogleError(err)) {
          throw new Error(`Voz Google error en ${label} (no reintentable): ${msg}`);
        }
        lastError = msg;
        this.logger.warn(`[OpenAiTtsService] [${job.id}] ${label} intento ${attempt}/3 [Google ${status ?? 'err'}]: ${msg}`);
        if (attempt < 3) await this.sleep((status === 429 ? 15000 : 3000) * attempt);
        continue;
      }

      // Conversión, recorte y medición: si ffmpeg/ffprobe fallan es un error reintentable de ESTE fragmento
      // (nunca se mide con una duración inventada)
      const file = `${tmpBase}.trim.mp3`;
      try {
        const mp3 = await this.pcmToMp3(res.pcm, res.sampleRate, res.bigEndian, tmpBase);
        fs.writeFileSync(file, mp3);
        // Mudo entero (antes de recortar: el recorte de un audio mudo deja un MP3 sin tramas que ffprobe no mide)
        const peakDb = await this.measurePeakDb(file);
        const mute = emptyAudioProblem(part, Infinity, peakDb);
        let empty = mute;
        let trimmed = Buffer.alloc(0);
        let seconds = 0;
        if (!mute) {
          // Se mide sobre el audio recortado (mismo recorte que se usa al publicar)
          await this.capInternalSilences(file);
          trimmed = fs.readFileSync(file);
          seconds = await this.probeDurationStrict(file);
          empty = emptyAudioProblem(part, seconds, peakDb);
        }
        if (empty) {
          // Nunca se acepta, ni en el último intento
          lastError = empty;
          this.logger.warn(`[OpenAiTtsService] [${job.id}] ${label} intento ${attempt}/3: ${empty}, se repite este fragmento`);
          continue;
        }
        const problem = speechLengthProblem(part, seconds);
        if (!problem) return trimmed;
        if (attempt === 3) {
          this.logger.warn(
            `[OpenAiTtsService] [${job.id}] ${label}: duración atípica tras 3 intentos (${problem}); se acepta el audio`,
          );
          return trimmed;
        }
        lastError = problem;
        this.logger.warn(`[OpenAiTtsService] [${job.id}] ${label} intento ${attempt}/3: duración incoherente (${problem}), se repite este fragmento`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        lastError = msg;
        this.logger.warn(`[OpenAiTtsService] [${job.id}] ${label} intento ${attempt}/3: no se pudo procesar el audio (${msg})`);
      } finally {
        fs.rmSync(file, { force: true });
      }
    }
    throw new Error(`Voz Google: no se pudo generar audio para ${label} después de 3 intentos: ${lastError}`);
  }

  /** PCM L16 mono → MP3 128k (mismo bitrate que el resto del servicio). Orden de bytes según el mimeType. */
  private async pcmToMp3(pcm: Buffer, sampleRate: number, bigEndian: boolean, tmpBase: string): Promise<Buffer> {
    const pcmFile = `${tmpBase}.raw`;
    const mp3File = `${tmpBase}.mp3`;
    fs.writeFileSync(pcmFile, pcm);
    try {
      await new Promise<void>((resolve, reject) => {
        childProcess.execFile(
          'ffmpeg',
          ['-y', '-loglevel', 'error', '-f', bigEndian ? 's16be' : 's16le', '-ar', String(sampleRate), '-ac', '1', '-i', pcmFile, '-b:a', '128k', mp3File],
          (err) => (err ? reject(new Error(`ffmpeg no pudo convertir el PCM de Gemini: ${err.message}`)) : resolve()),
        );
      });
      return fs.readFileSync(mp3File);
    } finally {
      fs.rmSync(pcmFile, { force: true });
      fs.rmSync(mp3File, { force: true });
    }
  }

  private resolveVoice(job: VideoJob, override?: string): string {
    if (override && VALID_VOICES.has(override)) return override;

    // Check external_metadata for voice preference
    const meta = job.external_metadata as Record<string, string> | null;
    const metaVoice = meta?.tts_voice ?? meta?.voice;
    if (metaVoice && VALID_VOICES.has(metaVoice)) return metaVoice;

    return DEFAULT_OPENAI_TTS_VOICE;
  }

  private parseError(err: unknown): string {
    if (!axios.isAxiosError(err)) {
      return err instanceof Error ? err.message : String(err);
    }

    const axiosErr = err as AxiosError;
    const status = axiosErr.response?.status ?? 0;
    const data = axiosErr.response?.data;

    if (!data) return axiosErr.message;

    try {
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : typeof data === 'string'
          ? data
          : JSON.stringify(data);

      const json = JSON.parse(text) as Record<string, unknown>;
      const errObj = json.error as Record<string, unknown> | undefined;
      if (errObj?.message) return `[${status}] ${String(errObj.message)}`;
      return `[${status}] ${text.substring(0, 300)}`;
    } catch {
      return `[${status}] ${axiosErr.message}`;
    }
  }

  /** Limita los silencios internos a 0,6 s. */
  private async capInternalSilences(file: string): Promise<void> {
    const tmp = `${file}.trim.mp3`;
    await new Promise<void>((resolve) => {
      childProcess.execFile('ffmpeg', ['-y', '-loglevel', 'error', '-i', file, '-af',
        // Silencios internos ≤ 0,7 s y sin cola final (la pausa entre escenas la pone el render;
        // la cola del TTS se sumaba y daba silencios de 1,3–2,2 s)
        'silenceremove=stop_periods=-1:stop_duration=1.0:stop_threshold=-55dB:stop_silence=0.7,' +
        'areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.12,areverse', '-b:a', '128k', tmp],
      (err) => {
        if (!err && fs.existsSync(tmp)) fs.renameSync(tmp, file);
        resolve(); // si falla, se conserva el audio original
      });
    });
  }

  /** Une segmentos de voz con un silencio real entre ellos. */
  private async joinWithSilence(buffers: Buffer[], outputPath: string, silence: number): Promise<void> {
    const tmp = buffers.map((b, i) => {
      const f = `${outputPath}.part${i}.mp3`;
      fs.writeFileSync(f, b);
      return f;
    });
    for (const f of tmp) await this.capInternalSilences(f);
    const inputs = tmp.flatMap((f) => ['-i', f]);
    const n = tmp.length;
    const silences = Array.from({ length: n - 1 }, (_, i) => `aevalsrc=0:d=${silence}:s=24000[s${i}]`);
    const chain = tmp.map((_, i) => `[${i}:a]aresample=24000,aformat=channel_layouts=mono[a${i}]`);
    const order = tmp.map((_, i) => (i < n - 1 ? `[a${i}][s${i}]` : `[a${i}]`)).join('');
    const filter = [...chain, ...silences, `${order}concat=n=${2 * n - 1}:v=0:a=1[out]`].join(';');
    await new Promise<void>((resolve, reject) => {
      childProcess.execFile('ffmpeg', ['-y', '-loglevel', 'error', ...inputs, '-filter_complex', filter, '-map', '[out]', '-b:a', '128k', outputPath],
        (err) => (err ? reject(err) : resolve()));
    });
    tmp.forEach((f) => fs.rmSync(f, { force: true }));
  }

  /** Duración con ffprobe; si falla o no es un número, lanza (no se inventa una duración). Solo voz Google. */
  private probeDurationStrict(filePath: string): Promise<number> {
    return new Promise((resolve, reject) => {
      childProcess.execFile('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', filePath], (err, stdout) => {
        if (err) return reject(new Error(`ffprobe no pudo medir el audio: ${err.message}`));
        try {
          const d = parseFloat((JSON.parse(stdout) as { format?: { duration?: string } }).format?.duration ?? '');
          if (Number.isFinite(d) && d >= 0) return resolve(d);
        } catch { /* cae al rechazo */ }
        reject(new Error('ffprobe no devolvió una duración válida'));
      });
    });
  }

  /** Pico (dB) del fragmento con volumedetect; null si no se pudo medir. Silencio digital = -Infinity. */
  private measurePeakDb(filePath: string): Promise<number | null> {
    return new Promise((resolve) => {
      childProcess.execFile('ffmpeg', ['-hide_banner', '-nostats', '-i', filePath, '-af', 'volumedetect', '-f', 'null', '-'],
        (err, _stdout, stderr) => {
          if (err) return resolve(null);
          const m = /max_volume:\s*(-?inf|-?[0-9.]+)\s*dB/i.exec(String(stderr));
          if (!m) return resolve(null);
          resolve(/inf/i.test(m[1]) ? (m[1].startsWith('-') ? -Infinity : Infinity) : parseFloat(m[1]));
        });
    });
  }

  private getAudioDuration(filePath: string): Promise<number> {
    return new Promise((resolve) => {
      childProcess.execFile(
        'ffprobe',
        ['-v', 'quiet', '-print_format', 'json', '-show_format', filePath],
        (err, stdout) => {
          if (err) {
            try {
              const stats = fs.statSync(filePath);
              resolve(stats.size / 16000);
            } catch {
              resolve(30);
            }
            return;
          }
          try {
            const data = JSON.parse(stdout) as {
              format?: { duration?: string };
            };
            resolve(parseFloat(data.format?.duration ?? '30'));
          } catch {
            resolve(30);
          }
        },
      );
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
