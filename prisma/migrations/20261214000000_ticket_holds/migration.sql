-- Spec 0049: On hold for parts. Hold rows and their parts, a HOLD due date source, fixed codes on
-- lookup values, and the hold_reason list.

-- CreateEnum
CREATE TYPE "HoldDecision" AS ENUM ('PENDING', 'CONFIRMED', 'REJECTED');

-- CreateEnum
CREATE TYPE "HoldEndCause" AS ENUM ('RESUMED', 'REJECTED', 'OUTSOURCED', 'CANCELLED', 'OVERRIDE');

-- AlterEnum
ALTER TYPE "DueAtSource" ADD VALUE 'HOLD';

-- AlterTable
ALTER TABLE "lookup_values" ADD COLUMN     "code" VARCHAR(20);

-- CreateTable
CREATE TABLE "ticket_holds" (
    "id" UUID NOT NULL,
    "repair_ticket_id" UUID NOT NULL,
    "reason_id" UUID NOT NULL,
    "reason_name" VARCHAR(100) NOT NULL,
    "note" TEXT,
    "expected_at" TIMESTAMPTZ(6) NOT NULL,
    "decision" "HoldDecision" NOT NULL DEFAULT 'PENDING',
    "requested_by_user_id" UUID NOT NULL,
    "requested_by_name" VARCHAR(100) NOT NULL,
    "decided_by_user_id" UUID,
    "decided_by_name" VARCHAR(100),
    "decided_at" TIMESTAMPTZ(6),
    "decision_reason" TEXT,
    "started_at" TIMESTAMPTZ(6) NOT NULL,
    "ended_at" TIMESTAMPTZ(6),
    "end_cause" "HoldEndCause",
    "ended_by_user_id" UUID,
    "ended_by_name" VARCHAR(100),
    "due_at_before" TIMESTAMPTZ(6),
    "due_source_before" "DueAtSource",
    "due_at_restored" TIMESTAMPTZ(6),
    "work_left_minutes" INTEGER NOT NULL DEFAULT 0,
    "parts_late_notified_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ticket_holds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_hold_parts" (
    "id" UUID NOT NULL,
    "hold_id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "supplier" VARCHAR(100),
    "repair_part_id" UUID,
    "added_at" TIMESTAMPTZ(6),
    "dismissed_at" TIMESTAMPTZ(6),

    CONSTRAINT "ticket_hold_parts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ticket_holds_repair_ticket_id_started_at_idx" ON "ticket_holds"("repair_ticket_id", "started_at");

-- CreateIndex
CREATE INDEX "ticket_holds_decision_ended_at_idx" ON "ticket_holds"("decision", "ended_at");

-- CreateIndex
CREATE INDEX "ticket_hold_parts_hold_id_idx" ON "ticket_hold_parts"("hold_id");

-- CreateIndex
CREATE UNIQUE INDEX "lookup_values_list_code_key" ON "lookup_values"("list", "code");

-- AddForeignKey
ALTER TABLE "ticket_holds" ADD CONSTRAINT "ticket_holds_repair_ticket_id_fkey" FOREIGN KEY ("repair_ticket_id") REFERENCES "repair_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_holds" ADD CONSTRAINT "ticket_holds_reason_id_fkey" FOREIGN KEY ("reason_id") REFERENCES "lookup_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_hold_parts" ADD CONSTRAINT "ticket_hold_parts_hold_id_fkey" FOREIGN KEY ("hold_id") REFERENCES "ticket_holds"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- AC-3: at most one open hold per ticket. Prisma can't describe a partial index, so it lives only
-- here; src/shared/triggers.spec.ts fails if a later migration drops it.
CREATE UNIQUE INDEX "ticket_holds_one_open" ON "ticket_holds" ("repair_ticket_id") WHERE "ended_at" IS NULL;

-- AC-1: the hold reasons, in order. The rules read code, never the name.
INSERT INTO "lookup_values" ("id", "list", "name", "name_key", "code", "is_active", "sort_order", "updated_at") VALUES
    (gen_random_uuid(), 'hold_reason', 'Waiting for parts', 'waiting for parts', 'parts', true, 10, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'hold_reason', 'Waiting for approval', 'waiting for approval', 'approval', true, 20, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'hold_reason', 'Waiting for a tool or equipment', 'waiting for a tool or equipment', 'tool', true, 30, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'hold_reason', 'Other', 'other', 'other', true, 40, CURRENT_TIMESTAMP)
ON CONFLICT ("list", "name_key") DO NOTHING;
