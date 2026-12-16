-- Spec 0051, AC-9 and AC-10: the Parts lookup list (list `part`, no seeded values) and an optional
-- link from each part line to it. The typed text stays; no backfill here (AC-14, AC-15 link rows).

-- AlterTable
ALTER TABLE "repair_parts" ADD COLUMN     "part_id" UUID;

-- AlterTable
ALTER TABLE "ticket_hold_parts" ADD COLUMN     "part_id" UUID;

-- CreateIndex
CREATE INDEX "repair_parts_part_id_idx" ON "repair_parts"("part_id");

-- CreateIndex
CREATE INDEX "ticket_hold_parts_part_id_idx" ON "ticket_hold_parts"("part_id");

-- AddForeignKey
ALTER TABLE "repair_parts" ADD CONSTRAINT "repair_parts_part_id_fkey" FOREIGN KEY ("part_id") REFERENCES "lookup_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_hold_parts" ADD CONSTRAINT "ticket_hold_parts_part_id_fkey" FOREIGN KEY ("part_id") REFERENCES "lookup_values"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
