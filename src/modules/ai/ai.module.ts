import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env';
import SharedModule from '../../shared/shared.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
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
import { AiReviewSources } from './review-sources.service';
import { DraftsService } from './drafts/drafts.service';
import { FlagsService } from './flags/flags.service';
import { MeaningSearchService } from './search/meaning-search.service';
import { OutcomesService } from './outcomes/outcomes.service';
import {
  GuideWordSearch,
  KnowledgeGuideWordSearch,
} from './hints/guide-word-search';
import { HintsService } from './hints/hints.service';
import { TidyService } from './tidy/tidy.service';
import { AiTriggers } from './suggestions/ai-triggers';
import { RepeatByMeaning } from './suggestions/repeat-by-meaning';
import { SuggestionPipeline } from './suggestions/suggestion-pipeline';
import { SuggestionsController } from './suggestions/suggestions.controller';
import { SuggestionsService } from './suggestions/suggestions.service';
import { OllamaProvider } from './ollama.provider';

// Spec 0013: AI diagnosis and issue embeddings, on the VRMS database only
@Module({
  imports: [SharedModule, KnowledgeModule],
  controllers: [AiController, SuggestionsController],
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
    AiTriggers,
    SuggestionPipeline,
    RepeatByMeaning,
    SuggestionsService,
    HintsService,
    { provide: GuideWordSearch, useClass: KnowledgeGuideWordSearch },
    FlagsService,
    DraftsService,
    AiReviewSources,
    OutcomesService,
    MeaningSearchService,
    TidyService,
    EmbeddingService,
    EmbeddingCatchupJob,
    DiagnosisService,
  ],
  exports: [
    EmbeddingService,
    AiGateway,
    AiJobQueue,
    AiTriggers,
    MeaningSearchService,
  ],
})
export class AiModule {}
