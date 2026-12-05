-- Spec 0042: AI repair suggestions.

-- CreateEnum
CREATE TYPE "AiCallFeature" AS ENUM ('SUGGEST', 'TIDY', 'DRAFT', 'HINTS', 'SEARCH', 'EMBED');
CREATE TYPE "AiTrigger" AS ENUM ('BACKGROUND', 'MANUAL');
CREATE TYPE "AiCallResult" AS ENUM ('OK', 'FAILED', 'RATE_LIMITED', 'SKIPPED_PAUSED');

-- CreateTable
CREATE TABLE "ai_calls" (
    "id" UUID NOT NULL,
    "feature" "AiCallFeature" NOT NULL,
    "trigger" "AiTrigger" NOT NULL,
    "user_id" UUID,
    "model" VARCHAR(60) NOT NULL,
    "result" "AiCallResult" NOT NULL,
    "latency_ms" INTEGER NOT NULL,
    "tokens_in" INTEGER,
    "tokens_out" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_calls_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ai_calls_user_id_feature_created_at_idx" ON "ai_calls"("user_id", "feature", "created_at");
CREATE INDEX "ai_calls_created_at_idx" ON "ai_calls"("created_at");

-- CreateTable
CREATE TABLE "ai_provider_state" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
    "paused_until" TIMESTAMPTZ(6),
    "trial_until" TIMESTAMPTZ(6),
    "last_failure_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_provider_state_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ai_provider_state_one_row" CHECK ("id" = 1)
);

INSERT INTO "ai_provider_state" ("id") VALUES (1);

-- CreateEnum
CREATE TYPE "FixNoteTidyState" AS ENUM ('NONE', 'WAITING', 'READY', 'USED', 'EDITED', 'ORIGINAL_KEPT', 'FAILED');
CREATE TYPE "AiJobKind" AS ENUM ('SUGGEST', 'TIDY');
CREATE TYPE "AiJobStatus" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED');
CREATE TYPE "AiSuggestionKind" AS ENUM ('KNOWN_FIX', 'AI_GUESS');
CREATE TYPE "AiMatchBy" AS ENUM ('LINKED', 'MEANING');
CREATE TYPE "AiPartStatus" AS ENUM ('READY', 'FAILED');

-- AlterTable
ALTER TABLE "repair_issues"
    ADD COLUMN "ai_hidden_at" TIMESTAMPTZ(6),
    ADD COLUMN "fix_note_tidy" TEXT,
    ADD COLUMN "fix_note_tidy_state" "FixNoteTidyState" NOT NULL DEFAULT 'NONE',
    ADD COLUMN "fix_note_tidy_hash" CHAR(64),
    ADD COLUMN "fix_note_checked" TEXT,
    ADD COLUMN "fix_note_checked_by_user_id" UUID,
    ADD COLUMN "fix_note_checked_by_name" VARCHAR(100),
    ADD COLUMN "fix_note_checked_at" TIMESTAMPTZ(6);

-- CreateTable
CREATE TABLE "ai_jobs" (
    "id" UUID NOT NULL,
    "kind" "AiJobKind" NOT NULL,
    "repair_ticket_id" UUID NOT NULL,
    "status" "AiJobStatus" NOT NULL DEFAULT 'PENDING',
    "manual" BOOLEAN NOT NULL DEFAULT false,
    "requested_by_user_id" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "run_after" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_until" TIMESTAMPTZ(6),
    "last_error" VARCHAR(300),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_issue_suggestions" (
    "id" UUID NOT NULL,
    "repair_issue_id" UUID NOT NULL,
    "repair_ticket_id" UUID NOT NULL,
    "kind" "AiSuggestionKind" NOT NULL,
    "knowledge_entry_id" UUID,
    "base_entry_version" INTEGER,
    "match_score" DOUBLE PRECISION,
    "match_by" "AiMatchBy",
    "notes" JSONB NOT NULL DEFAULT '[]',
    "guess" JSONB,
    "ai_status" "AiPartStatus" NOT NULL,
    "input_hash" CHAR(64) NOT NULL,
    "embed_model" VARCHAR(60) NOT NULL,
    "model" VARCHAR(60),
    "trigger" "AiTrigger" NOT NULL,
    "requested_by_user_id" UUID,
    "latency_ms" INTEGER,
    "is_current" BOOLEAN NOT NULL DEFAULT true,
    "shown_at" TIMESTAMPTZ(6),
    "accepted_at" TIMESTAMPTZ(6),
    "accepted_by_user_id" UUID,
    "accepted_by_name" VARCHAR(100),
    "hidden_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_issue_suggestions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "knowledge_entry_embeddings" (
    "entry_id" UUID NOT NULL,
    "embedding" vector(768) NOT NULL,
    "model" VARCHAR(60) NOT NULL,
    "text_hash" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "knowledge_entry_embeddings_pkey" PRIMARY KEY ("entry_id")
);

