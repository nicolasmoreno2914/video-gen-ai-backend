import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
  HttpStatus,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Response } from 'express';
import { randomUUID } from 'crypto';
import { ExternalApiKeyGuard, ExternalRequest } from '../../common/guards/external-api-key.guard';
import { VideosService } from '../videos/videos.service';
import { VIDEO_QUEUE, enqueueVideo } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { CreateVideoDto } from '../videos/dto/create-video.dto';
import { resolveRequestBrand } from './request-brand';
import { STEP_LABELS, VIDEO_FORMATS, VideoFormat } from '../../common/types';
import { creditsText } from '../webhook/webhook.service';

import {
  IsBoolean,
  IsIn,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  Max,
  ValidateNested,
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
} from 'class-validator';
import { Type } from 'class-transformer';

/** Marca de este pedido (ver request-brand.ts). Sin ella, la de la cuenta. */
class ExternalBrandDto {
  /** Logo PNG o JPEG como data URI base64. */
  @IsOptional()
  @IsString()
  @MaxLength(8_000_000)
  logo_data_uri?: string;

  /** Nombre de la institución que se muestra en el video. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  institution_name?: string;
}

class ExternalCreateVideoDto {
  @IsOptional()
  @IsBoolean()
  test_only?: boolean;

  /** Escenas animadas para este pedido (true/false); sin el campo, lo que diga MOTION_SCENES. */
  @IsOptional()
  @IsBoolean()
  motion_scenes?: boolean;

  /** 'classic' (predeterminado) o 'stage3d' (escenas 3D). */
  @IsOptional()
  @IsIn(VIDEO_FORMATS)
  video_format?: VideoFormat;

  @IsOptional()
  @IsString()
  course_id?: string;

  @IsOptional()
  @IsString()
  chapter_id?: string;

  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  content_txt?: string;

  @IsOptional()
  @IsString()
  language?: string;

  @IsOptional()
  @IsNumber()
  @Min(3)
  @Max(30)
  target_duration_minutes?: number;

  @IsOptional()
  @IsString()
  visual_style?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  callback_url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  source_system?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  client_reference_id?: string;

  @IsOptional()
  @IsUUID()
  batch_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  batch_reference_id?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ExternalBrandDto)
  brand?: ExternalBrandDto;

  @IsOptional()
  @IsObject()
  external_metadata?: Record<string, unknown>;
}

class BatchVideoItemDto {
  @IsString()
  @MaxLength(500)
  title!: string;

  @IsString()
  content_txt!: string;

  @IsOptional()
  @IsString()
  course_id?: string;

  @IsOptional()
  @IsString()
  chapter_id?: string;

  @IsOptional()
  @IsString()
  language?: string;

  @IsOptional()
  @IsNumber()
  @Min(3)
  @Max(30)
  target_duration_minutes?: number;

  @IsOptional()
  @IsString()
  visual_style?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  callback_url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  client_reference_id?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ExternalBrandDto)
  brand?: ExternalBrandDto;

  @IsOptional()
  @IsObject()
  external_metadata?: Record<string, unknown>;

  /** Formato de este video; gana sobre el del lote. */
  @IsOptional()
  @IsIn(VIDEO_FORMATS)
  video_format?: VideoFormat;
}

export class ExternalBatchCreateDto {
  @IsOptional()
  @IsBoolean()
  test_only?: boolean;

  /** Escenas animadas para este pedido (true/false); sin el campo, lo que diga MOTION_SCENES. */
  @IsOptional()
  @IsBoolean()
  motion_scenes?: boolean;

  /** 'classic' (predeterminado) o 'stage3d' (escenas 3D). */
  @IsOptional()
  @IsIn(VIDEO_FORMATS)
  video_format?: VideoFormat;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  source_system?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  batch_reference_id?: string;

  /** Marca común a todos los videos del lote (cada video puede traer la suya). */
  @IsOptional()
  @ValidateNested()
  @Type(() => ExternalBrandDto)
  brand?: ExternalBrandDto;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => BatchVideoItemDto)
  videos!: BatchVideoItemDto[];
}

