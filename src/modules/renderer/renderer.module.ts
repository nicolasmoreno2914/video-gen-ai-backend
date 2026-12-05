import { Module } from '@nestjs/common';
import { RendererService } from './renderer.service';
import { VoiceModule } from '../voice/voice.module';

@Module({
  // VoiceModule: AudioAlignmentService para los tiempos de subtítulos con VIDEOGEN_STT_PROVIDER=google
  imports: [VoiceModule],
  providers: [RendererService],
  exports: [RendererService],
})
export class RendererModule {}
