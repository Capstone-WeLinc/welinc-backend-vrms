-- CreateEnum
CREATE TYPE "ReferralSource" AS ENUM ('INSPECTION', 'FUEL_ANOMALY');

-- CreateEnum
CREATE TYPE "CloseOutcome" AS ENUM ('REPAIRED', 'BEYOND_REPAIR');

-- CreateEnum
CREATE TYPE "RetirementStatus" AS ENUM ('WAITING', 'APPROVED', 'DECLINED');

-- CreateEnum
CREATE TYPE "RegisterRequestStatus" AS ENUM ('WAITING', 'READY');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "DeliveryKind" ADD VALUE 'RETIREMENT_REQUEST';
ALTER TYPE "DeliveryKind" ADD VALUE 'REPEAT_REPAIR';
ALTER TYPE "DeliveryKind" ADD VALUE 'REGISTER_REQUEST';

-- AlterTable
ALTER TABLE "repair_tickets" ADD COLUMN     "close_outcome" "CloseOutcome" NOT NULL DEFAULT 'REPAIRED',
ADD COLUMN     "closing_odometer" INTEGER,
ADD COLUMN     "is_repeat_repair" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "previous_ticket_id" UUID;

-- AlterTable
ALTER TABLE "referrals" ADD COLUMN     "fuel_transaction_id" UUID,
ADD COLUMN     "source" "ReferralSource" NOT NULL DEFAULT 'INSPECTION',
ALTER COLUMN "maintenance_schedule_id" DROP NOT NULL,
ALTER COLUMN "work_order_number" DROP NOT NULL;

-- AlterTable
ALTER TABLE "deliveries" ADD COLUMN     "register_request_id" UUID,
ADD COLUMN     "retirement_request_id" UUID,
ADD COLUMN     "waits_for_id" UUID;

-- CreateTable
CREATE TABLE "retirement_requests" (
    "id" UUID NOT NULL,
    "repair_ticket_id" UUID NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "estimated_repair_cost" DECIMAL(10,2),
    "status" "RetirementStatus" NOT NULL DEFAULT 'WAITING',
    "requested_by_user_id" UUID,
    "requested_by_name" VARCHAR(100),
    "decision_reason" TEXT,
    "decided_at" TIMESTAMPTZ(6),
    "decision_event_id" UUID,
    "received_payload_hash" CHAR(64),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "retirement_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repeat_alerts" (
    "id" UUID NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "repair_ticket_ids" UUID[],
    "window_start" TIMESTAMPTZ(6) NOT NULL,
    "sent_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repeat_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "register_requests" (
    "id" UUID NOT NULL,
    "plate_number" VARCHAR(20) NOT NULL,
    "model" VARCHAR(100) NOT NULL,
    "garage_id" UUID,
    "note" TEXT,
    "requested_by_user_id" UUID NOT NULL,
    "requested_by_name" VARCHAR(100) NOT NULL,
    "status" "RegisterRequestStatus" NOT NULL DEFAULT 'WAITING',
    "vehicle_id" UUID,
    "ready_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "register_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "retirement_requests_repair_ticket_id_key" ON "retirement_requests"("repair_ticket_id");

-- CreateIndex
CREATE UNIQUE INDEX "retirement_requests_decision_event_id_key" ON "retirement_requests"("decision_event_id");

-- CreateIndex
CREATE INDEX "retirement_requests_vehicle_id_status_idx" ON "retirement_requests"("vehicle_id", "status");

-- CreateIndex
CREATE INDEX "repeat_alerts_vehicle_id_category_id_sent_at_idx" ON "repeat_alerts"("vehicle_id", "category_id", "sent_at");

-- CreateIndex
CREATE UNIQUE INDEX "repeat_alerts_vehicle_id_category_id_window_start_key" ON "repeat_alerts"("vehicle_id", "category_id", "window_start");

-- CreateIndex
CREATE INDEX "register_requests_status_created_at_idx" ON "register_requests"("status", "created_at");

-- CreateIndex
CREATE INDEX "deliveries_waits_for_id_idx" ON "deliveries"("waits_for_id");

-- AddForeignKey
ALTER TABLE "repair_tickets" ADD CONSTRAINT "repair_tickets_previous_ticket_id_fkey" FOREIGN KEY ("previous_ticket_id") REFERENCES "repair_tickets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_retirement_request_id_fkey" FOREIGN KEY ("retirement_request_id") REFERENCES "retirement_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_register_request_id_fkey" FOREIGN KEY ("register_request_id") REFERENCES "register_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_waits_for_id_fkey" FOREIGN KEY ("waits_for_id") REFERENCES "deliveries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "retirement_requests" ADD CONSTRAINT "retirement_requests_repair_ticket_id_fkey" FOREIGN KEY ("repair_ticket_id") REFERENCES "repair_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "retirement_requests" ADD CONSTRAINT "retirement_requests_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repeat_alerts" ADD CONSTRAINT "repeat_alerts_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repeat_alerts" ADD CONSTRAINT "repeat_alerts_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "issue_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "register_requests" ADD CONSTRAINT "register_requests_garage_id_fkey" FOREIGN KEY ("garage_id") REFERENCES "garages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "register_requests" ADD CONSTRAINT "register_requests_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Spec 0029 (child 0005), AC-30: an inspection referral names its schedule and work order, a fuel
-- anomaly referral names its fuel transaction and no schedule
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_source_links_check" CHECK (
  ("source" = 'INSPECTION' AND "maintenance_schedule_id" IS NOT NULL AND "work_order_number" IS NOT NULL)
  OR ("source" = 'FUEL_ANOMALY' AND "fuel_transaction_id" IS NOT NULL AND "maintenance_schedule_id" IS NULL)
);

-- AC-32: one waiting register request per plate, case insensitive
CREATE UNIQUE INDEX "register_requests_waiting_plate_key" ON "register_requests" (lower("plate_number")) WHERE "status" = 'WAITING';

-- AC-31: a closing reading is never below the opening one
ALTER TABLE "repair_tickets" ADD CONSTRAINT "repair_tickets_closing_odometer_check" CHECK ("closing_odometer" IS NULL OR "closing_odometer" >= "odometer");