@Controller('external')
@UseGuards(ExternalApiKeyGuard)
export class ExternalController {
  constructor(
    private readonly videosService: VideosService,
    @InjectQueue(VIDEO_QUEUE) private readonly videoQueue: Queue,
    private readonly storageService: StorageService,
  ) {}

  @Get('auth-test')
  authTest(@Req() req: ExternalRequest) {
    return {
      success: true,
      auth_type: req.auth_type,
      institution_id: req.institution_id,
      institution_name: req.institution.name,
      message: 'API key is valid.',
    };
  }

  @Post('videos/create')
  async createVideo(
    @Req() req: ExternalRequest,
    @Body() body: ExternalCreateVideoDto,
    @Res() res: Response,
  ): Promise<void> {
    const missing = (['title', 'content_txt'] as const).filter((f) => !body[f]);
    if (missing.length > 0) {
      throw new BadRequestException(`Missing required fields: ${missing.join(', ')}`);
    }

    if (body.test_only) {
      res.status(HttpStatus.OK).json({
        success: true,
        test_only: true,
        message: 'Request validated successfully. No video was generated.',
        institution_id: req.institution_id,
        institution_name: req.institution.name,
        title: body.title,
        source_system: body.source_system ?? null,
        client_reference_id: body.client_reference_id ?? null,
      });
      return;
    }

    const { brand, warnings } = await resolveRequestBrand(this.storageService, req.institution_id, body.brand, new Map());

    const { job } = await this.videosService.create({
      institution_id: req.institution_id,
      brand: brand as CreateVideoDto['brand'],
      motion_scenes: body.motion_scenes,
        video_format: body.video_format,
      course_id: body.course_id ?? '',
      chapter_id: body.chapter_id ?? '',
      title: body.title!,
      content_txt: body.content_txt!,
      language: body.language ?? 'es',
      target_duration_minutes: body.target_duration_minutes ?? 7,
      visual_style: body.visual_style ?? 'notebooklm',
      callback_url: body.callback_url ?? undefined,
      source_system: body.source_system ?? 'external_api',
      client_reference_id: body.client_reference_id ?? undefined,
      batch_id: body.batch_id ?? undefined,
      batch_reference_id: body.batch_reference_id ?? undefined,
      external_metadata: body.external_metadata ?? undefined,
    });

    await this.videoQueue.add(
      'process-video',
      { jobId: job.id },
      {
        jobId: job.id,
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: false,
      },
    );

    res.status(HttpStatus.OK).json({
      success: true,
      job_id: job.id,
      status: job.status,
      institution_id: req.institution_id,
      source_system: job.source_system,
      client_reference_id: job.client_reference_id,
      ...(warnings.length ? { warnings } : {}),
    });
  }

