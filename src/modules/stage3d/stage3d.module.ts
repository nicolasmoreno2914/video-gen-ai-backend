import { Module } from '@nestjs/common';
import { VideosModule } from '../videos/videos.module';
import { Stage3dService } from './stage3d.service';

@Module({
  imports: [VideosModule],
  providers: [Stage3dService],
  exports: [Stage3dService],
})
export class Stage3dModule {}
