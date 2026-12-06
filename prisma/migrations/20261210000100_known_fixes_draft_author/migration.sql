-- The draft's author by user id: who may discard it without knowledge.publish (spec 0044)
ALTER TABLE "knowledge_entry_drafts" ADD COLUMN "updated_by_id" UUID;