  @Post('videos/batch-create')
  async batchCreateVideos(
    @Req() req: ExternalRequest,
    @Body() body: ExternalBatchCreateDto,
    @Res() res: Response,
  ): Promise<void> {
    const batchId = randomUUID();

    if (body.test_only) {
      res.status(HttpStatus.OK).json({
        success: true,
        test_only: true,
        message: 'Batch request validated successfully. No videos were generated.',
        institution_id: req.institution_id,
        institution_name: req.institution.name,
        batch_id: batchId,
        source_system: body.source_system ?? null,
        batch_reference_id: body.batch_reference_id ?? null,
        video_count: body.videos.length,
        videos: body.videos.map((v, i) => ({
          index: i,
          title: v.title,
          client_reference_id: v.client_reference_id ?? null,
        })),
      });
      return;
    }

    const created: Array<{ index: number; job_id: string; title: string; client_reference_id: string | null }> = [];

    // El logo común del lote se guarda una sola vez; un video puede traer el suyo (gana sobre el del lote)
    const logoCache = new Map<string, string>();
    const batchBrand = await resolveRequestBrand(this.storageService, req.institution_id, body.brand, logoCache);
    const warnings = [...batchBrand.warnings];

    for (let i = 0; i < body.videos.length; i++) {
      const v = body.videos[i];
      const own = await resolveRequestBrand(this.storageService, req.institution_id, v.brand, logoCache);
      warnings.push(...own.warnings.map((w) => `video ${i}: ${w}`));
      const brand = batchBrand.brand || own.brand ? { ...batchBrand.brand, ...own.brand } : undefined;
      const { job } = await this.videosService.create({
        institution_id: req.institution_id,
        brand: brand as CreateVideoDto['brand'],
        motion_scenes: body.motion_scenes,
        video_format: v.video_format ?? body.video_format,
        course_id: v.course_id ?? '',
        chapter_id: v.chapter_id ?? '',
        title: v.title,
        content_txt: v.content_txt,
        language: v.language ?? 'es',
        target_duration_minutes: v.target_duration_minutes ?? 7,
        visual_style: v.visual_style ?? 'notebooklm',
        callback_url: v.callback_url ?? undefined,
        source_system: body.source_system ?? 'external_api',
        client_reference_id: v.client_reference_id ?? undefined,
        batch_id: batchId,
        batch_reference_id: body.batch_reference_id ?? undefined,
        external_metadata: v.external_metadata ?? undefined,
      });

      await this.videoQueue.add(
        'process-video',
        { jobId: job.id },
        {
          jobId: job.id,
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: false,
        },
      );

      created.push({
        index: i,
        job_id: job.id,
        title: v.title,
        client_reference_id: v.client_reference_id ?? null,
      });
    }

    res.status(HttpStatus.OK).json({
      success: true,
      batch_id: batchId,
      source_system: body.source_system ?? null,
      batch_reference_id: body.batch_reference_id ?? null,
      institution_id: req.institution_id,
      video_count: created.length,
      videos: created,
      ...(warnings.length ? { warnings } : {}),
    });
  }

  @Get('videos/batches/:batchId/status')
  async getBatchStatus(
    @Req() req: ExternalRequest,
    @Param('batchId') batchId: string,
  ) {
    const jobs = await this.videosService.findByBatchId(req.institution_id, batchId);

    if (jobs.length === 0) {
      throw new NotFoundException(`Batch ${batchId} not found`);
    }

    // Pre-fetch scenes for all jobs that have audio generated (single query)
    const audioReadyIds = jobs
      .filter((j) => {
        const hasAudioStep = (j.completed_steps ?? []).includes('generating_audio');
        const hasAudioStatus = ['completed', 'completed_local', 'uploading_youtube'].includes(j.status);
        return hasAudioStep || hasAudioStatus;
      })
      .map((j) => j.id);

    const transcriptsByJobId: Record<string, string | null> = {};
    const scenesByJobId: Record<string, { scene_order: number; narration: string | null; duration_seconds: number | null }[]> = {};

    if (audioReadyIds.length > 0) {
      const allScenes = await this.videosService.findScenesByJobIds(audioReadyIds);
      for (const scene of allScenes) {
        if (!scenesByJobId[scene.video_job_id]) scenesByJobId[scene.video_job_id] = [];
        scenesByJobId[scene.video_job_id].push({
          scene_order: scene.scene_order,
          narration: scene.narration,
          duration_seconds: scene.duration_seconds,
        });
      }
      for (const jobId of audioReadyIds) {
        const scenes = scenesByJobId[jobId] ?? [];
        const narrations = scenes.map((s) => s.narration?.trim()).filter(Boolean);
        transcriptsByJobId[jobId] = narrations.length > 0 ? narrations.join(' ') : null;
      }
    }

    const summary = {
      queued: 0,
      processing: 0,
      completed: 0,
      failed: 0,
    };

    const videos = jobs.map((job) => {
      const s = job.status;
      if (s === 'completed' || s === 'completed_local') summary.completed++;
      else if (s === 'failed') summary.failed++;
      else if (s === 'processing') summary.processing++;
      else summary.queued++;

      return {
        job_id: job.id,
        title: job.title,
        status: job.status,
        progress: job.progress,
        current_step: job.current_step,
        step_label: STEP_LABELS[job.current_step ?? ''] ?? null,
        youtube_url: job.youtube_url,
        download_url: job.local_mp4_available
          ? `${process.env.PUBLIC_API_URL ?? 'https://videosb.nomaddi.com'}/api/videos/${job.id}/download`
          : null,
        error: job.error_message,
        // Reintentos: mientras haya uno automático programado, el video sigue en 'queued'
        auto_retry_count: job.auto_retry_count,
        next_retry_at: job.next_retry_at,
        failure_kind: job.failure_kind,
        can_retry: job.status === 'failed',
        client_reference_id: job.client_reference_id,
        source_system: job.source_system,
        created_at: job.created_at,
        updated_at: job.updated_at,
        transcript: transcriptsByJobId[job.id] ?? null,
        scenes: scenesByJobId[job.id] ?? null,
      };
    });

    const allDone = summary.completed + summary.failed === jobs.length;
    const batchStatus = summary.failed === jobs.length
      ? 'failed'
      : allDone
        ? 'completed'
        : summary.processing > 0 || summary.completed > 0 || summary.failed > 0
          ? 'processing'
          : 'queued';

    return {
      batch_id: batchId,
      batch_reference_id: jobs[0].batch_reference_id,
      source_system: jobs[0].source_system,
      institution_id: req.institution_id,
      status: batchStatus,
      video_count: jobs.length,
      summary,
      videos,
    };
  }

