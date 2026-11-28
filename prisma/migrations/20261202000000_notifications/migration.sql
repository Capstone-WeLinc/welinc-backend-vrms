-- VRMS spec 0031: in app notifications. The bell's items, each person's Bell and Email choices,
-- the two timed alert markers on a ticket, and the email kind in the spec 0029 outbox.

-- The outbox carries notification email too (AC-22). Nothing below uses the new values, so
-- adding them inside the migration's transaction is safe.
ALTER TYPE "DeliveryTarget" ADD VALUE 'EMAIL';
ALTER TYPE "DeliveryKind" ADD VALUE 'NOTIFICATION_EMAIL';

-- AC-4: the dueAt value each timed alert was sent for.
ALTER TABLE "repair_tickets" ADD COLUMN "due_soon_alerted_for" TIMESTAMPTZ(6),
ADD COLUMN "overdue_alerted_for" TIMESTAMPTZ(6);

CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "recipient_user_id" UUID NOT NULL,
    "type" VARCHAR(50) NOT NULL,
    "category" VARCHAR(30) NOT NULL,
    "severity" VARCHAR(10) NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "message" VARCHAR(300) NOT NULL,
    "data" JSONB NOT NULL,
    "actor_user_id" UUID,
    "actor_name" VARCHAR(100),
    "target_type" VARCHAR(30),
    "target_id" UUID,
    "repair_ticket_id" UUID,
    "in_app" BOOLEAN NOT NULL,
    "read_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "notification_preferences" (
    "auth_user_id" UUID NOT NULL,
    "type" VARCHAR(50) NOT NULL,
    "in_app" BOOLEAN,
    "email" BOOLEAN,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("auth_user_id","type")
);

CREATE INDEX "notifications_recipient_user_id_created_at_id_idx" ON "notifications"("recipient_user_id", "created_at" DESC, "id" DESC);
CREATE INDEX "notifications_created_at_idx" ON "notifications"("created_at");
CREATE INDEX "notifications_repair_ticket_id_recipient_user_id_idx" ON "notifications"("repair_ticket_id", "recipient_user_id");

-- The counts read only unread bell rows (spec 0031 data model). Prisma can't describe a partial
-- index, so it lives here only.
CREATE INDEX "notifications_unread_idx" ON "notifications"("recipient_user_id") WHERE "read_at" IS NULL AND "in_app";

ALTER TABLE "notifications" ADD CONSTRAINT "notifications_repair_ticket_id_fkey" FOREIGN KEY ("repair_ticket_id") REFERENCES "repair_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AC-4: tickets already Due soon or overdue when this ships count as alerted, so the job's first
-- run alerts only tickets that cross a line afterwards. Same window as dueSoonAt() in
-- due-dates.ts: the smaller of tickets.due_soon_hours (default 24) and half the ticket's time.
WITH s AS (
  SELECT COALESCE(
    (SELECT ("value" #>> '{}')::numeric FROM "app_settings" WHERE "key" = 'tickets.due_soon_hours'),
    24
  ) AS hours
)
UPDATE "repair_tickets" AS t
SET "due_soon_alerted_for" = t."due_at",
    "overdue_alerted_for" = CASE WHEN t."due_at" <= now() THEN t."due_at" END
FROM s
WHERE t."due_at" IS NOT NULL
  AND t."repair_status" NOT IN ('CLOSED', 'CANCELLED')
  AND now() >= t."due_at" - LEAST(
    s.hours * interval '1 hour',
    GREATEST((t."due_at" - t."created_at") / 2, interval '0')
  );
