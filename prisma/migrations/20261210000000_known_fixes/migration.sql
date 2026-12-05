-- CreateEnum
CREATE TYPE "OfferSource" AS ENUM ('WORD_SEARCH', 'AI');

-- CreateEnum
CREATE TYPE "OfferSurface" AS ENUM ('TICKET_PANEL', 'REPAIR_FORM', 'PHONE', 'AI_SUGGESTION', 'AI_TYPING');

-- CreateEnum
CREATE TYPE "OfferOutcome" AS ENUM ('PENDING', 'PICKED', 'SKIPPED', 'VOID');

-- CreateEnum
CREATE TYPE "FeedbackKind" AS ENUM ('NOT_FOLLOWED', 'FLAG');

-- CreateEnum
CREATE TYPE "FixFeedbackReason" AS ENUM ('WRONG_PROBLEM', 'STEPS_DIDNT_FIT', 'STEP_MISSING', 'WRONG_PARTS', 'TOO_VAGUE', 'OUT_OF_DATE', 'UNSAFE', 'OTHER');

-- CreateEnum
CREATE TYPE "TicketChangeDecision" AS ENUM ('ADDED_TO_DRAFT', 'IGNORED');

-- AlterTable
ALTER TABLE "knowledge_entries" ADD COLUMN     "component_id" UUID,
ADD COLUMN     "last_reviewed_at" TIMESTAMPTZ(6),
ADD COLUMN     "review_by" TIMESTAMPTZ(6),
ADD COLUMN     "search_vector" tsvector,
ADD COLUMN     "version" INTEGER;

-- AlterTable
ALTER TABLE "knowledge_entry_parts" ADD COLUMN     "estimated_unit_cost" DECIMAL(10,2),
ADD COLUMN     "part_number" VARCHAR(60),
ADD COLUMN     "quantity" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "repair_issue_steps" ADD COLUMN     "original_text" VARCHAR(500);

-- AlterTable
ALTER TABLE "repair_issues" ADD COLUMN     "first_returned_at" TIMESTAMPTZ(6),
ADD COLUMN     "knowledge_version" INTEGER,
ADD COLUMN     "repeat_match" DOUBLE PRECISION,
ADD COLUMN     "repeat_of_issue_id" UUID;

-- AlterTable
ALTER TABLE "repair_parts" ADD COLUMN     "knowledge_entry_part_id" UUID;

-- CreateTable
CREATE TABLE "knowledge_components" (
    "id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "name" VARCHAR(50) NOT NULL,
    "name_key" VARCHAR(50) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "knowledge_components_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "knowledge_entry_truck_models" (
    "entry_id" UUID NOT NULL,
    "make_key" VARCHAR(100) NOT NULL,
    "model_key" VARCHAR(100) NOT NULL,
    "label" VARCHAR(201) NOT NULL,

    CONSTRAINT "knowledge_entry_truck_models_pkey" PRIMARY KEY ("entry_id","make_key","model_key")
);

-- CreateTable
CREATE TABLE "knowledge_entry_trucks" (
    "entry_id" UUID NOT NULL,
    "vehicle_id" UUID NOT NULL,

    CONSTRAINT "knowledge_entry_trucks_pkey" PRIMARY KEY ("entry_id","vehicle_id")
);

