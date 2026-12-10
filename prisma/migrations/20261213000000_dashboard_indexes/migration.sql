-- Spec 0047: the two missing dashboard indexes on repair_tickets
CREATE INDEX "repair_tickets_garage_id_repair_status_idx" ON "repair_tickets"("garage_id", "repair_status");

CREATE INDEX "repair_tickets_garage_id_verified_at_idx" ON "repair_tickets"("garage_id", "verified_at");
