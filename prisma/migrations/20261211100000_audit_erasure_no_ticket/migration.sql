-- The erasure exception compared repair_ticket_id with "=", which is never true for two nulls. Rows
-- about no ticket (report exports, home garage changes, referral rejections) refused the erasure,
-- and the directory sync stopped at that change. Everything else is as in 20261115000000.

CREATE OR REPLACE FUNCTION audit_logs_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND current_setting('vrms.erasure', true) = 'on'
     AND NEW."id" = OLD."id"
     AND NEW."repair_ticket_id" IS NOT DISTINCT FROM OLD."repair_ticket_id"
     AND NEW."actor_user_id" IS NOT DISTINCT FROM OLD."actor_user_id"
     AND NEW."actor_role" IS NOT DISTINCT FROM OLD."actor_role"
     AND NEW."action" = OLD."action"
     AND NEW."note" IS NOT DISTINCT FROM OLD."note"
     AND NEW."created_at" = OLD."created_at"
     AND (NEW."actor_name" IS NOT DISTINCT FROM OLD."actor_name" OR NEW."actor_name" = 'Deleted user')
     AND (NEW."actor_email" IS NOT DISTINCT FROM OLD."actor_email" OR NEW."actor_email" IS NULL)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'audit_logs is append only';
END $$;