-- CreateTable
CREATE TABLE "knowledge_entry_versions" (
    "id" UUID NOT NULL,
    "entry_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "content" JSONB NOT NULL,
    "note" VARCHAR(300),
    "published_by_id" UUID,
    "published_by_name" VARCHAR(100),
    "published_by_email" VARCHAR(255) NOT NULL,
    "published_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "knowledge_entry_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "knowledge_entry_drafts" (
    "entry_id" UUID NOT NULL,
    "base_version" INTEGER NOT NULL,
    "content" JSONB NOT NULL,
    "highlight_step" INTEGER,
    "updated_by_name" VARCHAR(100),
    "updated_by_email" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "knowledge_entry_drafts_pkey" PRIMARY KEY ("entry_id")
);

-- CreateTable
CREATE TABLE "knowledge_offers" (
    "id" UUID NOT NULL,
    "repair_issue_id" UUID NOT NULL,
    "entry_id" UUID NOT NULL,
    "entry_version" INTEGER,
    "source" "OfferSource" NOT NULL,
    "surface" "OfferSurface" NOT NULL,
    "rank" INTEGER NOT NULL,
    "outcome" "OfferOutcome" NOT NULL DEFAULT 'PENDING',
    "shown_by_id" UUID,
    "shown_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(3),

    CONSTRAINT "knowledge_offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "knowledge_feedback" (
    "id" UUID NOT NULL,
    "entry_id" UUID NOT NULL,
    "entry_version" INTEGER NOT NULL,
    "repair_issue_id" UUID,
    "kind" "FeedbackKind" NOT NULL,
    "reason" "FixFeedbackReason" NOT NULL,
    "note" VARCHAR(300),
    "created_by_id" UUID NOT NULL,
    "created_by_name" VARCHAR(100),
    "created_by_email" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "handled_at" TIMESTAMPTZ(3),
    "handled_by_id" UUID,
    "handled_by_name" VARCHAR(100),
    "handled_note" VARCHAR(300),

    CONSTRAINT "knowledge_feedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "knowledge_ticket_change_decisions" (
    "id" UUID NOT NULL,
    "entry_id" UUID NOT NULL,
    "text_key" CHAR(64) NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "label" VARCHAR(400) NOT NULL,
    "decision" "TicketChangeDecision" NOT NULL,
    "decided_by_name" VARCHAR(100),
    "decided_by_email" VARCHAR(255) NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "knowledge_ticket_change_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "knowledge_synonym_groups" (
    "id" UUID NOT NULL,
    "words" TEXT[],
    "created_by_email" VARCHAR(255) NOT NULL,
    "updated_by_email" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "knowledge_synonym_groups_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "knowledge_components_category_id_name_key_key" ON "knowledge_components"("category_id", "name_key");

-- CreateIndex
CREATE INDEX "knowledge_entry_truck_models_make_key_model_key_idx" ON "knowledge_entry_truck_models"("make_key", "model_key");

-- CreateIndex
CREATE INDEX "knowledge_entry_trucks_vehicle_id_idx" ON "knowledge_entry_trucks"("vehicle_id");

-- CreateIndex
CREATE UNIQUE INDEX "knowledge_entry_versions_entry_id_number_key" ON "knowledge_entry_versions"("entry_id", "number");

-- CreateIndex
CREATE INDEX "knowledge_offers_entry_id_outcome_resolved_at_idx" ON "knowledge_offers"("entry_id", "outcome", "resolved_at");

-- CreateIndex
CREATE UNIQUE INDEX "knowledge_offers_repair_issue_id_entry_id_key" ON "knowledge_offers"("repair_issue_id", "entry_id");

-- CreateIndex
CREATE INDEX "knowledge_feedback_entry_id_handled_at_idx" ON "knowledge_feedback"("entry_id", "handled_at");

-- CreateIndex
CREATE INDEX "knowledge_feedback_repair_issue_id_idx" ON "knowledge_feedback"("repair_issue_id");

-- CreateIndex
CREATE UNIQUE INDEX "knowledge_ticket_change_decisions_entry_id_kind_text_key_key" ON "knowledge_ticket_change_decisions"("entry_id", "kind", "text_key");

-- CreateIndex
CREATE INDEX "knowledge_entries_search_vector_idx" ON "knowledge_entries" USING GIN ("search_vector");

-- CreateIndex
CREATE INDEX "repair_issues_repeat_of_issue_id_idx" ON "repair_issues"("repeat_of_issue_id");

-- CreateIndex
CREATE INDEX "repair_parts_knowledge_entry_part_id_idx" ON "repair_parts"("knowledge_entry_part_id");

-- AddForeignKey
ALTER TABLE "repair_issues" ADD CONSTRAINT "repair_issues_repeat_of_issue_id_fkey" FOREIGN KEY ("repeat_of_issue_id") REFERENCES "repair_issues"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repair_parts" ADD CONSTRAINT "repair_parts_knowledge_entry_part_id_fkey" FOREIGN KEY ("knowledge_entry_part_id") REFERENCES "knowledge_entry_parts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_entries" ADD CONSTRAINT "knowledge_entries_component_id_fkey" FOREIGN KEY ("component_id") REFERENCES "knowledge_components"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_components" ADD CONSTRAINT "knowledge_components_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "issue_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_entry_truck_models" ADD CONSTRAINT "knowledge_entry_truck_models_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "knowledge_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_entry_trucks" ADD CONSTRAINT "knowledge_entry_trucks_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "knowledge_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_entry_trucks" ADD CONSTRAINT "knowledge_entry_trucks_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_entry_versions" ADD CONSTRAINT "knowledge_entry_versions_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "knowledge_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_entry_drafts" ADD CONSTRAINT "knowledge_entry_drafts_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "knowledge_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_offers" ADD CONSTRAINT "knowledge_offers_repair_issue_id_fkey" FOREIGN KEY ("repair_issue_id") REFERENCES "repair_issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_offers" ADD CONSTRAINT "knowledge_offers_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "knowledge_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_feedback" ADD CONSTRAINT "knowledge_feedback_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "knowledge_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_feedback" ADD CONSTRAINT "knowledge_feedback_repair_issue_id_fkey" FOREIGN KEY ("repair_issue_id") REFERENCES "repair_issues"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_ticket_change_decisions" ADD CONSTRAINT "knowledge_ticket_change_decisions_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "knowledge_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Partial unique indexes (Prisma cannot declare them): one open "not followed" per issue, and one
-- open flag per person per fix. A handled row stays, and a new tap makes a new one.
CREATE UNIQUE INDEX "knowledge_feedback_open_not_followed_key"
    ON "knowledge_feedback"("repair_issue_id")
    WHERE "kind" = 'NOT_FOLLOWED' AND "handled_at" IS NULL;
CREATE UNIQUE INDEX "knowledge_feedback_open_flag_key"
    ON "knowledge_feedback"("entry_id", "created_by_id")
    WHERE "kind" = 'FLAG' AND "handled_at" IS NULL;

-- AC-10: the one definition of a fix's search words, used here, by the service and by the seed.
-- Each text goes in twice: 'english' stems it, 'simple' keeps Taglish words whole.
CREATE FUNCTION knowledge_search_vector(p_entry uuid) RETURNS tsvector
LANGUAGE sql STABLE AS $$
    SELECT setweight(to_tsvector('english', t.a) || to_tsvector('simple', t.a), 'A')
        || setweight(to_tsvector('english', t.b) || to_tsvector('simple', t.b), 'B')
        || setweight(to_tsvector('english', t.c) || to_tsvector('simple', t.c), 'C')
    FROM (
        SELECT e.name AS a,
               e.symptoms AS b,
               concat_ws(' ',
                   (SELECT string_agg(s.text, ' ' ORDER BY s.position)
                      FROM knowledge_entry_steps s WHERE s.entry_id = e.id),
                   (SELECT string_agg(concat_ws(' ', p.name, p.part_number), ' ' ORDER BY p.position)
                      FROM knowledge_entry_parts p WHERE p.entry_id = e.id),
                   k.name,
                   c.name) AS c
          FROM knowledge_entries e
          JOIN issue_categories c ON c.id = e.category_id
          LEFT JOIN knowledge_components k ON k.id = e.component_id
         WHERE e.id = p_entry
    ) t
$$;

-- AC-3 backfill

-- Every published fix becomes version 1, with its review date 6 months (the setting's default)
-- after its last change. A never published fix keeps a null version.
UPDATE "knowledge_entries"
   SET "version" = 1, "review_by" = "updated_at" + interval '6 months'
 WHERE "status" <> 'DRAFT';

INSERT INTO "knowledge_entry_versions"
    ("id", "entry_id", "number", "content", "note", "published_by_email", "published_at")
SELECT gen_random_uuid(), e.id, 1,
       jsonb_build_object(
           'name', e.name,
           'categoryId', e.category_id,
           'componentId', NULL,
           'suggestedPriority', e.suggested_priority,
           'estimatedHours', e.estimated_hours,
           'safetyNotes', e.safety_notes,
           'symptoms', e.symptoms,
           'descriptionTemplate', e.description_template,
           'steps', COALESCE((SELECT jsonb_agg(s.text ORDER BY s.position)
                                FROM knowledge_entry_steps s WHERE s.entry_id = e.id), '[]'::jsonb),
           'parts', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                                   'id', p.id, 'name', p.name, 'quantity', p.quantity,
                                   'partNumber', NULL, 'estimatedUnitCost', NULL) ORDER BY p.position)
                                FROM knowledge_entry_parts p WHERE p.entry_id = e.id), '[]'::jsonb),
           'truckModels', '[]'::jsonb,
           'vehicleIds', '[]'::jsonb),
       'First version', e.updated_by_email, e.updated_at
  FROM "knowledge_entries" e
 WHERE e.status <> 'DRAFT';

