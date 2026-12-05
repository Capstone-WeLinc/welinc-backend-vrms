import { Module } from '@nestjs/common';
import SharedModule from '../../shared/shared.module';
import { KnowledgeCategoriesService } from './knowledge-categories.service';
import { KnowledgeController } from './knowledge.controller';
import { KnowledgeEntriesService } from './knowledge-entries.service';
import { KnowledgeEntryEditorService } from './knowledge-entry-editor.service';
import { KnowledgeSuggestionsService } from './knowledge-suggestions.service';

import { KnowledgeVersionsService } from './knowledge-versions.service';

import { KnowledgeLookupsService } from './knowledge-lookups.service';

import { KnowledgeSearchService } from './knowledge-search.service';
import { KnowledgeReviewRegistry } from './knowledge-review';
import { KnowledgeReviewService } from './knowledge-review.service';
import { KnowledgeFeedbackService } from './knowledge-feedback.service';
import { KnowledgeEntryEvents } from './knowledge-entry-events';
import { KnowledgeOffersService } from './knowledge-offers.service';

@Module({
  imports: [SharedModule],
  controllers: [KnowledgeController],
  providers: [
    KnowledgeCategoriesService,
    KnowledgeEntriesService,
    KnowledgeEntryEditorService,
    KnowledgeSuggestionsService,
    KnowledgeVersionsService,
    KnowledgeLookupsService,
    KnowledgeSearchService,
    KnowledgeOffersService,
    KnowledgeFeedbackService,
    KnowledgeReviewRegistry,
    KnowledgeReviewService,
    KnowledgeEntryEvents,
  ],
  exports: [
    KnowledgeEntriesService,
    KnowledgeReviewRegistry,
    KnowledgeReviewService,
    KnowledgeSearchService,
    KnowledgeEntryEvents,
    KnowledgeEntryEditorService,
  ],
})
export class KnowledgeModule {}
