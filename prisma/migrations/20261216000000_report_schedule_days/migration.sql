-- QA Dec 2026 (Samuel): a report schedule's own days and send time. Existing rows keep today's
-- behavior: no days (every day, or Mondays), no day of the month (the 1st) and no time (the
-- reports.subscription_hour setting). Prisma lists can't be null, so "no days" is an empty array.
ALTER TABLE "report_subscriptions"
  ADD COLUMN "days_of_week" SMALLINT[] NOT NULL DEFAULT '{}',
  ADD COLUMN "day_of_month" SMALLINT,
  ADD COLUMN "send_minute" SMALLINT;

ALTER TABLE "report_subscriptions"
  ADD CONSTRAINT "report_subscriptions_days_of_week_check"
    CHECK ("days_of_week" <@ ARRAY[0, 1, 2, 3, 4, 5, 6]::SMALLINT[]),
  ADD CONSTRAINT "report_subscriptions_day_of_month_check"
    CHECK ("day_of_month" IS NULL OR "day_of_month" BETWEEN 1 AND 28 OR "day_of_month" = -1),
  ADD CONSTRAINT "report_subscriptions_send_minute_check"
    CHECK ("send_minute" IS NULL OR "send_minute" BETWEEN 0 AND 1439);