UPDATE "repair_issues" SET "knowledge_version" = 1 WHERE "knowledge_entry_id" IS NOT NULL;

-- The verifier's first "Not fixed" per issue, from the review mark audit rows
UPDATE "repair_issues" i
   SET "first_returned_at" = r.returned_at
  FROM (
        SELECT x.elem ->> 'after' AS issue_id, min(a.created_at) AS returned_at
          FROM audit_logs a
         CROSS JOIN LATERAL jsonb_array_elements(a.changes::jsonb) AS x(elem)
         WHERE a.action = 'ISSUE_REVIEWED'
           AND x.elem ->> 'field' = 'issueId'
           AND a.changes::jsonb @> '[{"field": "reviewMark", "after": "NOT_FIXED"}]'::jsonb
         GROUP BY 1
       ) r
 WHERE i.id::text = r.issue_id;

-- AC-49: the word matcher over closed history. Same truck, closed within 30 days (the setting's
-- default) before the issue was created: the same known fix first, else the same system with
-- similar words (0.4); the latest close wins.
UPDATE "repair_issues" i
   SET "repeat_of_issue_id" = m.earlier_id
  FROM (
        SELECT n.id AS issue_id, c.id AS earlier_id
          FROM repair_issues n
          JOIN repair_tickets nt ON nt.id = n.repair_ticket_id
         CROSS JOIN LATERAL (
               SELECT p.id
                 FROM repair_issues p
                 JOIN repair_tickets pt ON pt.id = p.repair_ticket_id
                CROSS JOIN LATERAL (
                      SELECT COALESCE(p.knowledge_entry_id = n.knowledge_entry_id, false) AS same_fix,
                             similarity(p.description, n.description) AS sim
                      ) s
                WHERE pt.vehicle_id = nt.vehicle_id
                  AND pt.id <> nt.id
                  AND pt.repair_status = 'CLOSED'
                  AND pt.closed_at <= n.created_at
                  AND pt.closed_at >= n.created_at - interval '30 days'
                  AND (s.same_fix OR (p.category_id = n.category_id AND s.sim >= 0.4))
                ORDER BY s.same_fix DESC, pt.closed_at DESC, s.sim DESC
                LIMIT 1
               ) c
       ) m
 WHERE i.id = m.issue_id;

UPDATE "knowledge_entries" SET "search_vector" = knowledge_search_vector("id");
