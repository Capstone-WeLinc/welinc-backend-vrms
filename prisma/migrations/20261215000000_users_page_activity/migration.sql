-- Spec 0050, AC-27: last active in VRMS and when the account's state last changed. No backfill.
ALTER TABLE "vrms_people" ADD COLUMN "last_active_at" TIMESTAMPTZ(3),
ADD COLUMN "status_changed_at" TIMESTAMPTZ(6);
