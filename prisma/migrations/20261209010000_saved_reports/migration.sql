-- Spec 0041, build task 7: saved reports (AC-27 to AC-30) and subscriptions (AC-35 to AC-39)
CREATE TYPE "ReportFrequency" AS ENUM ('DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY');

CREATE TABLE "saved_reports" (
    "id" UUID NOT NULL,
    "owner_user_id" UUID NOT NULL,
    "owner_name" VARCHAR(100) NOT NULL,
    "report_key" VARCHAR(40) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "description" VARCHAR(200),
    "filters" JSONB NOT NULL,
    "columns" JSONB NOT NULL,
    "sort" JSONB NOT NULL,
    "shared" BOOLEAN NOT NULL DEFAULT false,
    "shared_at" TIMESTAMPTZ(3),
    "updated_by_user_id" UUID NOT NULL,
    "updated_by_name" VARCHAR(100) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "saved_reports_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "report_subscriptions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "report_key" VARCHAR(40) NOT NULL,
    "saved_report_id" UUID,
    "filters" JSONB,
    "frequency" "ReportFrequency" NOT NULL,
    "skip_when_empty" BOOLEAN NOT NULL DEFAULT false,
    "next_run_at" TIMESTAMPTZ(3) NOT NULL,
    "last_sent_at" TIMESTAMPTZ(3),
    "last_period_from" TIMESTAMPTZ(3),
    "last_period_to" TIMESTAMPTZ(3),
    "paused_at" TIMESTAMPTZ(3),
    "paused_reason" VARCHAR(30),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "report_subscriptions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "report_subscriptions_one_target" CHECK (("saved_report_id" IS NULL) <> ("filters" IS NULL))
);

CREATE INDEX "saved_reports_shared_report_key_idx" ON "saved_reports"("shared", "report_key");
CREATE INDEX "saved_reports_owner_user_id_idx" ON "saved_reports"("owner_user_id");
CREATE UNIQUE INDEX "saved_reports_owner_name" ON "saved_reports"("owner_user_id", lower("name"));

CREATE INDEX "report_subscriptions_user_id_idx" ON "report_subscriptions"("user_id");
CREATE INDEX "report_subscriptions_saved_report_id_idx" ON "report_subscriptions"("saved_report_id");
CREATE INDEX "report_subscriptions_due_idx" ON "report_subscriptions"("next_run_at") WHERE "paused_at" IS NULL;

ALTER TABLE "report_subscriptions" ADD CONSTRAINT "report_subscriptions_saved_report_id_fkey"
  FOREIGN KEY ("saved_report_id") REFERENCES "saved_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;
