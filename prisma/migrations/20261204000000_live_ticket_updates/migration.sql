-- Spec 0037: live ticket updates.

-- AC-14: one row per person per ticket, the time they last looked. No foreign key on the person:
-- people live in welinc-auth.
CREATE TABLE "ticket_views" (
    "user_id" UUID NOT NULL,
    "repair_ticket_id" UUID NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ticket_views_pkey" PRIMARY KEY ("user_id","repair_ticket_id")
);

CREATE INDEX "ticket_views_repair_ticket_id_idx" ON "ticket_views"("repair_ticket_id");

ALTER TABLE "ticket_views" ADD CONSTRAINT "ticket_views_repair_ticket_id_fkey" FOREIGN KEY ("repair_ticket_id") REFERENCES "repair_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AC-1, AC-2: one statement level trigger, so the signal goes out once per statement and only when
-- the transaction commits. Prisma can't describe a trigger and never drops one; the drift guard in
-- src/shared/triggers.spec.ts fails if a later migration drops it. Ids only, never ticket data.
CREATE FUNCTION audit_logs_ticket_signal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ids text[];
BEGIN
  SELECT array_agg(DISTINCT repair_ticket_id::text) INTO ids
    FROM new_rows WHERE repair_ticket_id IS NOT NULL;
  IF ids IS NULL THEN RETURN NULL; END IF;
  IF array_length(ids, 1) > 100 THEN
    PERFORM pg_notify('vrms_notifications', '{"k":"ticket","all":true}');
  ELSE
    PERFORM pg_notify('vrms_notifications', json_build_object('k', 'ticket', 't', ids)::text);
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER audit_logs_ticket_signal
  AFTER INSERT ON audit_logs
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_ticket_signal();
