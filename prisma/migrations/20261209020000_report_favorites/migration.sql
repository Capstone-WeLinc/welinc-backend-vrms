-- Spec 0041, AC-44: starred reports, one row per person and report
CREATE TABLE "report_favorites" (
    "user_id" UUID NOT NULL,
    "report_key" VARCHAR(40) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "report_favorites_pkey" PRIMARY KEY ("user_id","report_key")
);
