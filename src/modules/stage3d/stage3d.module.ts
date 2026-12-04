import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { VideosModule } from '../videos/videos.module';
import { AssetConcept } from '../database/entities/asset-concept.entity';
import { VideoJob } from '../database/entities/video-job.entity';
import { Stage3dService } from './stage3d.service';

@Module({
  imports: [VideosModule, TypeOrmModule.forFeature([AssetConcept, VideoJob])],
  providers: [Stage3dService],
  exports: [Stage3dService],
})
export class Stage3dModule {}
