-- CreateEnum
CREATE TYPE "TimeSource" AS ENUM ('PHONE', 'WEB', 'SYSTEM', 'CHIEF');

-- CreateEnum
CREATE TYPE "TimeEndReason" AS ENUM ('PAUSE', 'SWITCH', 'STATUS', 'UNASSIGNED', 'DEACTIVATED', 'SHIFT_END', 'OVERTIME_CAP', 'CORRECTED');

-- AlterTable
ALTER TABLE "repair_issues" ADD COLUMN     "logged_hours" DECIMAL(5,2);

-- CreateTable
CREATE TABLE "time_entries" (
    "id" UUID NOT NULL,
    "repair_ticket_id" UUID NOT NULL,
    "mechanic_id" UUID NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3),
    "cap_at" TIMESTAMPTZ(3) NOT NULL,
    "start_source" "TimeSource" NOT NULL,
    "end_source" "TimeSource",
    "end_reason" "TimeEndReason",
    "offline" BOOLEAN NOT NULL DEFAULT false,
    "adjusted" BOOLEAN NOT NULL DEFAULT false,
    "backdated" BOOLEAN NOT NULL DEFAULT false,
    "corrected_at" TIMESTAMPTZ(6),
    "corrected_by_user_id" UUID,
    "corrected_by_name" VARCHAR(100),
    "removed_at" TIMESTAMPTZ(6),
    "removed_by_user_id" UUID,
    "removed_by_name" VARCHAR(100),
    "remove_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "time_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "time_entries_repair_ticket_id_started_at_idx" ON "time_entries"("repair_ticket_id", "started_at");

-- CreateIndex
CREATE INDEX "time_entries_mechanic_id_started_at_idx" ON "time_entries"("mechanic_id", "started_at");

-- AddForeignKey
ALTER TABLE "time_entries" ADD CONSTRAINT "time_entries_repair_ticket_id_fkey" FOREIGN KEY ("repair_ticket_id") REFERENCES "repair_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "time_entries" ADD CONSTRAINT "time_entries_mechanic_id_fkey" FOREIGN KEY ("mechanic_id") REFERENCES "mechanics"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Spec 0039, AC-2: one running clock per person. Prisma can't describe a partial index or a check.
CREATE UNIQUE INDEX "time_entries_one_running" ON "time_entries"("mechanic_id")
  WHERE "ended_at" IS NULL AND "removed_at" IS NULL;

ALTER TABLE "time_entries" ADD CONSTRAINT "time_entries_end_after_start"
  CHECK ("ended_at" > "started_at");
