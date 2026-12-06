-- The column holds who started the draft, not who saved it last (spec 0044)
ALTER TABLE "knowledge_entry_drafts" RENAME COLUMN "updated_by_id" TO "author_id";
