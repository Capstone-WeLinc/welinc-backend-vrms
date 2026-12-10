-- Spec 0045: the Audit log's Person filter and its list of people
CREATE INDEX "audit_logs_actor_user_id_created_at_id_idx"
  ON "audit_logs" ("actor_user_id", "created_at" DESC, "id" DESC);
