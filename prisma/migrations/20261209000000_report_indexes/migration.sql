-- Spec 0041: the three speed indexes the report periods read
CREATE INDEX "repair_tickets_closed_at_idx" ON "repair_tickets"("closed_at");

CREATE INDEX "repair_tickets_garage_id_created_at_idx" ON "repair_tickets"("garage_id", "created_at");

CREATE INDEX "outsourced_jobs_sent_at_idx" ON "outsourced_jobs"("sent_at");
