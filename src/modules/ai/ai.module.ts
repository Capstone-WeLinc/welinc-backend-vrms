import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env';
import SharedModule from '../../shared/shared.module';
import { AiGateway } from './ai-gateway.service';
import { AiPauseService } from './ai-pause.service';
import { AI_PROVIDER } from './ai-provider';
import { AiController } from './ai.controller';
import { DiagnosisService } from './diagnosis.service';
import { EmbeddingCatchupJob } from './embedding-catchup.job';
import { EmbeddingService } from './embedding.service';
import { GeminiProvider } from './gemini.provider';
import { AiCleanupJob } from './jobs/ai-cleanup.job';
import { AiJobQueue } from './jobs/ai-job-queue';
import { AiJobWorker } from './jobs/ai-job-worker';
import { OllamaProvider } from './ollama.provider';

// Spec 0013: AI diagnosis and issue embeddings, on the VRMS database only
@Module({
  imports: [SharedModule],
  controllers: [AiController],
  providers: [
    {
      provide: AI_PROVIDER,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        config.get('AI_PROVIDER', { infer: true }) === 'ollama'
          ? new OllamaProvider(config)
          : new GeminiProvider(config),
    },
    AiPauseService,
    AiGateway,
    AiJobQueue,
    AiJobWorker,
    AiCleanupJob,
    EmbeddingService,
    EmbeddingCatchupJob,
    DiagnosisService,
  ],
  exports: [EmbeddingService, AiGateway, AiJobQueue],
})
export class AiModule {}
