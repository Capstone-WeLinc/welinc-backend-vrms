-- Spec 0034: transfer requests, a mechanic's request to hand off a ticket.


-- CreateEnum
CREATE TYPE "TransferStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateTable
CREATE TABLE "transfer_requests" (
    "id" UUID NOT NULL,
    "repair_ticket_id" UUID NOT NULL,
    "mechanic_id" UUID NOT NULL,
    "requested_by_user_id" UUID NOT NULL,
    "requested_by_name" VARCHAR(100) NOT NULL,
    "reason_id" UUID NOT NULL,
    "note" TEXT,
    "suggested_mechanic_id" UUID,
    "status" "TransferStatus" NOT NULL DEFAULT 'PENDING',
    "decided_by_user_id" UUID,
    "decided_by_name" VARCHAR(100),
    "decision_reason" TEXT,
    "cancel_cause" VARCHAR(20),
    "replacement_mechanic_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" TIMESTAMPTZ(6),

    CONSTRAINT "transfer_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "transfer_requests_status_created_at_idx" ON "transfer_requests"("status", "created_at");

-- CreateIndex
CREATE INDEX "transfer_requests_repair_ticket_id_created_at_idx" ON "transfer_requests"("repair_ticket_id", "created_at");

-- AddForeignKey
ALTER TABLE "transfer_requests" ADD CONSTRAINT "transfer_requests_repair_ticket_id_fkey" FOREIGN KEY ("repair_ticket_id") REFERENCES "repair_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_requests" ADD CONSTRAINT "transfer_requests_mechanic_id_fkey" FOREIGN KEY ("mechanic_id") REFERENCES "mechanics"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_requests" ADD CONSTRAINT "transfer_requests_reason_id_fkey" FOREIGN KEY ("reason_id") REFERENCES "lookup_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_requests" ADD CONSTRAINT "transfer_requests_suggested_mechanic_id_fkey" FOREIGN KEY ("suggested_mechanic_id") REFERENCES "mechanics"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_requests" ADD CONSTRAINT "transfer_requests_replacement_mechanic_id_fkey" FOREIGN KEY ("replacement_mechanic_id") REFERENCES "mechanics"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- AC-3: at most one waiting request per ticket. Prisma can't describe a partial index, so it lives
-- here only; src/shared/partial-indexes.spec.ts fails when a later migration drops it.
CREATE UNIQUE INDEX "transfer_requests_one_pending" ON "transfer_requests"("repair_ticket_id") WHERE "status" = 'PENDING';

-- AC-2: the transfer_reason lookup list, created here so every environment has it without a reseed.
-- Settings, Lookup lists can rename, add or deactivate values; "other" makes the note required.
INSERT INTO "lookup_values" ("id", "list", "name", "name_key", "is_active", "sort_order", "updated_at") VALUES
    (gen_random_uuid(), 'transfer_reason', 'Leave or off shift', 'leave or off shift', true, 1, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'transfer_reason', 'Needs other skills or tools', 'needs other skills or tools', true, 2, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'transfer_reason', 'Too much work', 'too much work', true, 3, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'transfer_reason', 'Health or safety', 'health or safety', true, 4, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'transfer_reason', 'Other', 'other', true, 5, CURRENT_TIMESTAMP)
ON CONFLICT ("list", "name_key") DO NOTHING;
