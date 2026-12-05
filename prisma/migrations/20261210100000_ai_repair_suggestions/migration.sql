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
