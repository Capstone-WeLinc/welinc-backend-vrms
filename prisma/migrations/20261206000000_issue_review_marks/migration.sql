-- Spec 0035 child 0002: the verifier's saved check of each issue
CREATE TYPE "IssueReviewMark" AS ENUM ('GOOD', 'NOT_FIXED');

ALTER TABLE "repair_issues"
  ADD COLUMN "review_mark" "IssueReviewMark",
  ADD COLUMN "review_note" VARCHAR(500),
  ADD COLUMN "reviewed_by_user_id" UUID,
  ADD COLUMN "reviewed_by_name" VARCHAR(100),
  ADD COLUMN "reviewed_at" TIMESTAMPTZ(6);
