-- Spec 0038: outsourced repairs. One row per trip of a ticket to an outside shop.

-- CreateEnum
CREATE TYPE "OutsourcedJobState" AS ENUM ('AT_SHOP', 'AWAITING_APPROVAL', 'CLOSED', 'PULLED_BACK', 'CANCELLED');

-- AlterEnum
ALTER TYPE "AttachmentKind" ADD VALUE 'JOB_ORDER';

-- AlterEnum
ALTER TYPE "DueAtSource" ADD VALUE 'OUTSOURCE';

-- AlterTable
ALTER TABLE "attachments" ADD COLUMN     "outsourced_job_id" UUID;

-- AlterTable
ALTER TABLE "repair_tickets" ADD COLUMN     "outsourced_cost" DECIMAL(10,2);

-- CreateTable
CREATE TABLE "outsourced_jobs" (
    "id" UUID NOT NULL,
    "repair_ticket_id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "vmms_provider_id" UUID NOT NULL,
    "shop_name" VARCHAR(150) NOT NULL,
    "reason_id" UUID NOT NULL,
    "reason_name" VARCHAR(100) NOT NULL,
    "reason_note" TEXT,
    "free_mechanics_at_send" INTEGER NOT NULL,
    "work_requested" TEXT NOT NULL,
    "sent_at" TIMESTAMPTZ(6) NOT NULL,
    "expected_at" TIMESTAMPTZ(6) NOT NULL,
    "authorized_amount" DECIMAL(10,2),
    "state" "OutsourcedJobState" NOT NULL DEFAULT 'AT_SHOP',
    "sent_by_user_id" UUID NOT NULL,
    "sent_by_name" VARCHAR(100) NOT NULL,
    "returned_at" TIMESTAMPTZ(6),
    "final_cost" DECIMAL(10,2),
    "inspection_note" TEXT,
    "closed_by_user_id" UUID,
    "closed_by_name" VARCHAR(100),
    "close_submitted_at" TIMESTAMPTZ(6),
    "approval_rule" VARCHAR(20),
    "approved_by_user_id" UUID,
    "approved_by_name" VARCHAR(100),
    "approved_at" TIMESTAMPTZ(6),
    "returned_count" INTEGER NOT NULL DEFAULT 0,
    "last_return_reason" TEXT,
    "ended_at" TIMESTAMPTZ(6),
    "end_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "outsourced_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "outsourced_jobs_vmms_provider_id_sent_at_idx" ON "outsourced_jobs"("vmms_provider_id", "sent_at");

-- CreateIndex
CREATE INDEX "outsourced_jobs_state_expected_at_idx" ON "outsourced_jobs"("state", "expected_at");

-- CreateIndex
CREATE UNIQUE INDEX "outsourced_jobs_repair_ticket_id_sequence_key" ON "outsourced_jobs"("repair_ticket_id", "sequence");

-- CreateIndex
CREATE INDEX "attachments_outsourced_job_id_idx" ON "attachments"("outsourced_job_id");

-- AddForeignKey
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_outsourced_job_id_fkey" FOREIGN KEY ("outsourced_job_id") REFERENCES "outsourced_jobs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outsourced_jobs" ADD CONSTRAINT "outsourced_jobs_repair_ticket_id_fkey" FOREIGN KEY ("repair_ticket_id") REFERENCES "repair_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outsourced_jobs" ADD CONSTRAINT "outsourced_jobs_reason_id_fkey" FOREIGN KEY ("reason_id") REFERENCES "lookup_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- AC-4: at most one open shop job per ticket. Prisma can't describe a partial index, so it lives
-- here only; src/shared/partial-indexes.spec.ts fails when a later migration drops it.
CREATE UNIQUE INDEX "outsourced_jobs_one_open" ON "outsourced_jobs"("repair_ticket_id") WHERE "state" IN ('AT_SHOP', 'AWAITING_APPROVAL');

-- The outsource_reason lookup list, created here so every environment has it without a reseed.
-- Settings, Lookup lists can rename, add or deactivate values.
INSERT INTO "lookup_values" ("id", "list", "name", "name_key", "is_active", "sort_order", "updated_at") VALUES
    (gen_random_uuid(), 'outsource_reason', 'Needs special equipment', 'needs special equipment', true, 1, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'outsource_reason', 'Specialist work', 'specialist work', true, 2, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'outsource_reason', 'Body and paint', 'body and paint', true, 3, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'outsource_reason', 'No mechanic free', 'no mechanic free', true, 4, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'outsource_reason', 'Faster turnaround', 'faster turnaround', true, 5, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'outsource_reason', 'Warranty', 'warranty', true, 6, CURRENT_TIMESTAMP)
ON CONFLICT ("list", "name_key") DO NOTHING;
