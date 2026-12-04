-- Spec 0040: an optional home garage for each mechanic
ALTER TABLE "mechanics" ADD COLUMN "garage_id" UUID;

CREATE INDEX "mechanics_garage_id_idx" ON "mechanics"("garage_id");

ALTER TABLE "mechanics" ADD CONSTRAINT "mechanics_garage_id_fkey"
  FOREIGN KEY ("garage_id") REFERENCES "garages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
