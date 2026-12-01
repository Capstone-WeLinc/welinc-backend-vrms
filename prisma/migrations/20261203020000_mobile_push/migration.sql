-- VRMS spec 0035: phone push. Push devices, one row per push sent (for Expo's receipts), the
-- person's Push choice per type, and the PUSH delivery target and kind.
-- AlterEnum
ALTER TYPE "DeliveryTarget" ADD VALUE 'PUSH';

-- AlterEnum
ALTER TYPE "DeliveryKind" ADD VALUE 'NOTIFICATION_PUSH';

-- AlterTable
ALTER TABLE "notification_preferences" ADD COLUMN     "push" BOOLEAN;

-- CreateTable
CREATE TABLE "push_devices" (
    "id" UUID NOT NULL,
    "auth_user_id" UUID NOT NULL,
    "expo_token" VARCHAR(255) NOT NULL,
    "platform" VARCHAR(10) NOT NULL,
    "app_version" VARCHAR(30),
    "device_name" VARCHAR(100),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disabled_at" TIMESTAMPTZ(6),
    "disabled_reason" VARCHAR(50),

    CONSTRAINT "push_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_sends" (
    "id" UUID NOT NULL,
    "delivery_id" UUID NOT NULL,
    "push_device_id" UUID NOT NULL,
    "expo_ticket_id" VARCHAR(100),
    "status" VARCHAR(20) NOT NULL,
    "error" VARCHAR(100),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checked_at" TIMESTAMPTZ(6),

    CONSTRAINT "push_sends_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "push_devices_expo_token_key" ON "push_devices"("expo_token");

-- CreateIndex
CREATE INDEX "push_devices_auth_user_id_idx" ON "push_devices"("auth_user_id");

-- CreateIndex
CREATE INDEX "push_sends_status_created_at_idx" ON "push_sends"("status", "created_at");

-- CreateIndex
CREATE INDEX "push_sends_delivery_id_idx" ON "push_sends"("delivery_id");

-- AddForeignKey
ALTER TABLE "push_sends" ADD CONSTRAINT "push_sends_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_sends" ADD CONSTRAINT "push_sends_push_device_id_fkey" FOREIGN KEY ("push_device_id") REFERENCES "push_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

