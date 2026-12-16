-- Spec 0052: referral details and photos. A referral keeps the inspection or fuel details VMMS
-- sends (referrals.details) and how many photos it listed; referral_photos holds VRMS's own copy
-- of each photo, and an attachment may point at one (a VMMS photo on the ticket).
-- CreateEnum
CREATE TYPE "ReferralPhotoState" AS ENUM ('PENDING', 'COPIED', 'SKIPPED', 'FAILED');

-- AlterTable
ALTER TABLE "attachments" ADD COLUMN     "referral_photo_id" UUID;

-- AlterTable
ALTER TABLE "referrals" ADD COLUMN     "details" JSONB,
ADD COLUMN     "photos_sent" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "referral_photos" (
    "id" UUID NOT NULL,
    "referral_id" UUID NOT NULL,
    "vmms_photo_id" UUID NOT NULL,
    "checklist_item_id" UUID NOT NULL,
    "checklist_label" VARCHAR(200) NOT NULL,
    "file_name" VARCHAR(255) NOT NULL,
    "position" INTEGER NOT NULL,
    "state" "ReferralPhotoState" NOT NULL DEFAULT 'PENDING',
    "reason" VARCHAR(100),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "first_attempt_at" TIMESTAMPTZ(6),
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease_until" TIMESTAMPTZ(6),
    "last_status_code" INTEGER,
    "last_error" VARCHAR(500),
    "storage_key" VARCHAR(300),
    "thumbnail_key" VARCHAR(300),
    "mime_type" VARCHAR(100),
    "size_bytes" INTEGER,
    "width" INTEGER,
    "height" INTEGER,
    "sha256" CHAR(64),
    "copied_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_photos_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "referral_photos_storage_key_key" ON "referral_photos"("storage_key");

-- CreateIndex
CREATE INDEX "referral_photos_state_next_attempt_at_idx" ON "referral_photos"("state", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "referral_photos_referral_id_vmms_photo_id_key" ON "referral_photos"("referral_id", "vmms_photo_id");

-- CreateIndex
CREATE UNIQUE INDEX "attachments_referral_photo_id_key" ON "attachments"("referral_photo_id");

-- AddForeignKey
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_referral_photo_id_fkey" FOREIGN KEY ("referral_photo_id") REFERENCES "referral_photos"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_photos" ADD CONSTRAINT "referral_photos_referral_id_fkey" FOREIGN KEY ("referral_id") REFERENCES "referrals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