  @Get('videos/:jobId/status')
  async getVideoStatus(
    @Req() req: ExternalRequest,
    @Param('jobId') jobId: string,
  ) {
    const job = await this.videosService.findById(jobId);

    if (job.institution_id !== req.institution_id) {
      throw new NotFoundException('Job not found');
    }

    const status = await this.videosService.getStatus(jobId);

    return {
      job_id: status.job_id,
      status: status.status,
      progress: status.progress,
      current_step: status.current_step,
      step_label: STEP_LABELS[status.current_step ?? ''] ?? null,
      youtube_url: status.youtube_url,
      download_url: status.local_mp4_available
        ? `${process.env.PUBLIC_API_URL ?? 'https://videosb.nomaddi.com'}/api/videos/${jobId}/download`
        : null,
      duration_seconds: status.duration_seconds,
      // Videos 3D: créditos de los modelos CC BY usados (para la descripción del video)
      model_credits: creditsText(job.stage3d_credits),
      error: status.error,
      auto_retry_count: job.auto_retry_count,
      next_retry_at: job.next_retry_at,
      failure_kind: job.failure_kind,
      can_retry: job.status === 'failed',
      source_system: job.source_system,
      client_reference_id: job.client_reference_id,
      batch_id: job.batch_id,
      transcript: status.transcript ?? null,
      scenes: status.scenes ?? null,
    };
  }

  /** Reintento manual de un video fallido: continúa desde su último paso completado. */
  @Post('videos/:jobId/retry')
  async retryVideo(
    @Req() req: ExternalRequest,
    @Param('jobId') jobId: string,
  ) {
    const job = await this.videosService.findById(jobId);
    if (job.institution_id !== req.institution_id) {
      throw new NotFoundException('Job not found');
    }
    const { resumingFrom } = await this.videosService.retry(jobId);
    await enqueueVideo(this.videoQueue, jobId, `manual-${Date.now()}`);
    return { success: true, job_id: jobId, status: 'queued', resuming_from: resumingFrom };
  }

  /** Reintenta todos los videos fallidos de un lote. */
  @Post('videos/batches/:batchId/retry-failed')
  async retryFailedInBatch(
    @Req() req: ExternalRequest,
    @Param('batchId') batchId: string,
  ) {
    const failed = await this.videosService.findFailedInBatch(req.institution_id, batchId);
    for (const job of failed) {
      await this.videosService.retry(job.id);
      await enqueueVideo(this.videoQueue, job.id, `manual-${Date.now()}`);
    }
    return { success: true, batch_id: batchId, retried: failed.map((j) => j.id) };
  }
}
