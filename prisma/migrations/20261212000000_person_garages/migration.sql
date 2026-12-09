-- Spec 0046: the garages a limited person handles, backfilled from active leads' home garages (AC-25)
CREATE TABLE "person_garages" (
    "auth_user_id" UUID NOT NULL,
    "garage_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "person_garages_pkey" PRIMARY KEY ("auth_user_id","garage_id")
);

CREATE INDEX "person_garages_garage_id_idx" ON "person_garages"("garage_id");

ALTER TABLE "person_garages" ADD CONSTRAINT "person_garages_auth_user_id_fkey"
    FOREIGN KEY ("auth_user_id") REFERENCES "vrms_people"("auth_user_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "person_garages" ADD CONSTRAINT "person_garages_garage_id_fkey"
    FOREIGN KEY ("garage_id") REFERENCES "garages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "person_garages" ("auth_user_id", "garage_id")
SELECT m."auth_user_id", m."garage_id"
  FROM "mechanics" m
  JOIN "vrms_people" p ON p."auth_user_id" = m."auth_user_id"
 WHERE m."is_lead" = true
   AND m."is_active" = true
   AND m."garage_id" IS NOT NULL
ON CONFLICT DO NOTHING;