-- CreateTable
CREATE TABLE "ai_drafts" (
    "id" UUID NOT NULL,
    "knowledge_entry_id" UUID NOT NULL,
    "source_issue_ids" UUID[],
    "total_with_notes" INTEGER NOT NULL,
    "step_sources" JSONB NOT NULL,
    "model" VARCHAR(60) NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "created_by_email" VARCHAR(255),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_jobs_status_run_after_idx" ON "ai_jobs"("status", "run_after");

-- CreateIndex
CREATE INDEX "ai_jobs_status_locked_until_idx" ON "ai_jobs"("status", "locked_until");

-- CreateIndex
CREATE INDEX "ai_issue_suggestions_repair_issue_id_created_at_idx" ON "ai_issue_suggestions"("repair_issue_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "ai_issue_suggestions_knowledge_entry_id_shown_at_idx" ON "ai_issue_suggestions"("knowledge_entry_id", "shown_at");

-- CreateIndex
CREATE INDEX "ai_issue_suggestions_repair_ticket_id_idx" ON "ai_issue_suggestions"("repair_ticket_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_drafts_knowledge_entry_id_key" ON "ai_drafts"("knowledge_entry_id");

-- AddForeignKey
ALTER TABLE "ai_jobs" ADD CONSTRAINT "ai_jobs_repair_ticket_id_fkey" FOREIGN KEY ("repair_ticket_id") REFERENCES "repair_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_issue_suggestions" ADD CONSTRAINT "ai_issue_suggestions_repair_issue_id_fkey" FOREIGN KEY ("repair_issue_id") REFERENCES "repair_issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_issue_suggestions" ADD CONSTRAINT "ai_issue_suggestions_repair_ticket_id_fkey" FOREIGN KEY ("repair_ticket_id") REFERENCES "repair_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_issue_suggestions" ADD CONSTRAINT "ai_issue_suggestions_knowledge_entry_id_fkey" FOREIGN KEY ("knowledge_entry_id") REFERENCES "knowledge_entries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_entry_embeddings" ADD CONSTRAINT "knowledge_entry_embeddings_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "knowledge_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_drafts" ADD CONSTRAINT "ai_drafts_knowledge_entry_id_fkey" FOREIGN KEY ("knowledge_entry_id") REFERENCES "knowledge_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Raw SQL partial indexes (src/shared/partial-indexes.spec.ts)
CREATE UNIQUE INDEX "ai_jobs_one_pending" ON "ai_jobs"("kind", "repair_ticket_id") WHERE "status" = 'PENDING';
CREATE UNIQUE INDEX "ai_jobs_one_running" ON "ai_jobs"("kind", "repair_ticket_id") WHERE "status" = 'RUNNING';
CREATE UNIQUE INDEX "ai_issue_suggestions_one_current" ON "ai_issue_suggestions"("repair_issue_id") WHERE "is_current";

-- CreateEnum
CREATE TYPE "AiFlagStatus" AS ENUM ('OPEN', 'KEPT', 'HIDDEN');

-- CreateTable
CREATE TABLE "ai_flags" (
    "id" UUID NOT NULL,
    "suggestion_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "user_name" VARCHAR(100) NOT NULL,
    "reason" "FixFeedbackReason" NOT NULL,
    "note" VARCHAR(300),
    "status" "AiFlagStatus" NOT NULL DEFAULT 'OPEN',
    "resolved_by_user_id" UUID,
    "resolved_by_name" VARCHAR(100),
    "resolved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ai_flags_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_flags_status_created_at_idx" ON "ai_flags"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "ai_flags_suggestion_id_user_id_key" ON "ai_flags"("suggestion_id", "user_id");

-- AddForeignKey
ALTER TABLE "ai_flags" ADD CONSTRAINT "ai_flags_suggestion_id_fkey" FOREIGN KEY ("suggestion_id") REFERENCES "ai_issue_suggestions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Closed issues from before this feature count as "Original kept", checked by System (AC-25)
UPDATE "repair_issues" i
SET "fix_note_checked" = i."resolution_note",
    "fix_note_tidy_state" = 'ORIGINAL_KEPT',
    "fix_note_checked_by_name" = 'System',
    "fix_note_checked_at" = COALESCE(t."closed_at", now())
FROM "repair_tickets" t
WHERE t."id" = i."repair_ticket_id"
  AND t."repair_status" = 'CLOSED'
  AND i."resolution_note" IS NOT NULL;
